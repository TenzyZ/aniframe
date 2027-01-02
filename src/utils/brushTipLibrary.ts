import { useSyncExternalStore } from 'react';
import { encodeRgbaToPngDataUrl } from './abrPng';
import {
  HI_TIP_SIZE,
  buildCachedPng,
  clamp01,
  createPrng,
  generateAtmosphericGrainTip,
  generateChalkTip,
  generateOilBristleTip,
  smoothstep,
  writeAlphaPixel,
} from './proceduralBrushTips';
import { safeLocalStorageSetItem } from './safeStorage';

// ============================================================================
// Built-in tip gallery
// ============================================================================

export type BuiltinTipTileId = 'round' | 'chalk' | 'splatter' | 'bristle' | 'grain' | 'dots';

export interface BuiltinTipTile {
  id: BuiltinTipTileId;
  label: string;
  /** PNG data URL of the tip (white + alpha). `''` for Round = the engine's default round tip. */
  generate: () => string;
}

/** Scattered ink droplets around a dense core (spray / splatter stamp). */
export function generateSplatterTip(): string {
  return buildCachedPng('tip-library-splatter-v1', HI_TIP_SIZE, (data, size) => {
    const rand = createPrng(0x5a1a7e);
    const drops: Array<{ x: number; y: number; r: number }> = [];
    const c = size / 2;
    for (let i = 0; i < 70; i++) {
      const ang = rand() * Math.PI * 2;
      // Bias toward the centre so the stamp reads as one splash, not uniform noise.
      const dist = Math.pow(rand(), 1.6) * size * 0.44;
      const r = (0.8 + rand() * 3.2) * (1.15 - dist / (size * 0.5)) * (size / 128);
      drops.push({ x: c + Math.cos(ang) * dist, y: c + Math.sin(ang) * dist, r: Math.max(0.9, r) });
    }
    drops.push({ x: c, y: c, r: size * 0.12 });
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let a = 0;
        for (const d of drops) {
          const dx = x + 0.5 - d.x;
          const dy = y + 0.5 - d.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          a = Math.max(a, 1 - smoothstep(d.r - 0.8, d.r + 0.8, dist));
          if (a >= 1) break;
        }
        writeAlphaPixel(data, (y * size + x) * 4, a);
      }
    }
  });
}

/** Even halftone-like dot cluster inside a round footprint. */
export function generateDotsTip(): string {
  return buildCachedPng('tip-library-dots-v1', HI_TIP_SIZE, (data, size) => {
    const c = size / 2;
    const step = size / 7;
    const dotR = step * 0.32;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const radial = Math.hypot(px - c, py - c) / (size * 0.48);
        if (radial >= 1) continue;
        // Nearest dot centre on an offset (hex-like) grid.
        const row = Math.round((py - c) / step);
        const offset = row % 2 === 0 ? 0 : step / 2;
        const col = Math.round((px - c - offset) / step);
        const dx = px - (c + offset + col * step);
        const dy = py - (c + row * step);
        const r = dotR * (1 - radial * 0.45);
        const a = 1 - smoothstep(r - 0.9, r + 0.9, Math.hypot(dx, dy));
        writeAlphaPixel(data, (y * size + x) * 4, a * (1 - smoothstep(0.85, 1, radial)));
      }
    }
  });
}

export const BUILTIN_TIP_TILES: readonly BuiltinTipTile[] = [
  { id: 'round', label: 'Round', generate: () => '' },
  { id: 'chalk', label: 'Chalk', generate: generateChalkTip },
  { id: 'splatter', label: 'Splatter', generate: generateSplatterTip },
  { id: 'bristle', label: 'Bristle', generate: generateOilBristleTip },
  { id: 'grain', label: 'Grain', generate: generateAtmosphericGrainTip },
  { id: 'dots', label: 'Dots', generate: generateDotsTip },
];

// ============================================================================
// Ink-mask conversion (pure, DOM-free so it is unit-testable)
// ============================================================================

/** Alpha below this (0..1) counts as empty when auto-cropping a sampled tip. */
const MASK_EMPTY_THRESHOLD = 4 / 255;

export interface InkMask {
  width: number;
  height: number;
  /** Coverage 0..1 per pixel */
  values: Float32Array;
}

/**
 * Turns RGBA pixels into an ink mask (how much "ink" each pixel holds).
 * - Pixels with transparency (a layer, a PNG cut-out) use their alpha.
 * - A fully opaque picture (a scan, a photo, the flattened canvas on white paper) uses darkness:
 *   black ink = full, white paper = empty.
 */
export function rgbaToInkMask(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  options: { invert?: boolean } = {}
): InkMask {
  const n = width * height;
  let fullyOpaque = true;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < 250) {
      fullyOpaque = false;
      break;
    }
  }
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const alpha = rgba[o + 3] / 255;
    let v: number;
    if (fullyOpaque) {
      const lum = (0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2]) / 255;
      v = 1 - lum;
    } else {
      v = alpha;
    }
    const out = options.invert ? 1 - v : v;
    // Snap float noise (e.g. pure white → 1e-16) so empty paper is exactly empty.
    values[i] = out < 1e-6 ? 0 : out > 1 - 1e-6 ? 1 : out;
  }
  return { width, height, values };
}

/** Tight bounds of the non-empty part of a mask, or `null` when the mask is empty. */
export function findInkMaskBounds(
  mask: InkMask
): { x: number; y: number; width: number; height: number } | null {
  let minX = mask.width;
  let minY = mask.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < mask.height; y++) {
    for (let x = 0; x < mask.width; x++) {
      if (mask.values[y * mask.width + x] > MASK_EMPTY_THRESHOLD) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/**
 * Crops the mask to its content, centres it in a square with a small margin and resamples it to
 * `size`×`size` (box filter when shrinking, bilinear when enlarging). Output is tip-format RGBA:
 * white pixels whose alpha is the ink coverage. Returns `null` for an empty mask.
 */
export function fitInkMaskToTip(mask: InkMask, size: number = HI_TIP_SIZE): Uint8ClampedArray | null {
  const bounds = findInkMaskBounds(mask);
  if (!bounds) return null;
  const side = Math.max(bounds.width, bounds.height);
  const margin = Math.max(1, Math.round(side * 0.04));
  const box = side + margin * 2;
  const originX = bounds.x + bounds.width / 2 - box / 2;
  const originY = bounds.y + bounds.height / 2 - box / 2;
  const scale = box / size; // source pixels per output pixel
  const out = new Uint8ClampedArray(size * size * 4);

  const sample = (sx: number, sy: number): number => {
    const ix = Math.floor(sx);
    const iy = Math.floor(sy);
    if (ix < 0 || iy < 0 || ix >= mask.width || iy >= mask.height) return 0;
    return mask.values[iy * mask.width + ix];
  };
  const bilinear = (sx: number, sy: number): number => {
    const x0 = Math.floor(sx - 0.5);
    const y0 = Math.floor(sy - 0.5);
    const tx = sx - 0.5 - x0;
    const ty = sy - 0.5 - y0;
    const top = sample(x0, y0) * (1 - tx) + sample(x0 + 1, y0) * tx;
    const bot = sample(x0, y0 + 1) * (1 - tx) + sample(x0 + 1, y0 + 1) * tx;
    return top * (1 - ty) + bot * ty;
  };

  const taps = scale > 1 ? Math.min(8, Math.ceil(scale)) : 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      if (taps === 1) {
        v = bilinear(originX + (x + 0.5) * scale, originY + (y + 0.5) * scale);
      } else {
        for (let ty = 0; ty < taps; ty++) {
          for (let tx = 0; tx < taps; tx++) {
            v += sample(
              originX + (x + (tx + 0.5) / taps) * scale,
              originY + (y + (ty + 0.5) / taps) * scale
            );
          }
        }
        v /= taps * taps;
      }
      const o = (y * size + x) * 4;
      const a = Math.round(clamp01(v) * 255);
      if (a > 0) {
        out[o] = 255;
        out[o + 1] = 255;
        out[o + 2] = 255;
        out[o + 3] = a;
      }
    }
  }
  return out;
}

/**
 * Crops a coloured RGBA image to its non-empty content, centres it in a square with a small
 * margin, and resamples it in premultiplied RGBA to `size`×`size` while keeping original RGB
 * colours. For fully opaque captures on a uniform paper background (e.g. flattened white canvas),
 * exterior paper pixels are stripped via border flood-fill without punching out interior highlights.
 * Returns `null` when nothing remains after removing uniform paper / empty alpha.
 */
export function fitColorRgbaToTip(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  size: number = HI_TIP_SIZE
): Uint8ClampedArray | null {
  if (width <= 0 || height <= 0 || size <= 0) return null;
  const n = width * height;
  if (rgba.length < n * 4) return null;

  let fullyOpaque = true;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < 250) {
      fullyOpaque = false;
      break;
    }
  }

  const work = new Uint8ClampedArray(n * 4);
  if (!fullyOpaque) {
    for (let i = 0; i < n * 4; i++) {
      work[i] = rgba[i];
    }
  } else {
    const borderR: number[] = [];
    const borderG: number[] = [];
    const borderB: number[] = [];
    const pushBorder = (x: number, y: number) => {
      const o = (y * width + x) * 4;
      borderR.push(rgba[o]);
      borderG.push(rgba[o + 1]);
      borderB.push(rgba[o + 2]);
    };
    for (let x = 0; x < width; x++) {
      pushBorder(x, 0);
      if (height > 1) pushBorder(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
      pushBorder(0, y);
      if (width > 1) pushBorder(width - 1, y);
    }
    borderR.sort((a, b) => a - b);
    borderG.sort((a, b) => a - b);
    borderB.sort((a, b) => a - b);
    const mid = borderR.length >> 1;
    const bgR = borderR[mid] ?? 255;
    const bgG = borderG[mid] ?? 255;
    const bgB = borderB[mid] ?? 255;

    const colorDist = (idx: number): number => {
      const o = idx * 4;
      return Math.max(
        Math.abs(rgba[o] - bgR),
        Math.abs(rgba[o + 1] - bgG),
        Math.abs(rgba[o + 2] - bgB)
      );
    };

    let matchingBorder = 0;
    for (let i = 0; i < borderR.length; i++) {
      const d = Math.max(
        Math.abs(borderR[i] - bgR),
        Math.abs(borderG[i] - bgG),
        Math.abs(borderB[i] - bgB)
      );
      if (d <= 18) matchingBorder++;
    }
    const hasUniformPaper = borderR.length > 0 && matchingBorder / borderR.length >= 0.6;

    if (!hasUniformPaper) {
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        work[o] = rgba[o];
        work[o + 1] = rgba[o + 1];
        work[o + 2] = rgba[o + 2];
        work[o + 3] = 255;
      }
    } else {
      const exterior = new Uint8Array(n);
      const queue = new Int32Array(n);
      let head = 0;
      let tail = 0;
      const seed = (x: number, y: number) => {
        const idx = y * width + x;
        if (exterior[idx] === 0 && colorDist(idx) <= 12) {
          exterior[idx] = 1;
          queue[tail++] = idx;
        }
      };
      for (let x = 0; x < width; x++) {
        seed(x, 0);
        if (height > 1) seed(x, height - 1);
      }
      for (let y = 1; y < height - 1; y++) {
        seed(0, y);
        if (width > 1) seed(width - 1, y);
      }
      while (head < tail) {
        const idx = queue[head++];
        const x = idx % width;
        const y = (idx - x) / width;
        if (x > 0) seed(x - 1, y);
        if (x + 1 < width) seed(x + 1, y);
        if (y > 0) seed(x, y - 1);
        if (y + 1 < height) seed(x, y + 1);
      }

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = y * width + x;
          if (exterior[idx]) continue;
          const o = idx * 4;
          const adjExterior =
            (x > 0 && exterior[idx - 1] === 1) ||
            (x + 1 < width && exterior[idx + 1] === 1) ||
            (y > 0 && exterior[idx - width] === 1) ||
            (y + 1 < height && exterior[idx + width] === 1);
          const dist = colorDist(idx);
          if (adjExterior && dist < 48) {
            const a = clamp01((dist - 6) / 42);
            if (a > 0.01) {
              const inv = 1 / a;
              work[o] = Math.max(0, Math.min(255, Math.round((rgba[o] - bgR * (1 - a)) * inv)));
              work[o + 1] = Math.max(0, Math.min(255, Math.round((rgba[o + 1] - bgG * (1 - a)) * inv)));
              work[o + 2] = Math.max(0, Math.min(255, Math.round((rgba[o + 2] - bgB * (1 - a)) * inv)));
              work[o + 3] = Math.round(a * 255);
            }
          } else {
            work[o] = rgba[o];
            work[o + 1] = rgba[o + 1];
            work[o + 2] = rgba[o + 2];
            work[o + 3] = 255;
          }
        }
      }
    }
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (work[(y * width + x) * 4 + 3] > 4) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const side = Math.max(bw, bh);
  const margin = Math.max(1, Math.round(side * 0.04));
  const box = side + margin * 2;
  const originX = minX + bw / 2 - box / 2;
  const originY = minY + bh / 2 - box / 2;
  const scale = box / size;
  const out = new Uint8ClampedArray(size * size * 4);

  const samplePremul = (sx: number, sy: number, dst: [number, number, number, number]): void => {
    const ix = Math.floor(sx);
    const iy = Math.floor(sy);
    if (ix < 0 || iy < 0 || ix >= width || iy >= height) {
      dst[0] = 0;
      dst[1] = 0;
      dst[2] = 0;
      dst[3] = 0;
      return;
    }
    const o = (iy * width + ix) * 4;
    const a = work[o + 3] / 255;
    dst[0] = (work[o] / 255) * a;
    dst[1] = (work[o + 1] / 255) * a;
    dst[2] = (work[o + 2] / 255) * a;
    dst[3] = a;
  };

  const p00: [number, number, number, number] = [0, 0, 0, 0];
  const p10: [number, number, number, number] = [0, 0, 0, 0];
  const p01: [number, number, number, number] = [0, 0, 0, 0];
  const p11: [number, number, number, number] = [0, 0, 0, 0];
  const tap: [number, number, number, number] = [0, 0, 0, 0];

  const taps = scale > 1 ? Math.min(8, Math.ceil(scale)) : 1;
  const invTapsSq = 1 / (taps * taps);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      if (taps === 1) {
        const sx = originX + (x + 0.5) * scale;
        const sy = originY + (y + 0.5) * scale;
        const x0 = Math.floor(sx - 0.5);
        const y0 = Math.floor(sy - 0.5);
        const tx = sx - 0.5 - x0;
        const ty = sy - 0.5 - y0;
        samplePremul(x0, y0, p00);
        samplePremul(x0 + 1, y0, p10);
        samplePremul(x0, y0 + 1, p01);
        samplePremul(x0 + 1, y0 + 1, p11);
        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;
        pr = p00[0] * w00 + p10[0] * w10 + p01[0] * w01 + p11[0] * w11;
        pg = p00[1] * w00 + p10[1] * w10 + p01[1] * w01 + p11[1] * w11;
        pb = p00[2] * w00 + p10[2] * w10 + p01[2] * w01 + p11[2] * w11;
        pa = p00[3] * w00 + p10[3] * w10 + p01[3] * w01 + p11[3] * w11;
      } else {
        for (let ty = 0; ty < taps; ty++) {
          for (let tx = 0; tx < taps; tx++) {
            samplePremul(
              originX + (x + (tx + 0.5) / taps) * scale,
              originY + (y + (ty + 0.5) / taps) * scale,
              tap
            );
            pr += tap[0];
            pg += tap[1];
            pb += tap[2];
            pa += tap[3];
          }
        }
        pr *= invTapsSq;
        pg *= invTapsSq;
        pb *= invTapsSq;
        pa *= invTapsSq;
      }

      const o = (y * size + x) * 4;
      const a = Math.round(clamp01(pa) * 255);
      if (a > 0 && pa > 1e-6) {
        const inv = 255 / pa;
        out[o] = Math.max(0, Math.min(255, Math.round(pr * inv)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(pg * inv)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(pb * inv)));
        out[o + 3] = a;
      }
    }
  }
  return out;
}

// ============================================================================
// DOM helpers (PNG encode / decode)
// ============================================================================

function tipRgbaToDataUrl(rgba: Uint8ClampedArray, size: number): string {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      img.data.set(rgba);
      ctx.putImageData(img, 0, 0);
      return canvas.toDataURL('image/png');
    }
  }
  return encodeRgbaToPngDataUrl(rgba, size, size);
}

/** Builds a tip PNG (data URL) from raw RGBA pixels, or `null` when there is no ink in them. */
export function createTipFromRgba(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  options: { invert?: boolean; preserveColor?: boolean } = {}
): string | null {
  const fitted = options.preserveColor
    ? fitColorRgbaToTip(rgba, width, height)
    : fitInkMaskToTip(rgbaToInkMask(rgba, width, height, options));
  if (!fitted) return null;
  return tipRgbaToDataUrl(fitted, HI_TIP_SIZE) || null;
}

/** Max edge used when reading an imported picture (keeps big photos fast to convert). */
const IMPORT_MAX_EDGE = 1024;

export function readImageRgba(
  image: HTMLImageElement
): { rgba: Uint8ClampedArray; width: number; height: number } | null {
  if (typeof document === 'undefined') return null;
  const srcW = image.naturalWidth || image.width;
  const srcH = image.naturalHeight || image.height;
  if (!srcW || !srcH) return null;
  const k = Math.min(1, IMPORT_MAX_EDGE / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * k));
  const h = Math.max(1, Math.round(srcH * k));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, w, h);
  return { rgba: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
}

export function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unsupported image'));
    img.src = dataUrl;
  });
}

/** Converts any picture (PNG with alpha, JPEG scan, photo) into a tip PNG (ink mask or colour stamp). */
export async function createTipFromImageDataUrl(
  dataUrl: string,
  options: { invert?: boolean; preserveColor?: boolean } = {}
): Promise<string | null> {
  const img = await loadImageFromDataUrl(dataUrl);
  const px = readImageRgba(img);
  if (!px) return null;
  return createTipFromRgba(px.rgba, px.width, px.height, options);
}

/** Inverts a tip (ink ↔ empty) — handy for scans where the paper ended up as the ink. */
export async function invertTipDataUrl(dataUrl: string): Promise<string | null> {
  const img = await loadImageFromDataUrl(dataUrl);
  const px = readImageRgba(img);
  if (!px) return null;
  // Invert via `rgbaToInkMask` directly so both transparent ink masks (including soft tips) and
  // legacy opaque grayscale tips invert cleanly, and preserve the exact pixel canvas without
  // re-adding margins so double-inverting restores the original tip instead of adding nested frames.
  const mask = rgbaToInkMask(px.rgba, px.width, px.height, { invert: true });
  let hasInk = false;
  for (let i = 0; i < mask.values.length; i++) {
    if (mask.values[i] > MASK_EMPTY_THRESHOLD) {
      hasInk = true;
      break;
    }
  }
  if (!hasInk) return null;

  if (px.width === px.height && px.width <= HI_TIP_SIZE) {
    const out = new Uint8ClampedArray(px.width * px.height * 4);
    for (let i = 0; i < mask.values.length; i++) {
      const a = Math.round(clamp01(mask.values[i]) * 255);
      if (a > 0) {
        const o = i * 4;
        out[o] = 255;
        out[o + 1] = 255;
        out[o + 2] = 255;
        out[o + 3] = a;
      }
    }
    return tipRgbaToDataUrl(out, px.width) || null;
  }

  const fitted = fitInkMaskToTip(mask);
  return fitted ? tipRgbaToDataUrl(fitted, HI_TIP_SIZE) || null : null;
}

// ============================================================================
// User tip library (persisted)
// ============================================================================

export interface UserBrushTip {
  id: string;
  name: string;
  dataUrl: string;
  source: 'import' | 'canvas';
  createdAt: number;
  isColor?: boolean;
}

const USER_TIPS_STORAGE_KEY = 'aniframe:userBrushTips';
export const MAX_USER_TIPS = 32;

let userTipsCache: UserBrushTip[] | null = null;
const userTipListeners = new Set<() => void>();

function sanitizeUserTips(raw: unknown): UserBrushTip[] {
  if (!Array.isArray(raw)) return [];
  const out: UserBrushTip[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.dataUrl !== 'string' || !rec.dataUrl.startsWith('data:image/')) continue;
    out.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `tip-${out.length}-${Date.now()}`,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.slice(0, 48) : 'Sampled',
      dataUrl: rec.dataUrl,
      source: rec.source === 'canvas' ? 'canvas' : 'import',
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
      ...(rec.isColor === true ? { isColor: true } : {}),
    });
  }
  return out.slice(0, MAX_USER_TIPS);
}

export function getUserTips(): UserBrushTip[] {
  if (userTipsCache) return userTipsCache;
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem(USER_TIPS_STORAGE_KEY) : null;
    userTipsCache = raw ? sanitizeUserTips(JSON.parse(raw)) : [];
  } catch {
    userTipsCache = [];
  }
  return userTipsCache;
}

function commitUserTips(next: UserBrushTip[]): boolean {
  let candidate = next;
  while (candidate.length > 0) {
    const ok = safeLocalStorageSetItem(
      USER_TIPS_STORAGE_KEY,
      JSON.stringify(candidate),
      'user brush tips'
    );
    if (ok) {
      userTipsCache = candidate;
      for (const fn of userTipListeners) fn();
      return true;
    }
    if (candidate.length === 1) return false;
    // Storage quota full: trim oldest tip(s) so newer tips still persist cleanly
    candidate = candidate.slice(0, candidate.length - 1);
  }
  const ok = safeLocalStorageSetItem(USER_TIPS_STORAGE_KEY, '[]', 'user brush tips');
  if (!ok) return false;
  userTipsCache = [];
  for (const fn of userTipListeners) fn();
  return true;
}

/**
 * Adds a tip to the library (newest first). Returns the stored tip, or `null` if storage is full.
 * When the library is at capacity the oldest tip is dropped.
 */
export function addUserTip(input: {
  name: string;
  dataUrl: string;
  source: UserBrushTip['source'];
  isColor?: boolean;
}): UserBrushTip | null {
  const existing = getUserTips();
  const wantColor = Boolean(input.isColor);
  const duplicate = existing.find(
    (tip) => tip.dataUrl === input.dataUrl && Boolean(tip.isColor) === wantColor
  );
  if (duplicate) return duplicate;
  const tip: UserBrushTip = {
    id: `tip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: input.name.trim().slice(0, 48) || 'Sampled',
    dataUrl: input.dataUrl,
    source: input.source,
    createdAt: Date.now(),
    ...(wantColor ? { isColor: true } : {}),
  };
  return commitUserTips([tip, ...existing].slice(0, MAX_USER_TIPS)) ? tip : null;
}

export function removeUserTip(id: string): void {
  const existing = getUserTips();
  const next = existing.filter((tip) => tip.id !== id);
  if (next.length !== existing.length) commitUserTips(next);
}

export function subscribeUserTips(listener: () => void): () => void {
  userTipListeners.add(listener);
  return () => {
    userTipListeners.delete(listener);
  };
}

export function useUserTips(): UserBrushTip[] {
  return useSyncExternalStore(subscribeUserTips, getUserTips, getUserTips);
}

/** Test hook: forget the in-memory cache so the next read hits storage again. */
export function resetUserTipsCacheForTests(): void {
  userTipsCache = null;
}

/** Default name for a new sampled tip ("Sampled 3", "Canvas 2", …). */
export function nextUserTipName(source: UserBrushTip['source'], fileName?: string): string {
  if (source === 'import' && fileName) {
    const base = fileName.replace(/\.[a-z0-9]+$/i, '').trim();
    if (base) return base.slice(0, 48);
  }
  const prefix = source === 'canvas' ? 'Canvas' : 'Sampled';
  const count = getUserTips().filter((tip) => tip.name.startsWith(prefix)).length;
  return `${prefix} ${count + 1}`;
}
