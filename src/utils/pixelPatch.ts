/** Exact work on straight-alpha RGBA8 pixels, which a 2D canvas cannot do: it premultiplies. */
import { unzlibSync } from 'fflate';

export interface Rgba {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MAX_PIXELS = 64 * 1024 * 1024;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Reads an 8-bit, non-interlaced PNG without changing a pixel. */
export function decodePng(bytes: Uint8Array): Rgba {
  if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    throw new Error('Not a PNG picture.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const [depth, type, , , interlace] = bytes.subarray(24, 29);
  const channels = CHANNELS[type];
  if (depth !== 8 || !channels || interlace) throw new Error('Only 8-bit, non-interlaced PNG pictures can be read exactly.');
  if (!width || !height || width * height > MAX_PIXELS) throw new Error('The PNG picture is too large.');

  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = view.getUint32(at);
    const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (name === 'IDAT') idat.push(data);
    else if (name === 'PLTE') palette = data;
    else if (name === 'tRNS') transparency = data;
    else if (name === 'IEND') break;
    at += 12 + length;
  }
  const packed = new Uint8Array(idat.reduce((n, d) => n + d.length, 0));
  idat.reduce((at, d) => (packed.set(d, at), at + d.length), 0);
  const stride = width * channels;
  const raw = unzlibSync(packed, { out: new Uint8Array((stride + 1) * height) });
  if (raw.length !== (stride + 1) * height) throw new Error('The PNG picture is cut short.');

  const lines = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= channels ? lines[i - channels] : 0;
      const b = y ? lines[i - stride] : 0;
      const c = x >= channels && y ? lines[i - stride - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      lines[i] = raw[y * (stride + 1) + 1 + x] + predicted;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  const keyed = (at: number) =>
    transparency !== null && (type === 0 || type === 2) &&
    Array.from({ length: channels }, (_, c) => lines[at + c] === transparency![c * 2 + 1]).every(Boolean);
  for (let p = 0; p < width * height; p++) {
    const at = p * channels;
    const to = p * 4;
    if (type === 3) {
      const index = lines[at];
      if (!palette) throw new Error('The PNG picture has no palette.');
      rgba.set(palette.subarray(index * 3, index * 3 + 3), to);
      rgba[to + 3] = transparency?.[index] ?? 255;
    } else {
      const grey = type === 0 || type === 4;
      rgba[to] = lines[at];
      rgba[to + 1] = lines[grey ? at : at + 1];
      rgba[to + 2] = lines[grey ? at : at + 2];
      rgba[to + 3] = type === 4 || type === 6 ? lines[at + channels - 1] : keyed(at) ? 0 : 255;
    }
  }
  return { width, height, rgba };
}

export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

export function unionRect(a: Rect | null, b: Rect): Rect {
  if (!a) return { x: b.x, y: b.y, width: b.width, height: b.height };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

/** The pixels of `rect`, transparent wherever `source` has none. Both are in document coordinates. */
export function cropRgba(source: Rect & { rgba: Uint8ClampedArray } | null, rect: Rect): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rect.width * rect.height * 4);
  const shared = source && intersectRect(source, rect);
  if (!source || !shared) return out;
  for (let y = shared.y; y < shared.y + shared.height; y++) {
    const from = ((y - source.y) * source.width + shared.x - source.x) * 4;
    out.set(source.rgba.subarray(from, from + shared.width * 4), ((y - rect.y) * rect.width + shared.x - rect.x) * 4);
  }
  return out;
}

/** The size a picture takes on a canvas: whole and inside it, covering it, or its own. */
export function fitSize(
  fit: 'contain' | 'cover' | 'original',
  from: { width: number; height: number },
  canvas: { width: number; height: number }
): { width: number; height: number } {
  const scales = [canvas.width / from.width, canvas.height / from.height];
  const scale = fit === 'contain' ? Math.min(...scales) : fit === 'cover' ? Math.max(...scales) : 1;
  return { width: Math.max(1, Math.round(from.width * scale)), height: Math.max(1, Math.round(from.height * scale)) };
}

/** Averages a picture down until its longer side is at most `maxSide`; transparency does not bleed colour. */
export function shrinkRgba(image: Rgba, maxSide: number): Rgba {
  const longest = Math.max(image.width, image.height);
  if (longest <= maxSide) return image;
  const { width, height } = fitSize('contain', image, {
    width: (image.width * maxSide) / longest,
    height: (image.height * maxSide) / longest,
  });
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const top = Math.floor((y * image.height) / height);
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const left = Math.floor((x * image.width) / width);
      const right = Math.max(left + 1, Math.floor(((x + 1) * image.width) / width));
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = top; sy < bottom; sy++) {
        for (let at = (sy * image.width + left) * 4, end = at + (right - left) * 4; at < end; at += 4) {
          const alpha = image.rgba[at + 3];
          r += image.rgba[at] * alpha;
          g += image.rgba[at + 1] * alpha;
          b += image.rgba[at + 2] * alpha;
          a += alpha;
        }
      }
      if (a) rgba.set([r / a, g / a, b / a, a / ((bottom - top) * (right - left))], (y * width + x) * 4);
    }
  }
  return { width, height, rgba };
}

/** No agent picture is shown more than this many times larger than the document. */
export const MAX_ENLARGE = 8;

/** `sharp` keeps every document pixel a square of equal size; `smooth` blends between them. */
export type PixelMode = 'sharp' | 'smooth';

/**
 * How many times larger an area may be shown: up to `most`, its longest side within `maxSize`, at
 * least 1. A sharp enlargement takes a whole number of times.
 */
export function enlargement(
  area: { width: number; height: number },
  maxSize: number,
  most = MAX_ENLARGE,
  mode: PixelMode = 'smooth'
): number {
  const times = Math.max(1, Math.min(most, MAX_ENLARGE, maxSize / Math.max(area.width, area.height)));
  return mode === 'sharp' ? Math.floor(times) : times;
}

/** Each pixel repeated `times` across and down, byte for byte. */
function repeatPixels(source: Uint8Array | Uint8ClampedArray, width: number, height: number, times: number): Uint8ClampedArray {
  const stride = width * times * 4;
  const out = new Uint8ClampedArray(stride * height * times);
  for (let y = 0; y < height; y++) {
    const top = y * times * stride;
    for (let x = 0, to = top; x < width; x++) {
      const from = (y * width + x) * 4;
      for (let n = 0; n < times; n++, to += 4) {
        for (let c = 0; c < 4; c++) out[to + c] = source[from + c];
      }
    }
    for (let n = 1; n < times; n++) out.copyWithin(top + n * stride, top, top + stride);
  }
  return out;
}

/** The four source pixels of each output pixel along one side, and their Catmull-Rom weights. */
function taps(from: number, to: number, scale: number) {
  const at = new Int32Array(to * 4);
  const weight = new Float32Array(to * 4);
  for (let p = 0; p < to; p++) {
    // Pixel edges line up, so output p covers source p / scale.
    const centre = (p + 0.5) / scale - 0.5;
    const first = Math.floor(centre);
    const t = centre - first;
    weight.set([
      ((-0.5 * t + 1) * t - 0.5) * t,
      (1.5 * t - 2.5) * t * t + 1,
      ((-1.5 * t + 2) * t + 0.5) * t,
      (0.5 * t - 0.5) * t * t,
    ], p * 4);
    for (let k = 0; k < 4; k++) at[p * 4 + k] = Math.min(from - 1, Math.max(0, first - 1 + k));
  }
  return { at, weight };
}

/**
 * An enlarged copy; the same picture when `scale` is at most 1. Sharp takes the whole part of
 * `scale` and keeps the source's own pixels; smooth takes all of it and rounds the sides.
 */
export function enlargeRgba<T extends { width: number; height: number; rgba: Uint8Array | Uint8ClampedArray }>(
  image: T,
  scale: number,
  mode: PixelMode = 'smooth'
): T {
  if (mode === 'sharp') scale = Math.floor(scale);
  if (!(scale > 1)) return image;
  const keep = (out: Uint8ClampedArray) => (image.rgba instanceof Uint8ClampedArray ? out : new Uint8Array(out.buffer));
  if (mode === 'sharp') {
    const rgba = repeatPixels(image.rgba, image.width, image.height, scale);
    return { ...image, width: image.width * scale, height: image.height * scale, rgba: keep(rgba) };
  }
  const width = Math.round(image.width * scale);
  const height = Math.round(image.height * scale);
  const across = taps(image.width, width, scale);
  const down = taps(image.height, height, scale);
  const source = image.rgba;
  const stride = width * 4;
  // Premultiplied, so the colour under a transparent pixel never tints an edge.
  const rows = new Float32Array(stride * image.height);
  for (let y = 0, to = 0; y < image.height; y++) {
    const row = y * image.width * 4;
    for (let x = 0; x < width; x++, to += 4) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = x * 4; k < x * 4 + 4; k++) {
        const from = row + across.at[k] * 4;
        const alpha = source[from + 3] * across.weight[k];
        r += source[from] * alpha;
        g += source[from + 1] * alpha;
        b += source[from + 2] * alpha;
        a += alpha;
      }
      rows[to] = r;
      rows[to + 1] = g;
      rows[to + 2] = b;
      rows[to + 3] = a;
    }
  }
  const out = new Uint8ClampedArray(stride * height);
  for (let y = 0, to = 0; y < height; y++) {
    const k = y * 4;
    const i0 = down.at[k] * stride, i1 = down.at[k + 1] * stride, i2 = down.at[k + 2] * stride, i3 = down.at[k + 3] * stride;
    const w0 = down.weight[k], w1 = down.weight[k + 1], w2 = down.weight[k + 2], w3 = down.weight[k + 3];
    for (let i = 0; i < stride; i += 4, to += 4) {
      const alpha = rows[i0 + i + 3] * w0 + rows[i1 + i + 3] * w1 + rows[i2 + i + 3] * w2 + rows[i3 + i + 3] * w3;
      if (alpha < 0.5) continue;
      for (let c = 0; c < 3; c++) {
        out[to + c] = (rows[i0 + i + c] * w0 + rows[i1 + i + c] * w1 + rows[i2 + i + c] * w2 + rows[i3 + i + c] * w3) / alpha;
      }
      out[to + 3] = alpha;
    }
  }
  return { ...image, width, height, rgba: keep(out) };
}

/** Source-over of two equally sized straight-alpha buffers. */
export function compositeOver(under: Uint8ClampedArray, over: Uint8ClampedArray, opacity = 1): Uint8ClampedArray {
  const out = new Uint8ClampedArray(under);
  for (let i = 0; i < out.length; i += 4) {
    const top = (over[i + 3] / 255) * opacity;
    if (!top) continue;
    const bottom = (under[i + 3] / 255) * (1 - top);
    const alpha = top + bottom;
    for (let c = 0; c < 3; c++) out[i + c] = (over[i + c] * top + under[i + c] * bottom) / alpha;
    out[i + 3] = alpha * 255;
  }
  return out;
}
