// HAMMS Studios Launcher — game manager
// Pure Node (no Electron imports) so it can be tested on its own.
//
// How it works:
//  1. Fetch catalog.json from the HAMMS store (GitHub). If offline, use the last
//     copy, or the copy bundled inside the launcher on first run.
//  2. Each game can have two builds: "standard" (High) and "lite" (Low Spec).
//     The launcher recommends one from this PC's specs; players can switch.
//  3. Install/update = download zip -> check SHA-256 -> unzip to a staging
//     folder -> swap it in. The old version is only removed after the new
//     one is fully in place, so a failed update never breaks a game.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

// Tell Windows to run a game on the high-performance GPU (same as Settings > Display > Graphics >
// High performance). Without this, dual-GPU laptops often start games on the Intel chip.
function preferHighPerformanceGpu(exe) {
  if (process.platform !== 'win32') return;
  try {
    spawnSync('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences',
      '/v', exe, '/t', 'REG_SZ', '/d', 'GpuPreference=2;', '/f'], { windowsHide: true, timeout: 5000 });
  } catch { /* never block a launch over this */ }
}
const yauzl = require('yauzl');
const zlib = require('zlib');
const { chunkFile, listFiles } = require('./delta');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

class GameManager {
  constructor({ dataDir, catalogUrl, bundledDir = null, launcherVersion = '0.0.0', localAppData = null, appData = null, pcSpecs = null }) {
    this.launcherVersion = launcherVersion;
    this.localAppData = localAppData;
    this.appData = appData;
    this.dataDir = dataDir;
    this.gamesDir = path.join(dataDir, 'games');
    this.tmpDir = path.join(dataDir, 'downloads');
    this.stateFile = path.join(dataDir, 'installed.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.catalogCache = path.join(dataDir, 'catalog-cache.json');
    this.catalogUrl = catalogUrl;
    this.bundledDir = bundledDir; // folder with catalog.json + games/ media shipped in the app
    this.catalog = null;
    this.mediaBase = '';
    this.pcSpecs = pcSpecs;
    this.busy = new Map(); // gameId -> AbortController
    this.running = new Map(); // gameId -> child process
    fs.mkdirSync(this.gamesDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  // ---------- state ----------
  readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  writeJson(file, data) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }
  getInstalled() { return this.readJson(this.stateFile, {}); }
  setInstalled(id, info) {
    const s = this.getInstalled();
    if (info) s[id] = info; else delete s[id];
    this.writeJson(this.stateFile, s);
  }
  getSettings() {
    return { autoUpdate: true, buildChoice: {}, ...this.readJson(this.settingsFile, {}) };
  }
  saveSettings(patch) {
    const s = { ...this.getSettings(), ...patch };
    this.writeJson(this.settingsFile, s);
    return s;
  }
  setBuildChoice(id, buildId) {
    const s = this.getSettings();
    s.buildChoice = { ...(s.buildChoice || {}), [id]: buildId };
    return this.saveSettings(s);
  }

  // ---------- catalog ----------
  get catalogConfigured() { return !!this.catalogUrl && !/YOUR_GITHUB_NAME/.test(this.catalogUrl); }

  async refreshCatalog() {
    if (this.catalogConfigured) {
      try {
        const sep = this.catalogUrl.includes('?') ? '&' : '?';
        const text = await fetchText(this.catalogUrl + sep + 't=' + Date.now());
        const cat = JSON.parse(text);
        if (!Array.isArray(cat.games)) throw new Error('catalog has no games list');
        this.catalog = normalizeCatalog(cat);
        this.mediaBase = this.catalogUrl.replace(/[^/]*$/, '');
        this.writeJson(this.catalogCache, { catalog: cat, mediaBase: this.mediaBase });
        this.online = true;
        return { offline: false, source: 'online' };
      } catch (err) {
        this.lastError = err.message;
      }
    }
    // Offline (or store not set up yet): last good copy, then the copy shipped inside the app.
    this.online = false;
    const cached = this.readJson(this.catalogCache, null);
    const bundled = this.bundledDir ? this.readJson(path.join(this.bundledDir, 'catalog.json'), null) : null;
    if (cached?.catalog && (!bundled || (cached.catalog.generatedAt || '') >= (bundled.generatedAt || ''))) {
      this.catalog = normalizeCatalog(cached.catalog);
      // offline: prefer art shipped in the app when it exists, so the store still looks right
      this.mediaBase = cached.mediaBase;
    } else if (bundled) {
      this.catalog = normalizeCatalog(bundled);
      this.mediaBase = '';
    } else {
      this.catalog = { studio: 'HAMMS Studios', games: [] };
    }
    return { offline: this.catalogConfigured, source: cached ? 'cache' : 'bundled' };
  }

  // Turn "games/sweetfang/cover.jpg" into a URL the window can load.
  mediaUrl(p) {
    if (!p) return '';
    if (/^(https?:|file:|data:)/.test(p)) return p;
    // Online: always use the store's copy, so art you replace on GitHub shows up for everyone.
    if (this.online && this.mediaBase) return this.mediaBase + p;
    // Offline or first run: use the art shipped inside the launcher.
    if (this.bundledDir) {
      const local = path.join(this.bundledDir, p);
      if (fs.existsSync(local)) return 'file:///' + local.replace(/\\/g, '/').replace(/^\/+/, '');
    }
    return this.mediaBase ? this.mediaBase + p : '';
  }

  // ---------- PC check ----------
  // Returns 'great' (meets recommended), 'ok' (meets minimum), 'low' (below minimum) or 'unknown'.
  rate(game) {
    const pc = this.pcSpecs;
    const req = game.requirements;
    if (!pc || !req) return { rating: 'unknown', details: [] };
    const meets = (level) => {
      const c = req[level]?.check;
      if (!c) return { ok: true, fails: [] };
      const fails = [];
      if (c.ramGB && pc.ramGB + 0.6 < c.ramGB) fails.push('ram');
      if (c.cores && pc.cores < c.cores) fails.push('cpu');
      if (c.dedicatedGPU && !pc.dedicatedGPU) fails.push('gpu');
      return { ok: fails.length === 0, fails };
    };
    const rec = meets('recommended'), min = meets('minimum');
    const rating = rec.ok ? 'great' : min.ok ? 'ok' : 'low';
    return { rating, fails: rating === 'great' ? [] : rating === 'ok' ? rec.fails : min.fails };
  }

  recommendedBuild(game) {
    const b = game.builds || {};
    if (!b.lite) return 'standard';
    if (!b.standard) return 'lite';
    return this.rate(game).rating === 'low' ? 'lite' : 'standard';
  }

  selectedBuild(game, inst) {
    const choice = this.getSettings().buildChoice?.[game.id];
    const b = game.builds || {};
    if (choice && b[choice]) return choice;
    if (inst?.build && b[inst.build]) return inst.build;
    return this.recommendedBuild(game);
  }

  // Merge catalog + installed state into what the UI shows.
  library() {
    const installed = this.getInstalled();
    return (this.catalog?.games || []).map((g) => {
      const inst = installed[g.id];
      const buildId = this.selectedBuild(g, inst);
      const build = g.builds?.[buildId] || null;
      let status = 'not-installed';
      if (g.type === 'web') status = g.playUrl ? 'web' : 'coming-soon';
      else if (!build && !inst) status = 'coming-soon';
      else if (inst && build && inst.build !== buildId) status = 'switch-build';
      else if (inst && build) status = compareVersions(build.version, inst.version) > 0 ? 'update-available' : 'installed';
      else if (inst) status = 'installed';
      // Battle.net style: a game build can demand a newer launcher.
      const launcherTooOld = !!g.minLauncherVersion && compareVersions(g.minLauncherVersion, this.launcherVersion) > 0;
      if (this.busy.has(g.id)) status = 'working';
      if (this.running.has(g.id)) status = 'running';
      const m = g.media || {};
      return {
        ...g,
        media: {
          cover: this.mediaUrl(m.cover), banner: this.mediaUrl(m.banner), hero: this.mediaUrl(m.hero || m.banner), logo: this.mediaUrl(m.logo),
          screenshots: (m.screenshots || []).map((s) => this.mediaUrl(s)),
          trailer: this.mediaUrl(m.trailer), trailerPoster: this.mediaUrl(m.trailerPoster), logoInBanner: !!m.logoInBanner,
        },
        selectedBuild: buildId,
        recommendedBuild: this.recommendedBuild(g),
        build,
        version: build?.version || g.version || null,
        size: build?.size || 0,
        patchNotes: build?.patchNotes || [],
        installedVersion: inst?.version || null,
        installedBuild: inst?.build || null,
        needsPrepare: !!inst?.needsPrepare,
        pcCheck: this.rate(g),
        launcherTooOld,
        status,
      };
    });
  }

  findGame(id) {
    const g = (this.catalog?.games || []).find((x) => x.id === id);
    if (!g) throw new Error(`Unknown game: ${id}`);
    return g;
  }

  // ---------- install / update ----------
  async install(id, onProgress = () => {}, buildId = null) {
    const game = this.findGame(id);
    if (game.type === 'web') throw new Error('Web games do not need installing');
    if (this.busy.has(id)) throw new Error('Already downloading');
    if (this.running.has(id)) throw new Error('Close the game before updating it');
    buildId = buildId || this.selectedBuild(game, this.getInstalled()[id]);
    const build = game.builds?.[buildId];
    if (!build) throw new Error(`${game.title} doesn't have a ${buildId === 'lite' ? 'Low Spec' : 'High'} build yet`);

    const ac = new AbortController();
    this.busy.set(id, ac);
    const zipPath = path.join(this.tmpDir, `${id}-${buildId}-${build.version}.zip`);
    const stageDir = path.join(this.gamesDir, `.${id}-staging`);
    const finalDir = path.join(this.gamesDir, id);
    const oldDir = path.join(this.gamesDir, `.${id}-old`);

    let manifest = null;
    try {
      onProgress({ phase: 'download', percent: 0, total: build.size || 0 });
      if (build.delta && build.delta.manifestUrl) {
        // New-style release: only download the chunks this PC doesn't already have.
        manifest = await installDelta({
          manifestUrl: build.delta.manifestUrl, finalDir, stageDir,
          savedManifest: this.savedManifestPath(id), installed: this.getInstalled()[id],
          cacheDir: path.join(this.tmpDir, `${id}-${buildId}-chunks`), signal: ac.signal, onProgress,
        });
      } else {
      if (await completeDownload(build, zipPath)) {
        // The whole download is already here from a try that stopped while installing
        // (launcher closed, PC restarted...). Skip straight to installing it.
        const size = fs.statSync(zipPath).size;
        onProgress({ phase: 'download', percent: 100, done: size, total: size });
      } else if (Array.isArray(build.parts) && build.parts.length) {
        // Big games (over GitHub's 2 GB per file) ship as numbered pieces of one zip:
        // each piece is downloaded, checked, and added to the end of the zip.
        await downloadParts(build, zipPath, path.join(this.tmpDir, `${id}-${buildId}-${build.version}`), ac.signal, onProgress);
      } else {
        const dlTrack = progressTracker();
        const hash = await downloadFile(build.downloadUrl, zipPath, ac.signal, (done, total) => {
          total = total || build.size || 0;
          onProgress({ phase: 'download', ...dlTrack(done, total), done, total });
        });

        if (build.sha256 && hash.toLowerCase() !== build.sha256.toLowerCase()) {
          throw new Error('Download was corrupted (checksum mismatch). Try again.');
        }
      }

      const installTrack = progressTracker();
      const installing = (done, total) => onProgress({ phase: 'extract', label: 'Installing', ...installTrack(done, total), done, total });
      installing(0, 0);
      await fsp.rm(stageDir, { recursive: true, force: true });
      // Builds can be a .zip of the export folder, or a single .exe (Godot with the .pck embedded).
      if (fileKind(zipPath) === 'exe') {
        await fsp.mkdir(stageDir, { recursive: true });
        const exeName = path.basename(build.executable || game.executable || `${id}.exe`);
        await copyWithProgress(zipPath, path.join(stageDir, exeName), ac.signal, installing);
      } else {
        await extractZip(zipPath, stageDir, ac.signal, installing);
      }
      }
      onProgress({ phase: 'extract', label: 'Finishing up', percent: 100 });

      let exeRel = build.executable || game.executable;
      if (!exeRel || !fs.existsSync(path.join(stageDir, exeRel))) {
        // Zips made by right-click → "Send to → Compressed folder" often have one extra folder level.
        const found = findExe(stageDir, exeRel);
        if (!found) throw new Error(`Couldn't find the game's .exe inside the download`);
        exeRel = path.relative(stageDir, found);
      }

      // Swap: current -> old, staging -> current, then delete old.
      await fsp.rm(oldDir, { recursive: true, force: true });
      if (fs.existsSync(finalDir)) await fsp.rename(finalDir, oldDir);
      await fsp.rename(stageDir, finalDir);
      await fsp.rm(oldDir, { recursive: true, force: true });
      // Remember exactly what's installed, so the next update knows which chunks it already has.
      if (manifest) {
        await fsp.mkdir(path.dirname(this.savedManifestPath(id)), { recursive: true });
        await fsp.writeFile(this.savedManifestPath(id), JSON.stringify(manifest));
        await fsp.rm(path.join(this.tmpDir, `${id}-${buildId}-chunks`), { recursive: true, force: true }).catch(() => {});
      } else {
        await fsp.rm(this.savedManifestPath(id), { force: true }).catch(() => {});
      }

      // New build = old shaders are stale. Wipe the caches listed in the catalog
      // so the game rebuilds them (this is the "shaders re-upload" step).
      await this.clearShaderCaches(game);

      const prev = this.getInstalled()[id];
      this.setInstalled(id, {
        version: build.version,
        build: buildId,
        installedAt: new Date().toISOString(),
        executable: exeRel,
        needsPrepare: !!game.prepare, // run the shader step on next Play
        ...(prev?.shortcut ? { shortcut: prev.shortcut } : {}),
      });
      onProgress({ phase: 'done', percent: 100 });
      return { ok: true, version: build.version, build: buildId };
    } catch (err) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      // If a swap was interrupted, put the old version back.
      if (!fs.existsSync(finalDir) && fs.existsSync(oldDir)) await fsp.rename(oldDir, finalDir).catch(() => {});
      if (ac.signal.aborted) return { ok: false, cancelled: true };
      throw err;
    } finally {
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      this.busy.delete(id);
    }
  }

  cancel(id) {
    const ac = this.busy.get(id);
    if (ac) ac.abort();
  }

  // Installed games belong to the PC: every HAMMS account signed in here sees them, and
  // uninstalling removes them for everyone (each game keeps its own saves per account).
  async uninstall(id) {
    if (this.running.has(id)) throw new Error('Close the game first');
    await fsp.rm(path.join(this.gamesDir, id), { recursive: true, force: true });
    this.setInstalled(id, null);
    await fsp.rm(this.savedManifestPath(id), { force: true }).catch(() => {});
  }

  // Everything installed on this PC, for the "Games on this PC" page.
  async deviceGames() {
    const installed = this.getInstalled();
    const out = [];
    for (const [id, rec] of Object.entries(installed)) {
      const g = (this.catalog?.games || []).find((x) => x.id === id);
      out.push({
        id,
        title: g?.title || id,
        banner: g ? this.mediaUrl(g.media?.banner) : '',
        version: rec.version,
        build: rec.build,
        installedAt: rec.installedAt,
        sizeBytes: await dirSize(this.gameFolder(id)),
        running: this.running.has(id),
        busy: this.busy.has(id),
      });
    }
    let freeBytes = null;
    try { const st = fs.statfsSync(this.gamesDir); freeBytes = st.bavail * st.bsize; } catch {}
    return { games: out.sort((a, b) => a.title.localeCompare(b.title)), freeBytes, folder: this.gamesDir };
  }

  // Installed games whose version is older than the store's.
  pendingUpdates() {
    return this.library().filter((g) => g.status === 'update-available').map((g) => g.id);
  }

  // Folders to wipe after an update. Paths may use {game} (the game's install
  // folder), {appdata} (Roaming) or {localappdata} (Local).
  resolveCachePath(p, id) {
    const tokens = { '{game}': this.gameFolder(id), '{localappdata}': this.localAppData, '{appdata}': this.appData };
    let out = p;
    for (const [tok, val] of Object.entries(tokens)) {
      if (out.includes(tok)) { if (!val) return null; out = out.split(tok).join(val); }
    }
    // Safety: only ever delete inside the game folder or the user's app data folders.
    const resolved = path.resolve(out);
    const roots = Object.values(tokens).filter(Boolean).map((r) => path.resolve(r) + path.sep);
    return roots.some((r) => resolved.startsWith(r)) ? resolved : null;
  }

  async clearShaderCaches(game) {
    for (const p of game.shaderCacheDirs || []) {
      const dir = this.resolveCachePath(p, game.id);
      if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // First launch after an update: run the game once with its "prepare" args
  // (e.g. --compile-shaders) and wait for it to exit, like CoD's shader step.
  prepare(id) {
    const inst = this.getInstalled()[id];
    const game = this.findGame(id);
    if (!inst?.needsPrepare || !game.prepare) return Promise.resolve({ skipped: true });
    const exe = path.join(this.gameFolder(id), inst.executable);
    preferHighPerformanceGpu(exe);
    return new Promise((resolve) => {
      const child = spawn(exe, game.prepare.args || [], { cwd: path.dirname(exe), stdio: 'ignore', windowsHide: true });
      this.running.set(id, child);
      const finish = (ok) => {
        this.running.delete(id);
        this.setInstalled(id, { ...this.getInstalled()[id], needsPrepare: false });
        resolve({ ok });
      };
      child.on('exit', (code) => finish(code === 0));
      child.on('error', () => finish(false)); // never lock the player out over this step
    });
  }

  // ---------- play ----------
  launch(id, onExit = () => {}, extraArgs = []) {
    const inst = this.getInstalled()[id];
    if (!inst) throw new Error('Game is not installed');
    const game = this.findGame(id);
    const dir = this.gameFolder(id);
    const exe = path.join(dir, inst.executable);
    if (!fs.existsSync(exe)) throw new Error('Game files are missing. Try Repair.');
    const buildArgs = game.builds?.[inst.build]?.launchArgs || game.launchArgs || [];
    preferHighPerformanceGpu(exe);
    const child = spawn(exe, [...buildArgs, ...extraArgs], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
    this.running.set(id, child);
    child.on('exit', () => { this.running.delete(id); onExit(); });
    child.on('error', (e) => { this.running.delete(id); onExit(e); });
    child.unref();
    return { ok: true };
  }

  gameFolder(id) { return path.join(this.gamesDir, id); }
  savedManifestPath(id) { return path.join(this.dataDir, 'manifests', `${id}.json`); }

  // ---------- settings guard ----------
  // A game can ask the launcher to keep some of its own settings fixed before every launch,
  // e.g. Brick Workshop: "only the studio desktop may be the Brick Net server".
  // game.json:
  //   "settingsGuard": [{ "dir": "{appdata}/Godot/app_userdata/Brick Workshop",
  //     "files": "^brick_workshop_.*\\.json$", "create": "brick_workshop_default.json",
  //     "set": { "settings.server_host": false }, "exceptHosts": ["DESKTOP-3373MN4"],
  //     "home": { "publicIp": "24.166.115.216", "set": { "settings.server_address": "192.168.1.196" },
  //               "away": { "settings.server_address": "" } } }]
  async applySettingsGuard(id, { hostname = require('os').hostname(), publicIp = null } = {}) {
    const game = this.findGame(id);
    const rules = (game && game.settingsGuard) || [];
    const done = [];
    for (const r of rules) {
      try {
        if ((r.exceptHosts || []).some((h) => String(h).toLowerCase() === String(hostname).toLowerCase())) continue;
        const dir = this.resolveCachePath(r.dir || '', id);
        if (!dir) continue;
        const re = new RegExp(r.files || '^$');
        let files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)) : [];
        if (!files.length && r.create) { fs.mkdirSync(dir, { recursive: true }); files = [r.create]; }
        let set = { ...(r.set || {}) };
        if (r.home && r.home.publicIp) {
          let ip = publicIp;
          if (ip == null) ip = await this.publicIp().catch(() => '');
          if (ip) Object.assign(set, ip === r.home.publicIp ? (r.home.set || {}) : (r.home.away || {}));
        }
        for (const f of files) {
          const fp = path.join(dir, f);
          let data = {};
          if (fs.existsSync(fp)) {
            try { data = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; } // never clobber a file we can't read
          }
          let changed = !fs.existsSync(fp);
          for (const [key, val] of Object.entries(set)) {
            const parts = key.split('.');
            let o = data;
            for (const k of parts.slice(0, -1)) { if (typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }
            const last = parts[parts.length - 1];
            if (JSON.stringify(o[last]) !== JSON.stringify(val)) { o[last] = val; changed = true; }
          }
          if (changed) { fs.writeFileSync(fp, JSON.stringify(data, null, '\t')); done.push(fp); }
        }
      } catch { /* a guard must never stop the game from launching */ }
    }
    return done;
  }

  publicIp() {
    return new Promise((resolve, reject) => {
      const req = https.get('https://api.ipify.org', { timeout: 4000 }, (res) => {
        let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(/^[\d.]+$/.test(b.trim()) ? b.trim() : ''));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }
}

// ---------- helpers ----------
async function dirSize(dir) {
  let total = 0;
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) { try { total += (await fsp.stat(p)).size; } catch {} }
  }
  return total;
}

// Older catalogs had download fields on the game itself; treat those as the "standard" build.
function normalizeCatalog(cat) {
  for (const g of cat.games || []) {
    if (!g.builds) g.builds = {};
    if (g.downloadUrl && !g.builds.standard) {
      g.builds.standard = { label: 'High', version: g.version, downloadUrl: g.downloadUrl, sha256: g.sha256, size: g.size, executable: g.executable, patchNotes: g.patchNotes || [] };
    }
    if (!g.media) g.media = { cover: g.cover, banner: g.banner, screenshots: [] };
  }
  return cat;
}

// 'zip' (PK..), 'exe' (MZ..) or 'unknown', from the first bytes of the file.
function fileKind(file) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(2);
  try { fs.readSync(fd, b, 0, 2, 0); } finally { fs.closeSync(fd); }
  if (b[0] === 0x50 && b[1] === 0x4b) return 'zip';
  if (b[0] === 0x4d && b[1] === 0x5a) return 'exe';
  return 'unknown';
}

function findExe(dir, preferred, depth = 0) {
  if (depth > 3) return null;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const exes = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.exe') && !/crash|unins|redist|setup|vc_?redist|ue4prereq|dxsetup/i.test(e.name));
  const pick = preferred ? exes.find((e) => e.name.toLowerCase() === path.basename(preferred).toLowerCase()) : null;
  if (pick) return path.join(dir, pick.name);
  if (exes.length === 1) return path.join(dir, exes[0].name);
  for (const e of entries.filter((x) => x.isDirectory() && !x.name.startsWith('.'))) {
    const f = findExe(path.join(dir, e.name), preferred, depth + 1);
    if (f) return f;
  }
  return exes[0] ? path.join(dir, exes[0].name) : null;
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function get(url, signal, redirects = 0, range = null) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many redirects'));
    const lib = url.startsWith('https') ? https : http;
    const headers = { 'User-Agent': 'HAMMS-Launcher' };
    if (range) headers.Range = `bytes=${range.start}-${range.end}`;
    const req = lib.get(url, { signal, headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), signal, redirects + 1, range));
      }
      if (res.statusCode !== (range ? 206 : 200)) {
        res.resume();
        return reject(new Error(`Server returned ${res.statusCode}`));
      }
      resolve(res);
    });
    req.setTimeout(30000, () => req.destroy(new Error('Connection timed out')));
    req.on('error', reject);
  });
}

async function fetchText(url) {
  const res = await get(url);
  let body = '';
  res.setEncoding('utf8');
  for await (const chunk of res) body += chunk;
  return body;
}

async function downloadFile(url, dest, signal, onProgress) {
  const res = await get(url, signal);
  const total = parseInt(res.headers['content-length'] || '0', 10);
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);
  let done = 0, lastTick = 0;
  try {
    for await (const chunk of res) {
      hash.update(chunk);
      done += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      const now = Date.now();
      if (now - lastTick > 150) { lastTick = now; onProgress(done, total); }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  if (signal?.aborted) throw new Error('cancelled');
  onProgress(done, total);
  return hash.digest('hex');
}

// Downloads build.parts one after another into zipPath. A piece already downloaded and checked
// (from an earlier try that was cancelled or lost its connection) is kept, so a 6 GB download
// picks up where it stopped instead of starting over.
async function downloadParts(build, zipPath, partBase, signal, onProgress) {
  const total = build.parts.reduce((n, p) => n + (p.size || 0), 0) || build.size || 0;
  let before = 0;
  const dlTrack = progressTracker();
  const tell = (done) => onProgress({ phase: 'download', ...dlTrack(before + done, total), done: before + done, total });
  const files = [];
  for (let i = 0; i < build.parts.length; i++) {
    const part = build.parts[i];
    const file = `${partBase}.part${String(i + 1).padStart(3, '0')}`;
    const okMark = `${file}.ok`;
    let good = fs.existsSync(file) && fs.existsSync(okMark) && fs.readFileSync(okMark, 'utf8').trim().toLowerCase() === String(part.sha256 || '').toLowerCase() && (!part.size || fs.statSync(file).size === part.size);
    for (let attempt = 0; !good && attempt < 3; attempt++) {
      if (signal?.aborted) throw new Error('cancelled');
      let hash;
      try {
        hash = await downloadFile(part.url, file, signal, (done) => tell(done));
      } catch (err) {
        if (signal?.aborted || attempt === 2) throw err;
        continue;
      }
      if (part.sha256 && hash.toLowerCase() !== part.sha256.toLowerCase()) {
        if (attempt === 2) throw new Error(`Download was corrupted (piece ${i + 1} of ${build.parts.length}). Try again.`);
        continue;
      }
      fs.writeFileSync(okMark, String(part.sha256 || hash));
      good = true;
    }
    before += part.size || fs.statSync(file).size;
    tell(0);
    files.push(file);
  }
  // Joining the pieces back into one zip gets its own moving bar ("Preparing files").
  const joinTotal = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  let joined = 0, lastTick = 0;
  const joinTrack = progressTracker();
  const joining = () => onProgress({ phase: 'extract', label: 'Preparing files', ...joinTrack(joined, joinTotal), done: joined, total: joinTotal });
  joining();
  const out = fs.createWriteStream(zipPath);
  try {
    for (const f of files) {
      for await (const chunk of fs.createReadStream(f, { highWaterMark: 4 << 20 })) {
        if (signal?.aborted) throw new Error('cancelled');
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        joined += chunk.length;
        const now = Date.now();
        if (now - lastTick > 150) { lastTick = now; joining(); }
      }
      // each piece goes as soon as it is in the zip, so the download never needs double the space
      await fsp.rm(`${f}.ok`, { force: true }).catch(() => {});
      await fsp.rm(f, { force: true }).catch(() => {});
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
}

// ---------- "only download what changed" installs ----------
// Builds the new version in stageDir from (a) chunks already on this PC in the installed game
// and (b) the missing chunks, downloaded from the release store files with HTTP ranges.
// Downloaded chunks are kept in cacheDir until the install succeeds, so a closed launcher or a
// lost connection picks up where it stopped.
async function installDelta({ manifestUrl, finalDir, stageDir, savedManifest, installed, cacheDir, signal, onProgress }) {
  const manifest = JSON.parse((await readAll(await get(manifestUrl, signal))).toString('utf8'));
  if (manifest.format !== 1) throw new Error('This update needs a newer launcher. Restart the launcher to update it.');
  await fsp.mkdir(cacheDir, { recursive: true });

  // 1. What chunks does this PC already have? hash -> { file, off, len }
  const local = new Map();
  if (fs.existsSync(finalDir)) {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(savedManifest, 'utf8')); } catch {}
    const savedOk = saved && installed && String(saved.version) === String(installed.version) &&
      saved.files.every((f) => { try { return fs.statSync(path.join(finalDir, f.path)).size === f.size; } catch { return false; } });
    if (savedOk) {
      for (const f of saved.files) { let off = 0; for (const c of f.chunks) { if (!local.has(c[0])) local.set(c[0], { file: path.join(finalDir, f.path), off, len: c[1] }); off += c[1]; } }
    } else {
      // No record of what's installed (first update of this kind): read the installed files once.
      const files = listFiles(finalDir);
      const total = files.reduce((n, f) => n + fs.statSync(path.join(finalDir, f)).size, 0);
      const track = progressTracker(); let done = 0, last = 0;
      for (const rel of files) {
        const file = path.join(finalDir, rel);
        await chunkFile(file, {
          signal,
          onChunk: (c) => { if (!local.has(c.hash)) local.set(c.hash, { file, off: c.off, len: c.len }); },
          onBytes: (n) => { done += n; const now = Date.now(); if (now - last > 250) { last = now; onProgress({ phase: 'extract', label: 'Checking your game files', ...track(done, total), done, total }); } },
        });
      }
    }
  }

  // 2. Which chunks are missing (and not already downloaded by an earlier try)?
  const need = new Map(); // hash -> [hash, len, store, off, clen, z]
  for (const f of manifest.files) for (const c of f.chunks) if (!local.has(c[0]) && !need.has(c[0])) need.set(c[0], c);
  const cached = (h) => path.join(cacheDir, h);
  const toGet = [...need.values()].filter((c) => !fs.existsSync(cached(c[0])));
  const dlTotal = [...need.values()].reduce((n, c) => n + c[4], 0);
  let dlDone = dlTotal - toGet.reduce((n, c) => n + c[4], 0);
  const dlTrack = progressTracker(); let dlLast = 0;
  const tellDl = (force) => { const now = Date.now(); if (force || now - dlLast > 250) { dlLast = now; onProgress({ phase: 'download', ...dlTrack(dlDone, dlTotal), done: dlDone, total: dlTotal }); } };
  tellDl(true);

  // Neighbouring chunks in the same store file are fetched in one request (up to 32 MB).
  const ranges = [];
  const byStore = new Map();
  for (const c of toGet) { if (!byStore.has(c[2])) byStore.set(c[2], []); byStore.get(c[2]).push(c); }
  for (const [s, list] of byStore) {
    list.sort((a, b) => a[3] - b[3]);
    let r = null;
    for (const c of list) {
      if (r && c[3] - r.end <= 256 * 1024 && c[3] + c[4] - r.start <= 32 << 20) { r.chunks.push(c); r.end = c[3] + c[4]; }
      else { r = { store: s, start: c[3], end: c[3] + c[4], chunks: [c] }; ranges.push(r); }
    }
  }
  const fetchRange = async (r) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const buf = await readAll(await get(manifest.stores[r.store].url, signal, 0, { start: r.start, end: r.end - 1 }));
        if (buf.length !== r.end - r.start) throw new Error('Download was cut short');
        for (const c of r.chunks) {
          const piece = buf.subarray(c[3] - r.start, c[3] - r.start + c[4]);
          const data = c[5] ? zlib.inflateRawSync(piece) : piece;
          if (data.length !== c[1] || crypto.createHash('sha256').update(data).digest('hex').slice(0, 32) !== c[0]) throw new Error('Download was corrupted');
          await fsp.writeFile(cached(c[0]) + '.part', piece);
          await fsp.rename(cached(c[0]) + '.part', cached(c[0]));
        }
        dlDone += r.chunks.reduce((n, c) => n + c[4], 0);
        tellDl(false);
        return;
      } catch (err) {
        if (signal?.aborted) throw new Error('cancelled');
        if (attempt >= 4) throw err;
        await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      }
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, ranges.length) }, async () => { while (next < ranges.length) await fetchRange(ranges[next++]); }));
  dlDone = dlTotal; tellDl(true);

  // 3. Build every file of the new version in stageDir.
  await fsp.rm(stageDir, { recursive: true, force: true });
  const total = manifest.files.reduce((n, f) => n + f.size, 0);
  const track = progressTracker(); let done = 0, last = 0;
  const fds = new Map();
  const readLocal = async (src) => {
    if (!fds.has(src.file)) fds.set(src.file, await fsp.open(src.file, 'r'));
    const b = Buffer.allocUnsafe(src.len);
    const { bytesRead } = await fds.get(src.file).read(b, 0, src.len, src.off);
    return bytesRead === src.len ? b : null;
  };
  const fetchOne = async (c) => { // a local chunk turned out different: download just that one
    const piece = await readAll(await get(manifest.stores[c[2]].url, signal, 0, { start: c[3], end: c[3] + c[4] - 1 }));
    return c[5] ? zlib.inflateRawSync(piece) : piece;
  };
  try {
    for (const f of manifest.files) {
      const target = path.join(stageDir, ...f.path.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const out = await fsp.open(target, 'w');
      try {
        let pos = 0, held = [], heldBytes = 0;
        const write = async () => { if (!heldBytes) return; const b = Buffer.concat(held, heldBytes); held = []; heldBytes = 0; await out.write(b, 0, b.length, pos); pos += b.length; };
        for (const c of f.chunks) {
          if (signal?.aborted) throw new Error('cancelled');
          let data = null;
          const src = local.get(c[0]);
          if (src) data = await readLocal(src);
          else { const piece = await fsp.readFile(cached(c[0])); data = c[5] ? zlib.inflateRawSync(piece) : piece; }
          if (!data || data.length !== c[1] || crypto.createHash('sha256').update(data).digest('hex').slice(0, 32) !== c[0]) {
            data = await fetchOne(c);
            if (data.length !== c[1] || crypto.createHash('sha256').update(data).digest('hex').slice(0, 32) !== c[0]) throw new Error('Download was corrupted. Try again.');
          }
          held.push(data); heldBytes += data.length; done += data.length;
          if (heldBytes >= 8 << 20) await write();
          const now = Date.now(); if (now - last > 250) { last = now; onProgress({ phase: 'extract', label: 'Installing', ...track(done, total), done, total }); }
        }
        await write();
      } finally { await out.close(); }
    }
  } finally {
    for (const fd of fds.values()) await fd.close().catch(() => {});
  }
  onProgress({ phase: 'extract', label: 'Installing', percent: 100, done: total, total });
  return manifest;
}

function readAll(res) {
  return new Promise((resolve, reject) => {
    const parts = []; res.on('data', (d) => parts.push(d)); res.on('end', () => resolve(Buffer.concat(parts))); res.on('error', reject);
  });
}

// Turns done/total into what the bars show: a fine-grained percent (so a 13 GB file visibly
// moves instead of sitting at 0%) and a smoothed "time left" in seconds.
function progressTracker() {
  let lastT = 0, lastDone = 0, rate = 0;
  return (done, total) => {
    const now = Date.now();
    if (lastT && now > lastT && done >= lastDone) {
      const inst = ((done - lastDone) * 1000) / (now - lastT);
      rate = rate ? rate * 0.85 + inst * 0.15 : inst;
    }
    if (!lastT || now - lastT >= 100) { lastT = now; lastDone = done; }
    const percent = total ? Math.min(100, Math.floor((done / total) * 1000) / 10) : 0;
    const eta = total && rate > 0 && done < total ? Math.round((total - done) / rate) : null;
    return { percent, eta };
  };
}

// True when zipPath already holds this build's full download. Big games: the joined zip is only
// made from pieces that each passed their checksum, so the right size means it's complete.
// Single-file builds: size must match and, when the store lists one, the checksum too.
async function completeDownload(build, zipPath) {
  let size;
  try { size = fs.statSync(zipPath).size; } catch { return false; }
  if (Array.isArray(build.parts) && build.parts.length) {
    const total = build.parts.reduce((n, p) => n + (p.size || 0), 0);
    return total > 0 && size === total;
  }
  if (!build.size || size !== build.size) return false;
  if (!build.sha256) return true;
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(zipPath, { highWaterMark: 4 << 20 })) hash.update(chunk);
  return hash.digest('hex').toLowerCase() === build.sha256.toLowerCase();
}

// Copies one file and reports bytes copied (used for single-.exe builds).
async function copyWithProgress(src, dest, signal, onProgress) {
  const total = fs.statSync(src).size;
  let done = 0, lastTick = 0;
  const out = fs.createWriteStream(dest);
  try {
    for await (const chunk of fs.createReadStream(src, { highWaterMark: 4 << 20 })) {
      if (signal?.aborted) throw new Error('cancelled');
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      done += chunk.length;
      const now = Date.now();
      if (now - lastTick > 150) { lastTick = now; onProgress(done, total); }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  onProgress(total, total);
}

// Unzips with a real progress bar: adds up the size of every file in the zip first,
// then counts bytes as they are written, so the Install bar moves the whole way
// (even across one huge .pck) instead of sitting empty and jumping to 100.
function extractZip(zipPath, destDir, signal, onProgress) {
  const root = path.resolve(destDir);
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) return reject(err);
      const entries = [];
      let failed = false;
      const fail = (e) => { if (failed) return; failed = true; try { zip.close(); } catch {} reject(e); };
      zip.on('error', fail);
      zip.on('entry', (e) => { entries.push(e); zip.readEntry(); });
      zip.on('end', async () => {
        try {
          const total = entries.reduce((n, e) => n + (/\/$/.test(e.fileName) ? 0 : e.uncompressedSize), 0);
          let done = 0, lastTick = 0;
          onProgress(0, total);
          await fsp.mkdir(root, { recursive: true });
          for (const e of entries) {
            if (signal?.aborted) throw new Error('cancelled');
            const target = path.resolve(root, e.fileName);
            if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`Bad path in download: ${e.fileName}`);
            if (/\/$/.test(e.fileName)) { await fsp.mkdir(target, { recursive: true }); continue; }
            await fsp.mkdir(path.dirname(target), { recursive: true });
            const rs = await new Promise((res, rej) => zip.openReadStream(e, (er, s) => (er ? rej(er) : res(s))));
            // Gather the unzipped data into 8 MB blocks before writing: far fewer, bigger writes,
            // which is much faster on hard drives and external drives.
            let held = [], heldBytes = 0;
            const counter = new Transform({
              transform(chunk, _enc, cb) {
                if (signal?.aborted) return cb(new Error('cancelled'));
                done += chunk.length;
                const now = Date.now();
                if (now - lastTick > 250) { lastTick = now; onProgress(done, total); }
                held.push(chunk); heldBytes += chunk.length;
                if (heldBytes >= 8 << 20) { const b = Buffer.concat(held, heldBytes); held = []; heldBytes = 0; return cb(null, b); }
                cb();
              },
              flush(cb) { cb(null, heldBytes ? Buffer.concat(held, heldBytes) : undefined); },
            });
            await pipeline(rs, counter, fs.createWriteStream(target, { highWaterMark: 16 << 20 }));
          }
          onProgress(total, total);
          zip.close();
          resolve();
        } catch (e) { fail(e); }
      });
      zip.readEntry();
    });
  });
}

module.exports = { GameManager, compareVersions, normalizeCatalog };
