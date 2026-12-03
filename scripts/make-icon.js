'use strict';
// Draws the app icon (the orb ring) and writes assets/icon.png, assets/icon.ico
// and the tray images. Run with: node scripts/make-icon.js

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ASSETS = path.join(__dirname, '..', 'assets');
const SAMPLES = 4;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (value) => Math.min(1, Math.max(0, value));
const mix = (a, b, t) => a + (b - a) * t;

/** Colour and coverage at a point; x and y run from -1 to 1. */
function sample(x, y, size) {
  const r = Math.hypot(x, y);
  if (r > 0.97) return [0, 0, 0, 0];
  // Small sizes get a thicker ring so it stays readable in the tray.
  const width = size <= 32 ? 0.17 : 0.1;
  const distance = Math.abs(r - 0.58);
  const ring = clamp(1 - distance / width);
  const glow = Math.exp(-((distance / (width * 2.6)) ** 2)) * 0.45;
  const t = (Math.atan2(y, x) / Math.PI + 1) / 2;
  const sweep = 0.5 - 0.5 * Math.cos(t * Math.PI * 2);
  const colour = [mix(76, 150, sweep), mix(201, 110, sweep), 255];
  const light = clamp(ring ** 0.6 + glow);
  return [mix(4, colour[0], light), mix(5, colour[1], light), mix(10, colour[2], light), 1];
}

function draw(size) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = ((px + (sx + 0.5) / SAMPLES) / size) * 2 - 1;
          const y = ((py + (sy + 0.5) / SAMPLES) / size) * 2 - 1;
          const [r, g, b, a] = sample(x, y, size);
          red += r * a;
          green += g * a;
          blue += b * a;
          alpha += a;
        }
      }
      const at = (py * size + px) * 4;
      if (alpha > 0) rgba.set([Math.round(red / alpha), Math.round(green / alpha), Math.round(blue / alpha), Math.round((alpha / SAMPLES ** 2) * 255)], at);
    }
  }
  return png(size, rgba);
}

function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, index) => {
    const at = 6 + index * 16;
    header.set([size % 256, size % 256, 0, 0], at);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.data)]);
}

fs.writeFileSync(path.join(ASSETS, 'icon.png'), draw(256));
fs.writeFileSync(path.join(ASSETS, 'tray.png'), draw(16));
fs.writeFileSync(path.join(ASSETS, 'tray@2x.png'), draw(32));
fs.writeFileSync(path.join(ASSETS, 'icon.ico'), ico([16, 24, 32, 48, 64, 256].map((size) => ({ size, data: draw(size) }))));
console.log('[icon] wrote icon.png, icon.ico, tray.png and tray@2x.png to assets/');
