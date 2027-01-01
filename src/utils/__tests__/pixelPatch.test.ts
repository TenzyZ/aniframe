import { describe, expect, it } from 'vitest';
import { zlibSync } from 'fflate';
import { encodeRgbaPng } from '../../services/mcp/pngEncode';
import { compositeOver, cropRgba, decodePng, enlargeRgba, enlargement, unionRect } from '../pixelPatch';

const px = (...pixels: number[][]) => new Uint8ClampedArray(pixels.flat());

/** A PNG with one filter type on every row, which `encodeRgbaPng` never writes. */
function filteredPng(width: number, height: number, rgba: Uint8ClampedArray, filter: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const b = y ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y ? rgba[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter];
      raw[y * (stride + 1) + 1 + x] = (rgba[y * stride + x] - predicted) & 255;
    }
  }
  const png = encodeRgbaPng(width, height, rgba);
  const data = zlibSync(raw);
  // Signature and IHDR are 33 bytes; swap the IDAT chunk (CRCs are not checked).
  const out = new Uint8Array(33 + 12 + data.length + 12);
  out.set(png.subarray(0, 33));
  new DataView(out.buffer).setUint32(33, data.length);
  out.set([73, 68, 65, 84], 37);
  out.set(data, 41);
  out.set(png.subarray(png.length - 12), out.length - 12);
  return out;
}

describe('pixel patches', () => {
  const pixels = px([255, 0, 0, 255], [0, 255, 0, 1], [9, 8, 7, 0], [200, 100, 50, 128], [1, 2, 3, 4], [250, 251, 252, 253]);

  it('decodes a PNG to the exact straight-alpha pixels, whatever its row filter', () => {
    for (let filter = 0; filter < 5; filter++) {
      const image = decodePng(filteredPng(3, 2, pixels, filter));
      expect([image.width, image.height]).toEqual([3, 2]);
      expect(Array.from(image.rgba)).toEqual(Array.from(pixels));
    }
  });

  it('refuses what it cannot read exactly', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow(/PNG/);
    const interlaced = encodeRgbaPng(1, 1, px([0, 0, 0, 0]));
    interlaced[28] = 1;
    expect(() => decodePng(interlaced)).toThrow(/interlaced/);
  });

  it('crops with transparency outside the source', () => {
    const source = { x: 10, y: 10, width: 1, height: 1, rgba: px([1, 2, 3, 255]) };
    const out = cropRgba(source, { x: 9, y: 10, width: 2, height: 1 });
    expect(Array.from(out)).toEqual([0, 0, 0, 0, 1, 2, 3, 255]);
  });

  it('composites straight alpha and leaves untouched pixels exact', () => {
    const under = px([0, 0, 255, 255], [10, 20, 30, 40], [0, 0, 0, 0]);
    const over = px([255, 0, 0, 128], [0, 0, 0, 0], [5, 6, 7, 9]);
    expect(Array.from(compositeOver(under, over))).toEqual([128, 0, 127, 255, 10, 20, 30, 40, 5, 6, 7, 9]);
  });

  it('joins two rectangles', () => {
    expect(unionRect(null, { x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(unionRect({ x: 0, y: 0, width: 2, height: 2 }, { x: 5, y: 1, width: 1, height: 4 })).toEqual({ x: 0, y: 0, width: 6, height: 5 });
  });
});

describe('enlarging', () => {
  /** Grey pixels from their levels, all opaque. */
  const grey = (width: number, levels: number[]) =>
    ({ width, height: levels.length / width, rgba: px(...levels.map((v) => [v, v, v, 255])) });

  it('allows up to 8 times, within the size asked for, and never shrinks', () => {
    expect(enlargement({ width: 80, height: 20 }, 768)).toBe(8);
    expect(enlargement({ width: 128, height: 64 }, 768)).toBe(6);
    expect(enlargement({ width: 10, height: 10 }, 4096, 100)).toBe(8);
    expect(enlargement({ width: 80, height: 20 }, 768, 2)).toBe(2);
    expect(enlargement({ width: 900, height: 20 }, 768)).toBe(1);
  });

  it('gives the same picture back at 1 or less', () => {
    const image = grey(2, [0, 255]);
    expect(enlargeRgba(image, 1)).toBe(image);
    expect(enlargeRgba(image, 0.5)).toBe(image);
  });

  it('keeps flat colour exact and lines the pixel edges up', () => {
    const flat = enlargeRgba(grey(2, [90, 90, 90, 90]), 3.7);
    expect([flat.width, flat.height]).toEqual([7, 7]);
    for (let i = 0; i < flat.rgba.length; i += 4) expect(Array.from(flat.rgba.subarray(i, i + 4))).toEqual([90, 90, 90, 255]);

    // Black up to x = 4, white from there: the edge stays at 4 times the scale.
    const edge = enlargeRgba(grey(8, [0, 0, 0, 0, 255, 255, 255, 255]), 8);
    expect([edge.width, edge.height]).toEqual([64, 8]);
    expect(edge.rgba[31 * 4]).toBeLessThan(128);
    expect(edge.rgba[32 * 4]).toBeGreaterThan(127);
    expect(edge.rgba[0]).toBe(0);
    expect(edge.rgba[63 * 4]).toBe(255);
  });

  it('takes no colour from under transparent pixels', () => {
    // Opaque and half opaque red beside fully transparent green.
    const image = { width: 4, height: 1, rgba: px([200, 0, 0, 255], [200, 0, 0, 128], [0, 255, 0, 0], [0, 255, 0, 0]) };
    const out = enlargeRgba(image, 8);
    let soft = 0;
    for (let i = 0; i < out.rgba.length; i += 4) {
      if (!out.rgba[i + 3]) continue;
      expect([out.rgba[i], out.rgba[i + 1], out.rgba[i + 2]]).toEqual([200, 0, 0]);
      if (out.rgba[i + 3] < 255) soft++;
    }
    expect(soft).toBeGreaterThan(0);
  });

  it('keeps the other fields and the kind of buffer', () => {
    const out = enlargeRgba({ width: 1, height: 1, rgba: new Uint8Array([1, 2, 3, 255]), frame: 7 }, 2);
    expect(out.frame).toBe(7);
    expect(out.rgba).toBeInstanceOf(Uint8Array);
    expect(out.rgba).not.toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(out.rgba.subarray(12))).toEqual([1, 2, 3, 255]);
  });

  /** A black | white edge with a 1 px clear gap and a half-clear pixel, two rows high. */
  const line = [[0, 0, 0, 255], [0, 0, 0, 255], [9, 8, 7, 0], [255, 255, 255, 255], [200, 100, 50, 128]];

  it.each([1, 4, 8])('sharp at %ix repeats every pixel byte for byte', (times) => {
    const rgba = px(...line, ...line);
    const image = { width: 5, height: 2, rgba };
    const out = enlargeRgba(image, times, 'sharp');
    expect([out.width, out.height]).toEqual([5 * times, 2 * times]);
    const at = (x: number, y: number) => Array.from(out.rgba.subarray((y * out.width + x) * 4, (y * out.width + x) * 4 + 4));
    for (let y = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++) expect(at(x, y)).toEqual(line[Math.floor(x / times)]);
    }
    const gap = Array.from({ length: out.width }, (_, x) => at(x, 0)[3]).filter((alpha) => alpha === 0);
    expect(gap).toHaveLength(times);
    expect(rgba).toEqual(px(...line, ...line));
  });

  it('sharp takes a whole number of times, and smooth stays smooth', () => {
    expect(enlargement({ width: 128, height: 64 }, 768, 8, 'sharp')).toBe(6);
    expect(enlargement({ width: 400, height: 100 }, 768, 8, 'sharp')).toBe(1);
    expect(enlargement({ width: 50, height: 10 }, 196, 8, 'sharp')).toBe(3);
    const image = grey(2, [0, 255]);
    expect(enlargeRgba(image, 3.9, 'sharp').width).toBe(6);
    expect(enlargeRgba(image, 1.9, 'sharp')).toBe(image);
    const smooth = enlargeRgba(grey(2, [0, 255]), 8);
    expect(smooth.rgba.some((v, i) => i % 4 === 0 && v > 0 && v < 255)).toBe(true);
  });

  it('turns a 128 px crop into 1024 px well under 100 ms', () => {
    const rgba = new Uint8ClampedArray(128 * 128 * 4).map((_, i) => (i * 37) % 256);
    const times = [0, 1, 2].map(() => {
      const from = performance.now();
      expect(enlargeRgba({ width: 128, height: 128, rgba }, 8).width).toBe(1024);
      return performance.now() - from;
    });
    console.info(`enlargeRgba 128 -> 1024 px: ${Math.min(...times).toFixed(1)} ms`);
    expect(Math.min(...times)).toBeLessThan(100);
  });
});
