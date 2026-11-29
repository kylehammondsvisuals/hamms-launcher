#!/usr/bin/env node
// HAMMS publish tool: makes a game release that players can update to by downloading
// ONLY the parts that changed since the last version.
//
//   node tools/hamms-delta.js publish --game off-the-books --version 0.327.0 --dir "K:\HOUSE_CALL_build\OFF_THE_BOOKS_d327" --notes notes.txt
//
// --dir is the exported game folder (the one with the .exe and .pck in it).
// It looks up the previous release's manifest in the store, cuts the new build into chunks,
// keeps only chunks the previous releases don't already have, and posts a GitHub release with:
//   hamms-delta.json   + <tag>.hstore.001, .002 ...   (the new chunks, compressed, <2 GB each)
// Uses the GitHub CLI (gh) that's already signed in on this PC.
//
// Other commands:
//   pack     same as publish but only writes the files (to --out) without uploading
//   verify   --manifest <url|file> --dir <folder>   checks a folder matches a manifest
//
// Options: --lite (Low Spec build), --full (store every chunk again, no reuse; done automatically
// every so often so a version never depends on too many old releases), --repo owner/name.
// IMPORTANT: never delete old releases of a game that uses these updates; newer versions
// still download their unchanged chunks from them.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const { execFileSync } = require('child_process');
const { promisify } = require('util');
const { CHUNKING, chunkFile, listFiles } = require('../src/delta');

const deflate = promisify(zlib.deflateRaw);
const PART_MAX = 1_900_000_000; // GitHub allows 2 GB per file
const MAX_STORES = 24; // more than this many old releases referenced -> store everything fresh

function args() {
  const a = process.argv.slice(2);
  const o = { cmd: a[0] };
  for (let i = 1; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    if (a[i + 1] && !a[i + 1].startsWith('--')) o[k] = a[++i]; else o[k] = true;
  }
  return o;
}

function fetchText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'HAMMS-Publish' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 8) {
        res.resume(); return resolve(fetchText(new URL(res.headers.location, url).toString(), redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url} -> ${res.statusCode}`)); }
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => (s += d)); res.on('end', () => resolve(s));
    }).on('error', reject);
  });
}
const loadJson = async (src) => JSON.parse(/^https?:/.test(src) ? await fetchText(src) : fs.readFileSync(src, 'utf8'));

async function previousManifest(o) {
  if (o.prev) return loadJson(o.prev);
  try {
    const cat = await loadJson(`https://raw.githubusercontent.com/${o.repo}/main/catalog.json?t=${Date.now()}`);
    const g = (cat.games || []).find((x) => x.id === o.game);
    const b = g && g.builds && g.builds[o.lite ? 'lite' : 'standard'];
    if (b && b.delta && b.delta.manifestUrl) { console.log(`previous version in the store: ${b.version}`); return loadJson(b.delta.manifestUrl); }
  } catch (e) { console.log(`(couldn't read the store: ${e.message})`); }
  return null;
}

const gb = (n) => `${(n / 1e9).toFixed(2)} GB`;

async function pack(o) {
  if (!o.dir || !o.game || !o.version) throw new Error('Need --dir, --game and --version');
  const dir = path.resolve(o.dir);
  const tag = `${o.game}${o.lite ? '-lite' : ''}-v${o.version}`;
  const out = path.resolve(o.out || path.join(path.dirname(dir), `_hamms_release_${tag}`));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const base = `https://github.com/${o.repo}/releases/download/${tag}/`;

  let prev = o.full ? null : await previousManifest(o);
  if (prev && prev.chunking && prev.chunking.gear !== CHUNKING.gear) prev = null;
  if (prev) {
    const used = new Set(); for (const f of prev.files) for (const c of f.chunks) used.add(c[2]);
    if (used.size >= MAX_STORES) { console.log(`previous version pulls from ${used.size} releases: storing everything fresh this time`); prev = null; }
  }

  // Known chunks: hash -> [store, off, clen, z] (store indexes into `stores`).
  const stores = prev ? prev.stores.map((s) => ({ ...s })) : [];
  const known = new Map();
  if (prev) for (const f of prev.files) for (const c of f.chunks) if (!known.has(c[0])) known.set(c[0], [c[2], c[3], c[4], c[5]]);

  // New store parts are written as we go.
  let part = null; // { index, name, fd, size }
  const parts = [];
  const openPart = () => {
    const n = parts.length + 1;
    const name = `${tag}.hstore.${String(n).padStart(3, '0')}`;
    part = { index: stores.length, name, file: path.join(out, name), fd: fs.openSync(path.join(out, name), 'w'), size: 0 };
    stores.push({ name, url: base + name, size: 0 });
    parts.push(part);
  };
  const store = (buf) => {
    if (!part || part.size + buf.length > PART_MAX) { if (part) fs.closeSync(part.fd); openPart(); }
    fs.writeSync(part.fd, buf, 0, buf.length, part.size);
    const ref = [part.index, part.size, buf.length];
    part.size += buf.length; stores[part.index].size = part.size;
    return ref;
  };

  const files = listFiles(dir);
  const total = files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  console.log(`${tag}: ${files.length} files, ${gb(total)}`);
  let readBytes = 0, newBytes = 0, lastLog = 0;
  const manifest = { format: 1, game: o.game, build: o.lite ? 'lite' : 'standard', version: String(o.version), tag, created: new Date().toISOString(), chunking: CHUNKING, stores, files: [] };

  for (const rel of files) {
    const entry = { path: rel, size: fs.statSync(path.join(dir, rel)).size, chunks: [] };
    manifest.files.push(entry);
    // Compress up to 6 chunks at once (zlib runs on background threads), write them in order.
    const queue = [];
    const flush = async (all) => {
      while (queue.length && (all || queue.length >= 6)) {
        const q = queue.shift();
        if (q.ref) { q.slot.push(...q.ref); continue; }
        const z = await q.z;
        const useZ = z.length < q.len;
        const ref = store(useZ ? z : q.data);
        newBytes += ref[2];
        const full = [ref[0], ref[1], ref[2], useZ ? 1 : 0];
        known.set(q.hash, full);
        q.slot.push(...full);
        for (const w of q.waiters) w.push(...full);
      }
    };
    const pending = new Map(); // hash -> queued item (same chunk twice in one build)
    await chunkFile(path.join(dir, rel), {
      withData: true,
      onBytes: (n) => { readBytes += n; const now = Date.now(); if (now - lastLog > 3000) { lastLog = now; console.log(`  ${(readBytes / total * 100).toFixed(1)}%  new data so far ${gb(newBytes)}`); } },
      onChunk: async (c) => {
        const slot = [c.hash, c.len];
        entry.chunks.push(slot);
        if (known.has(c.hash)) { queue.push({ slot, ref: known.get(c.hash) }); }
        else if (pending.has(c.hash)) { pending.get(c.hash).waiters.push(slot); }
        else { const q = { slot, hash: c.hash, len: c.len, data: c.data, z: deflate(c.data, { level: 4 }), waiters: [] }; pending.set(c.hash, q); queue.push(q); }
        await flush(false);
      },
    });
    await flush(true);
  }
  if (part) fs.closeSync(part.fd);

  // Drop old stores nothing points at any more, and renumber.
  const used = new Set(); for (const f of manifest.files) for (const c of f.chunks) used.add(c[2]);
  const keep = stores.map((s, i) => i).filter((i) => used.has(i));
  const remap = new Map(keep.map((oldI, newI) => [oldI, newI]));
  manifest.stores = keep.map((i) => stores[i]);
  for (const f of manifest.files) for (const c of f.chunks) c[2] = remap.get(c[2]);
  const uniq = new Map(); for (const f of manifest.files) for (const c of f.chunks) uniq.set(c[0], c[4]);
  manifest.size = total;
  manifest.downloadSize = [...uniq.values()].reduce((n, x) => n + x, 0);
  manifest.newBytes = newBytes;
  fs.writeFileSync(path.join(out, 'hamms-delta.json'), JSON.stringify(manifest));
  console.log(`done: ${gb(total)} game, ${gb(newBytes)} of new data to upload (${parts.length} file${parts.length === 1 ? '' : 's'}), full download ${gb(manifest.downloadSize)}`);
  return { out, tag, manifest, files: ['hamms-delta.json', ...parts.map((p) => p.name)] };
}

async function publish(o) {
  const r = await pack(o);
  const title = o.title || `${o.game} ${o.version}${o.lite ? ' (Low Spec)' : ''}`;
  const notesFile = o.notes && fs.existsSync(o.notes) ? path.resolve(o.notes) : path.join(r.out, 'notes.txt');
  if (!(o.notes && fs.existsSync(o.notes))) fs.writeFileSync(notesFile, o.notes && o.notes !== true ? String(o.notes) : '- Bug fixes and improvements\n');
  console.log(`uploading ${r.tag} …`);
  execFileSync('gh', ['release', 'create', r.tag, '-R', o.repo, '--title', title, '--notes-file', notesFile, ...r.files.map((f) => path.join(r.out, f))], { stdio: 'inherit' });
  console.log(`published ${r.tag}. The store updates in about a minute.`);
}

async function verify(o) {
  const m = await loadJson(o.manifest);
  const dir = path.resolve(o.dir);
  let bad = 0;
  for (const f of m.files) {
    const hashes = [];
    await chunkFile(path.join(dir, f.path), { onChunk: (c) => hashes.push(c.hash) });
    const ok = hashes.length === f.chunks.length && hashes.every((h, i) => h === f.chunks[i][0]);
    if (!ok) { bad++; console.log(`DIFFERENT: ${f.path}`); }
  }
  console.log(bad ? `${bad} file(s) differ` : 'all files match');
  process.exitCode = bad ? 1 : 0;
}

if (require.main === module) {
  const o = args();
  o.repo = o.repo || 'kylehammondsvisuals/hamms-games';
  const run = { pack, publish, verify }[o.cmd];
  if (!run) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 23).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); }
  run(o).catch((e) => { console.error(`ERROR: ${e.message}`); process.exit(1); });
}

module.exports = { pack };
