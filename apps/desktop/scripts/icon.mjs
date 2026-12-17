// Draws the application icon: green letters and a cursor on a dark rounded square.
// It writes png, icns and ico files itself, so no image library is needed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const GLYPHS = {
  I: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
};
const WORD = 'ISPF';
const BACK = [13, 20, 17];
const EDGE = [38, 70, 50];
const GREEN = [63, 224, 106];
const RED = [255, 112, 98];
const CELL = 1 / 29;

function inRoundedSquare(x, y, inset, radius) {
  const dx = Math.max(inset + radius - x, 0, x - (1 - inset - radius));
  const dy = Math.max(inset + radius - y, 0, y - (1 - inset - radius));
  return x >= inset && x <= 1 - inset && y >= inset && y <= 1 - inset && dx * dx + dy * dy <= radius * radius;
}

/** Color at a point of the unit square, or undefined where the icon is transparent. */
function colorAt(x, y, margin) {
  const radius = 0.2 * (1 - 2 * margin);
  if (!inRoundedSquare(x, y, margin, radius)) return undefined;
  const border = 0.012;
  if (!inRoundedSquare(x, y, margin + border, radius - border)) return EDGE;
  // The drawing area is 29 cells wide: four letters of 5 cells, gaps of 1 and 3 cells at the sides.
  const u = (x - margin) / (1 - 2 * margin) / CELL - 3;
  const v = (y - margin) / (1 - 2 * margin) / CELL;
  const col = Math.floor(u);
  const row = Math.floor((v - 7) / 1.4);
  if (col >= 0 && col < 23 && v >= 7 && row < 7 && GLYPHS[WORD[Math.floor(col / 6)]][row][col % 6] === '#') return GREEN;
  // A command line below the letters: a red line and the cursor.
  if (v >= 20.5 && v < 22 && u >= 0 && u < 15) return RED;
  if (v >= 19 && v < 22 && u >= 17 && u < 20) return GREEN;
  return BACK;
}

/** RGBA pixels, smoothed with 4x4 samples per pixel. */
function draw(size, margin) {
  const out = Buffer.alloc(size * size * 4);
  const steps = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let i = 0; i < steps * steps; i++) {
        const c = colorAt((px + ((i % steps) + 0.5) / steps) / size, (py + (Math.floor(i / steps) + 0.5) / steps) / size, margin);
        if (!c) continue;
        hits++;
        for (let k = 0; k < 3; k++) sum[k] += c[k];
      }
      const at = (py * size + px) * 4;
      for (let k = 0; k < 3; k++) out[at + k] = hits ? Math.round(sum[k] / hits) : 0;
      out[at + 3] = Math.round((hits * 255) / (steps * steps));
    }
  }
  return out;
}

function png(size, pixels) {
  const chunk = (type, body) => {
    const data = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const out = Buffer.alloc(data.length + 8);
    out.writeUInt32BE(body.length, 0);
    data.copy(out, 4);
    out.writeUInt32BE(crc32(data), data.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  // Each row starts with a filter byte; 0 means no filter.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function icns(images) {
  const types = [['icp4', 16], ['icp5', 32], ['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic08', 256], ['ic13', 256], ['ic09', 512], ['ic14', 512], ['ic10', 1024]];
  const parts = types.map(([type, size]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(images.get(size).length + 8, 4);
    return Buffer.concat([head, images.get(size)]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

/** Small ico images must be uncompressed bitmaps for older Windows tools: BGRA rows from the bottom up and an empty mask. */
function bitmap(size, pixels) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const body = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      body.set([pixels[from + 2], pixels[from + 1], pixels[from], pixels[from + 3]], ((size - 1 - y) * size + x) * 4);
    }
  }
  return Buffer.concat([head, body, Buffer.alloc(Math.ceil(size / 32) * 4 * size)]);
}

function ico(entries) {
  const head = Buffer.alloc(6 + entries.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(([size, data], i) => {
    const at = 6 + i * 16;
    head.set([size % 256, size % 256, 0, 0, 1, 0, 32, 0], at);
    head.writeUInt32LE(data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...entries.map(([, data]) => data)]);
}

/** Writes icon.icns, icon.ico, icon.png and a folder of png sizes for Linux. */
export function writeIcons(folder) {
  mkdirSync(join(folder, 'png'), { recursive: true });
  // macOS expects free space around the shape, the other systems do not.
  writeFileSync(join(folder, 'icon.icns'), icns(new Map([16, 32, 64, 128, 256, 512, 1024].map((s) => [s, png(s, draw(s, 0.1))]))));
  writeFileSync(join(folder, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256].map((s) => {
    const pixels = draw(s, 0.01);
    return [s, s === 256 ? png(s, pixels) : bitmap(s, pixels)];
  })));
  for (const s of [16, 32, 48, 64, 128, 256, 512]) writeFileSync(join(folder, 'png', `${s}x${s}.png`), png(s, draw(s, 0.01)));
}
