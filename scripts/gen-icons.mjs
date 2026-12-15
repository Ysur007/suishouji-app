// Generate PWA icons (PNG) from the favicon design, no image deps.
// Icons are build artifacts (gitignored); prebuild regenerates them.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BG = [0x1b, 0x19, 0x17], FG = [0xf6, 0xef, 0xe4], CLEAR = [0, 0, 0, 0];

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x / size, y / size);
      raw.set([r, g, b, a], row + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
// favicon.svg geometry in a 64x64 viewBox; maskable uses full-bleed bg + safe zone.
function makeIcon(size, maskable) {
  const scale = maskable ? 0.8 : 1, off = (1 - scale) / 2;
  return png(size, (u, v) => {
    const x = ((u - off) / scale) * 64, y = ((v - off) / scale) * 64;
    if (!maskable) {
      const r = 16, cx = Math.max(r, Math.min(64 - r, x)), cy = Math.max(r, Math.min(64 - r, y));
      if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return CLEAR;
    }
    if (x < 0 || x > 64 || y < 0 || y > 64) return [...BG, 255];
    const lines = [[18, 24, 34], [18, 33, 46], [18, 42, 31]];
    for (const [x1, ly, x2] of lines) {
      const cx = Math.max(x1, Math.min(x2, x));
      if ((x - cx) ** 2 + (y - ly) ** 2 <= 2.2 ** 2) return [...FG, 255];
    }
    return [...BG, 255];
  });
}
mkdirSync(join(root, 'public/icons'), { recursive: true });
writeFileSync(join(root, 'public/icons/icon-192.png'), makeIcon(192, false));
writeFileSync(join(root, 'public/icons/icon-512.png'), makeIcon(512, false));
writeFileSync(join(root, 'public/icons/icon-maskable-512.png'), makeIcon(512, true));
console.log('icons generated');
