// HAMMS "only download what changed" updates — shared by the launcher and the publish tool.
//
// Every file of a game build is cut into pieces ("chunks", ~2 MB each) at points picked by the
// file's own content (content-defined chunking). Because the cut points follow the content,
// changing one texture in a 13 GB .pck only changes the chunks around that texture: everything
// before and after it cuts into exactly the same chunks as last version.
//
// A release publishes:
//   hamms-delta.json      the manifest: every file, as a list of chunks (hash, size, where to get it)
//   <tag>.hstore.001 ...  the NEW chunks only, each compressed; unchanged chunks point at the
//                         store files of earlier releases (so never delete old releases).
// The launcher looks at what the player already has (the installed game), and downloads only
// the chunks it doesn't have.

const fs = require('fs');
const crypto = require('crypto');

const CHUNKING = { min: 512 * 1024, avg: 2 * 1024 * 1024, max: 8 * 1024 * 1024, gear: 'hamms1' };

// 256 fixed random numbers (the same on every PC, forever) for the rolling hash.
const GEAR = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) t[i] = crypto.createHash('sha256').update(`hamms-gear-${i}`).digest().readUInt32LE(0);
  return t;
})();

// FastCDC-style cut masks: harder to cut before the average size, easier after it.
const bitsFor = (n) => Math.round(Math.log2(n));
const MASK_S = (2 ** (bitsFor(CHUNKING.avg) + 2) - 1) >>> 0; // 23 bits
const MASK_L = (2 ** (bitsFor(CHUNKING.avg) - 2) - 1) >>> 0; // 19 bits

const chunkHash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);

// Reads a file and calls onChunk({ hash, off, len, data? }) for each chunk, in order.
// withData: also hand over the chunk's bytes (the publish tool needs them; the launcher's
// scan of an installed game does not). onBytes(n) reports reading progress.
async function chunkFile(file, { withData = false, onChunk, onBytes, signal } = {}) {
  const fd = await fs.promises.open(file, 'r');
  const BLOCK = 16 << 20;
  const buf = Buffer.allocUnsafe(BLOCK);
  let fileOff = 0;          // offset of buf[0] in the file
  let chunkStart = 0;       // file offset where the current chunk began
  let fp = 0;
  let hasher = crypto.createHash('sha256');
  let parts = [];           // pieces of the current chunk's bytes (withData only)
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('cancelled');
      const { bytesRead } = await fd.read(buf, 0, BLOCK, fileOff);
      if (!bytesRead) break;
      let segStart = 0; // where the current chunk's bytes start inside this block
      // Tight loop: skip the first `min` bytes of a chunk (never cut there), use the strict
      // mask until `avg`, the loose mask after it, and force a cut at `max`.
      let i = Math.max(0, chunkStart + CHUNKING.min - 1 - fileOff);
      while (i < bytesRead) {
        const avgEnd = Math.min(bytesRead, chunkStart + CHUNKING.avg - 1 - fileOff);
        const maxAt = chunkStart + CHUNKING.max - 1 - fileOff; // index where len === max
        let cutAt = -1;
        for (; i < avgEnd; i++) {
          fp = ((fp << 1) + GEAR[buf[i]]) | 0;
          if ((fp & MASK_S) === 0) { cutAt = i; break; }
        }
        if (cutAt < 0 && i >= avgEnd && avgEnd < bytesRead) {
          const lim = Math.min(bytesRead - 1, maxAt);
          for (; i <= lim; i++) {
            fp = ((fp << 1) + GEAR[buf[i]]) | 0;
            if ((fp & MASK_L) === 0 || i === maxAt) { cutAt = i; break; }
          }
        }
        if (cutAt < 0) break; // need more data
        const piece = buf.subarray(segStart, cutAt + 1);
        hasher.update(piece);
        if (withData) parts.push(Buffer.from(piece));
        await onChunk({ hash: hasher.digest('hex').slice(0, 32), off: chunkStart, len: fileOff + cutAt + 1 - chunkStart, data: withData ? Buffer.concat(parts) : undefined });
        chunkStart = fileOff + cutAt + 1; segStart = cutAt + 1; fp = 0;
        hasher = crypto.createHash('sha256'); parts = [];
        i = Math.max(cutAt + 1, chunkStart + CHUNKING.min - 1 - fileOff);
      }
      if (segStart < bytesRead) {
        const piece = buf.subarray(segStart, bytesRead);
        hasher.update(piece);
        if (withData) parts.push(Buffer.from(piece));
      }
      fileOff += bytesRead;
      if (onBytes) onBytes(bytesRead);
    }
    if (fileOff > chunkStart) {
      await onChunk({ hash: hasher.digest('hex').slice(0, 32), off: chunkStart, len: fileOff - chunkStart, data: withData ? Buffer.concat(parts) : undefined });
    }
  } finally {
    await fd.close();
  }
  return fileOff;
}

// All files under dir (relative paths with forward slashes), biggest last so small ones go first.
function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = require('path').join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else if (e.isFile()) out.push(require('path').relative(base, p).split(require('path').sep).join('/'));
  }
  return out.sort();
}

module.exports = { CHUNKING, chunkFile, chunkHash, listFiles };
