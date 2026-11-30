import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

function cropModules(dark) {
  const rows = dark.map((row, y) => row.some(Boolean) ? y : -1).filter(y => y >= 0);
  const cols = dark[0].map((_, x) => dark.some(row => row[x]) ? x : -1).filter(x => x >= 0);
  const [top, left] = [rows[0], cols[0]], side = cols.at(-1) - left + 1;
  let finder = 0; while (dark[top][left + finder]) finder++;
  const unit = finder / 7, size = Math.round(side / unit);
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => dark[Math.floor(top + (y + 0.5) * unit)][Math.floor(left + (x + 0.5) * unit)]));
}

export function pngModules(png) {
  const chunks = {};
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8);
    chunks[type] = Buffer.concat([chunks[type] ?? Buffer.alloc(0), png.subarray(at + 8, at + 8 + length)]); at += length + 12;
  }
  const width = chunks.IHDR.readUInt32BE(0), height = chunks.IHDR.readUInt32BE(4), pixels = inflateSync(chunks.IDAT);
  assert.deepEqual([...chunks.IHDR.subarray(8)], [8, 0, 0, 0, 0], '8-bit grayscale, no interlace');
  return cropModules(Array.from({ length: height }, (_, y) => {
    assert.equal(pixels[y * (width + 1)], 0, 'unfiltered rows');
    return Array.from({ length: width }, (_, x) => pixels[y * (width + 1) + 1 + x] < 128);
  }));
}

export function textModules(lines, { keepMargin = false } = {}) {
  const halves = { ' ': [true, true], '▄': [true, false], '▀': [false, true], '█': [false, false] };
  const matrix = lines.flatMap(line => [0, 1].map(half => [...line].map(c => halves[c][half])));
  return keepMargin ? matrix : cropModules(matrix);
}

export function svgModules(svg) {
  const size = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)?.[1]);
  const dark = /fill="#000" d="([^"]+)"/.exec(svg)?.[1];
  assert.ok(size > 0 && dark);
  const matrix = Array.from({ length: size }, () => Array(size).fill(false));
  for (const [, x, y] of dark.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) matrix[Number(y)][Number(x)] = true;
  return matrix;
}

export async function decodeQr(matrix, quietZone) {
  const { default: jsQR } = await import('jsqr');
  const scale = 8;
  const width = (matrix[0].length + quietZone * 2) * scale;
  const height = (matrix.length + quietZone * 2) * scale;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!matrix[Math.floor(y / scale) - quietZone]?.[Math.floor(x / scale) - quietZone]) continue;
      const offset = (y * width + x) * 4;
      rgba.fill(0, offset, offset + 3);
    }
  }
  return jsQR(rgba, width, height, { inversionAttempts: 'dontInvert' })?.data;
}

