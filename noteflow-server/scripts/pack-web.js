'use strict';
/**
 * Pack public/app into web-assets.tar.gz.b64.partN text files.
 * Why: the GitHub connector pushes UTF-8 text only (no binary), the
 * same constraint that produced noteflow-app.apk.b64.partN. The server
 * unpacks these parts at boot when public/app is absent (see
 * ensureWebAssets in server.js), so Render needs no Docker step.
 * Run after scripts/build-web.js whenever the web edition changes.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const serverDir = path.join(__dirname, '..');
const appDir = path.join(serverDir, 'public', 'app');
if (!fs.existsSync(path.join(appDir, 'index.html'))) {
  console.error('public/app missing — run scripts/build-web.js first');
  process.exit(1);
}

function tarFile(name, data) {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0; for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(pad, 0)]);
}

const chunks = [];
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name), r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(p, r);
    else if (e.isFile()) chunks.push(tarFile('app/' + r, fs.readFileSync(p)));
  }
})(appDir, '');
chunks.push(Buffer.alloc(1024, 0));
const gz = zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
const b64 = gz.toString('base64');
const PART = 3 * 1024 * 1024;
for (const f of fs.readdirSync(serverDir))
  if (/^web-assets\.tar\.gz\.b64\.part\d+$/.test(f)) fs.unlinkSync(path.join(serverDir, f));
let n = 0;
for (let i = 0; i < b64.length; i += PART) {
  fs.writeFileSync(path.join(serverDir, `web-assets.tar.gz.b64.part${n}`), b64.slice(i, i + PART));
  n++;
}
console.log(`Packed public/app: ${(gz.length / 1048576).toFixed(1)}MB gz, ${n} base64 parts`);
