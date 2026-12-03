// Generates PNG test fixtures in memory (no files in the repo): a colourful gradient.
import { deflateSync } from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** An RGB PNG, width×height, with a gradient tinted by `hue` (0..2). */
export function gradientPng(width: number, height: number, hue = 0): Buffer {
  return encodePng(width, height, (x, y) => {
    const px = [Math.round((x / width) * 255), Math.round((y / height) * 255), (x * y) % 256];
    return [px[hue % 3], px[(1 + hue) % 3], px[(2 + hue) % 3]];
  });
}

/**
 * A square cartoon cat face (size×size) on a sky-blue background: a big orange
 * head with ears, large eyes, a nose, a mouth and whiskers — recognisable only
 * if the whole image is visible.
 */
export function cartoonPng(size: number): Buffer {
  const s = size;
  const inCircle = (x: number, y: number, cx: number, cy: number, r: number) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  const inTri = (x: number, y: number, a: number[], b: number[], c: number[]) => {
    const d = (p: number[], q: number[]) => (x - q[0]) * (p[1] - q[1]) - (p[0] - q[0]) * (y - q[1]);
    const d1 = d(a, b), d2 = d(b, c), d3 = d(c, a);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  };
  const near = (x: number, y: number, x1: number, y1: number, x2: number, y2: number, w: number) => {
    const t = Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2)));
    return Math.hypot(x - (x1 + t * (x2 - x1)), y - (y1 + t * (y2 - y1))) <= w;
  };
  return encodePng(s, s, (px, py) => {
    const x = px / s, y = py / s;
    // whiskers, eyes, nose, mouth over the head
    for (const [x1, y1, x2, y2] of [[0.3, 0.62, 0.08, 0.56], [0.3, 0.66, 0.08, 0.68], [0.7, 0.62, 0.92, 0.56], [0.7, 0.66, 0.92, 0.68]])
      if (near(x, y, x1, y1, x2, y2, 0.006)) return [40, 30, 30];
    for (const ex of [0.36, 0.64]) {
      if (inCircle(x, y, ex + 0.02, 0.44, 0.03)) return [255, 255, 255];
      if (inCircle(x, y, ex, 0.46, 0.07)) return [30, 40, 60];
      if (inCircle(x, y, ex, 0.46, 0.1)) return [250, 250, 245];
    }
    if (inTri(x, y, [0.46, 0.58], [0.54, 0.58], [0.5, 0.63])) return [240, 110, 140];
    if (near(x, y, 0.5, 0.63, 0.44, 0.69, 0.008) || near(x, y, 0.5, 0.63, 0.56, 0.69, 0.008)) return [40, 30, 30];
    if (inCircle(x, y, 0.27, 0.62, 0.05) || inCircle(x, y, 0.73, 0.62, 0.05)) return [250, 150, 120]; // cheeks
    if (inCircle(x, y, 0.5, 0.55, 0.36)) return [250, 170, 60];
    if (inTri(x, y, [0.16, 0.42], [0.2, 0.1], [0.42, 0.24]) || inTri(x, y, [0.84, 0.42], [0.8, 0.1], [0.58, 0.24])) {
      if (inTri(x, y, [0.22, 0.36], [0.23, 0.17], [0.36, 0.26]) || inTri(x, y, [0.78, 0.36], [0.77, 0.17], [0.64, 0.26])) return [250, 190, 200];
      return [250, 170, 60];
    }
    return [130, 200, 240];
  });
}

/** An RGB PNG from a pixel function. */
function encodePng(width: number, height: number, pixel: (x: number, y: number) => number[]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = pixel(x, y);
      for (let i = 0; i < 3; i++) raw[row + 1 + x * 3 + i] = px[i];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
