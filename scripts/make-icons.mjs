// Generate the extension's PNG icons (16/48/128) with no dependencies.
// Draws a blue rounded square with a white download arrow.
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixelAt) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelAt(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed-distance helpers (normalised coords 0..1)
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function inRoundRect(x, y, r) {
  const cx = clamp(x, r, 1 - r), cy = clamp(y, r, 1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
}
function segDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, wx = px - ax, wy = py - ay;
  const t = clamp((wx * vx + wy * vy) / (vx * vx + vy * vy), 0, 1);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}
function icon(size) {
  const R = 0.22, TH = 0.065; // corner radius, stroke half-width
  return png(size, (px, py) => {
    const x = (px + 0.5) / size, y = (py + 0.5) / size;
    // background rounded square
    if (!inRoundRect(x, y, R)) return [0, 0, 0, 0];
    // blue gradient
    const t = clamp((x + y) / 2, 0, 1);
    const r = 47, g = Math.round(110 + t * 40), b = Math.round(220 + t * 25);
    // white arrow: shaft from (0.5,0.22)->(0.5,0.58), head to (0.30,0.42)&(0.70,0.42), tray at y=0.74
    const dShaft = segDist(x, y, 0.5, 0.24, 0.5, 0.58);
    const dL = segDist(x, y, 0.5, 0.58, 0.30, 0.40);
    const dR = segDist(x, y, 0.5, 0.58, 0.70, 0.40);
    const dTrayL = segDist(x, y, 0.30, 0.74, 0.42, 0.74);
    const dTrayR = segDist(x, y, 0.58, 0.74, 0.70, 0.74);
    const dTrayM = segDist(x, y, 0.42, 0.74, 0.58, 0.74);
    const d = Math.min(dShaft, dL, dR, dTrayL, dTrayR, dTrayM);
    if (d <= TH) return [255, 255, 255, 255];
    return [r, g, b, 255];
  });
}

const outDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'extension', 'icons');
fs.mkdirSync(outDir, { recursive: true });
for (const s of [16, 48, 128]) {
  fs.writeFileSync(path.join(outDir, `icon${s}.png`), icon(s));
  console.log('wrote', `icon${s}.png`);
}
