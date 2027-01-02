/**
 * Finds closed areas bounded by line art, paints them under the lines without crossing into
 * neighbours, and renders a lightly tinted numbered map for agents.
 */

export interface SketchSource {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface RegionOptions {
  closeGap?: number;
  minArea?: number;
}

export interface RegionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionInfo {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  share: number;
  box: RegionBox;
  background?: true;
}

export interface LineRegionsResult {
  width: number;
  height: number;
  labels: Uint8Array;
  ink: Uint8Array;
  areas: RegionInfo[];
  /** Areas past the most one answer lists. */
  omitted: number;
  /** Areas under `minArea` that are more than paper grain: they stay without colour. */
  small: number;
  hasInk: boolean;
}

export interface RegionFillItem {
  area: number;
  color: [number, number, number];
}

export interface FillRegionsOptions {
  expand?: number;
  opacity?: number;
}

export interface FilledRect {
  rect: RegionBox;
  rgba: Uint8ClampedArray;
}

export interface PreviewImage {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

const INK_THRESHOLD = 40;
const MAX_AREAS = 200;
const DEFAULT_MIN_AREA_SHARE = 0.00005;
/** Holes up to this size are paper grain inside a line, not areas: colour goes under them too. */
const MAX_GRAIN = 24;
/** Reaches the middle of a 16 px line. A pencil line lets the paper through, so a gap would show. */
const DEFAULT_EXPAND = 8;

/** Distinct light pastel tints cycled across interior areas. */
const TINTS: ReadonlyArray<readonly [number, number, number]> = [
  [255, 224, 224],
  [224, 240, 255],
  [226, 250, 228],
  [255, 244, 214],
  [242, 228, 255],
  [222, 248, 248],
  [255, 232, 212],
  [250, 226, 244],
  [236, 248, 216],
  [228, 232, 255],
  [255, 238, 232],
  [218, 244, 234],
];

const BG_TINT: readonly [number, number, number] = [245, 245, 248];

/** 5x7 crisp bitmap digits (each entry is 7 rows of 5-bit masks, MSB on the left). */
const DIGITS_5X7: ReadonlyArray<readonly number[]> = [
  [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
  [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
  [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
  [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110], // 3
  [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
  [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
  [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110], // 6
  [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
  [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
  [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100], // 9
];

/** Fast 64-bit FNV-style fingerprint over document size, painted bounds, and every RGBA pixel. */
export function fingerprintSketch(source: SketchSource | null, docWidth: number, docHeight: number): string {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x01000193 | 0;
  const mix = (v: number) => {
    h1 = Math.imul(h1 ^ v, 0x01000193);
    h2 = Math.imul(h2 ^ ((v >>> 16) ^ (v << 7)), 0x85ebca6b);
  };
  mix(docWidth);
  mix(docHeight);
  if (!source) {
    mix(0);
    return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
  mix(1);
  mix(source.x);
  mix(source.y);
  mix(source.width);
  mix(source.height);
  const { rgba } = source;
  if ((rgba.byteOffset & 3) === 0 && (rgba.byteLength & 3) === 0) {
    const words = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ (w + i), 0x85ebca6b);
    }
  } else {
    for (let i = 0; i < rgba.length; i += 4) {
      const w = (rgba[i] | (rgba[i + 1] << 8) | (rgba[i + 2] << 16) | (rgba[i + 3] << 24)) >>> 0;
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ (w + i), 0x85ebca6b);
    }
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function buildInkAndWall(
  source: SketchSource | null,
  width: number,
  height: number
): { ink: Uint8Array; wall: Uint8Array; hasInk: boolean } {
  const total = width * height;
  const ink = new Uint8Array(total);
  const wall = new Uint8Array(total);
  if (!source || source.width <= 0 || source.height <= 0) return { ink, wall, hasInk: false };

  const { x: sx, y: sy, width: sw, height: sh, rgba } = source;
  const x0 = Math.max(0, sx);
  const y0 = Math.max(0, sy);
  const x1 = Math.min(width, sx + sw);
  const y1 = Math.min(height, sy + sh);
  if (x0 >= x1 || y0 >= y1) return { ink, wall, hasInk: false };

  // Detect opaque bright paper (scans on white/off-white) from the painted bounds.
  const brightHist = new Uint32Array(256);
  let opaqueBright = 0;
  const sampledArea = (x1 - x0) * (y1 - y0);
  const step = sampledArea > 200_000 ? 4 : 1;
  let sampled = 0;
  for (let y = y0; y < y1; y += step) {
    const srcRow = (y - sy) * sw;
    for (let x = x0; x < x1; x += step) {
      sampled++;
      const o = (srcRow + (x - sx)) << 2;
      const a = rgba[o + 3];
      if (a < 240) continue;
      const lum = (77 * rgba[o] + 150 * rgba[o + 1] + 29 * rgba[o + 2]) >> 8;
      if (lum >= 180) {
        opaqueBright++;
        brightHist[lum]++;
      }
    }
  }

  let hasPaper = false;
  let paperLum = 255;
  if (sampled > 0 && opaqueBright > sampled * 0.4) {
    hasPaper = true;
    const target = Math.floor(opaqueBright * 0.85);
    let acc = 0;
    for (let l = 180; l < 256; l++) {
      acc += brightHist[l];
      if (acc >= target) {
        paperLum = Math.max(190, Math.min(255, l));
        break;
      }
    }
  }

  const paperScale = hasPaper && paperLum < 255 ? 255 / paperLum : 1;
  let hasInk = false;

  for (let y = y0; y < y1; y++) {
    const dstRow = y * width;
    const srcRow = (y - sy) * sw;
    for (let x = x0; x < x1; x++) {
      const o = (srcRow + (x - sx)) << 2;
      const a = rgba[o + 3];
      if (a === 0) continue;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const lum = (77 * r + 150 * g + 29 * b) >> 8;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      let d: number;
      if (hasPaper) {
        const dLum = paperLum > lum ? paperLum - lum : 0;
        const chroma = lum > minC ? (lum - minC) >> 1 : 0;
        d = dLum > chroma ? dLum : chroma;
        if (paperScale !== 1) d = Math.min(255, (d * paperScale + 0.5) | 0);
      } else {
        const dLum = 255 - lum;
        const dChroma = ((255 - minC) * 3) >> 2;
        d = dLum > dChroma ? dLum : dChroma;
      }
      const strength = (d * a) >> 8;
      if (strength > 0) {
        const idx = dstRow + x;
        const clamped = strength > 255 ? 255 : strength;
        ink[idx] = clamped;
        if (clamped >= INK_THRESHOLD) {
          wall[idx] = 1;
          hasInk = true;
        }
      }
    }
  }

  return { ink, wall, hasInk };
}

/** Exact Euclidean disk dilation that closes gaps <= closeGap and leaves gaps > closeGap open. */
export function dilateWall(wall: Uint8Array, width: number, height: number, closeGap: number): Uint8Array {
  if (closeGap <= 0) return wall;
  const total = width * height;
  const dilated = new Uint8Array(total);
  const dx = new Uint8Array(total);
  const isOdd = (closeGap & 1) === 1;
  const k = closeGap >>> 1;

  if (!isOdd) {
    const rSq = k * k;
    const maxDy = new Int32Array(k + 1);
    for (let d = 0; d <= k; d++) maxDy[d] = Math.floor(Math.sqrt(rSq - d * d));

    for (let y = 0; y < height; y++) {
      const row = y * width;
      let d = 255;
      for (let x = 0; x < width; x++) {
        if (wall[row + x]) d = 0;
        else if (d < k) d++;
        else d = 255;
        dx[row + x] = d;
      }
      d = 255;
      for (let x = width - 1; x >= 0; x--) {
        if (wall[row + x]) d = 0;
        else if (d < k) d++;
        else d = 255;
        if (d < dx[row + x]) dx[row + x] = d;
      }
    }

    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const d = dx[row + x];
        if (d > k) continue;
        const m = maxDy[d];
        const y0 = y - m < 0 ? 0 : y - m;
        const y1 = y + m >= height ? height - 1 : y + m;
        for (let yy = y0; yy <= y1; yy++) dilated[yy * width + x] = 1;
      }
    }
    return dilated;
  }

  // Odd closeGap = 2k + 1: disk centered at (+0.5, +0.5) so reach is [-k .. k+1] on each axis.
  const rSq = (k + 0.5) * (k + 0.5) + 0.25;
  const dyMin = new Int32Array(k + 1);
  const dyMax = new Int32Array(k + 1);
  for (let ix = 0; ix <= k; ix++) {
    const xOff = ix + 0.5;
    const rem = Math.max(0, rSq - xOff * xOff);
    const root = Math.sqrt(rem);
    dyMin[ix] = Math.ceil(0.5 - root - 1e-9);
    dyMax[ix] = Math.floor(0.5 + root + 1e-9);
  }

  const maxLeft = k + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let dL = 255;
    for (let x = 0; x < width; x++) {
      if (wall[row + x]) dL = 0;
      else if (dL < maxLeft) dL++;
      else dL = 255;
      dx[row + x] = dL <= maxLeft ? (dL === 0 ? 0 : dL - 1) : 255;
    }
    let dR = 255;
    for (let x = width - 1; x >= 0; x--) {
      if (wall[row + x]) dR = 0;
      else if (dR < k) dR++;
      else dR = 255;
      if (dR > 0 && dR <= k && dR < dx[row + x]) dx[row + x] = dR;
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const ix = dx[row + x];
      if (ix > k) continue;
      const y0 = y + dyMin[ix] < 0 ? 0 : y + dyMin[ix];
      const y1 = y + dyMax[ix] >= height ? height - 1 : y + dyMax[ix];
      for (let yy = y0; yy <= y1; yy++) dilated[yy * width + x] = 1;
    }
  }
  return dilated;
}

export function labelConnected4(blocked: Uint8Array, width: number, height: number): { labels: Int32Array; count: number } {
  const total = width * height;
  const labels = new Int32Array(total);
  let parent = new Int32Array(Math.min(total + 1, 65536));
  let nextLabel = 0;

  const ensureParent = (needed: number) => {
    if (needed < parent.length) return;
    const grown = new Int32Array(Math.max(needed + 1, parent.length * 2));
    grown.set(parent);
    parent = grown;
  };

  const findRoot = (a: number): number => {
    let r = a;
    while (parent[r] !== r) {
      parent[r] = parent[parent[r]];
      r = parent[r];
    }
    return r;
  };

  for (let y = 0; y < height; y++) {
    const row = y * width;
    const hasTop = y > 0;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (blocked[idx]) continue;
      const left = x > 0 ? labels[idx - 1] : 0;
      const top = hasTop ? labels[idx - width] : 0;
      if (left === 0 && top === 0) {
        const id = ++nextLabel;
        ensureParent(id);
        parent[id] = id;
        labels[idx] = id;
      } else if (left !== 0 && top === 0) {
        labels[idx] = left;
      } else if (left === 0 && top !== 0) {
        labels[idx] = top;
      } else if (left === top) {
        labels[idx] = left;
      } else {
        const rl = findRoot(left);
        const rt = findRoot(top);
        if (rl < rt) {
          parent[rt] = rl;
          labels[idx] = rl;
        } else {
          parent[rl] = rt;
          labels[idx] = rt;
        }
      }
    }
  }

  // Number the roots 1..count, apart from `parent`: findRoot still has to walk that. A root is the
  // smallest label of its area, so it is numbered before any label that points to it.
  let count = 0;
  const numbered = new Int32Array(nextLabel + 1);
  for (let i = 1; i <= nextLabel; i++) {
    const r = findRoot(i);
    numbered[i] = r === i ? ++count : numbered[r];
  }

  for (let i = 0; i < total; i++) {
    const l = labels[i];
    if (l !== 0) labels[i] = numbered[l];
  }

  return { labels, count };
}

/**
 * Expands labels from the dilated open interiors back into un-dilated open pixels (`wall === 0`),
 * then labels any remaining narrow completely enclosed areas thinner than `closeGap`.
 */
export function expandAndFillNarrow(
  labels: Int32Array,
  wall: Uint8Array,
  width: number,
  height: number,
  initialCount: number
): number {
  const total = width * height;
  let openUnlabeled = 0;
  let frontierCount = 0;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      const l = labels[idx];
      if (l === 0) {
        if (wall[idx] === 0) openUnlabeled++;
        continue;
      }
      if (
        (x > 0 && wall[idx - 1] === 0 && labels[idx - 1] === 0) ||
        (x + 1 < width && wall[idx + 1] === 0 && labels[idx + 1] === 0) ||
        (y > 0 && wall[idx - width] === 0 && labels[idx - width] === 0) ||
        (y + 1 < height && wall[idx + width] === 0 && labels[idx + width] === 0)
      ) {
        frontierCount++;
      }
    }
  }

  if (openUnlabeled === 0) return initialCount;

  const queue = new Int32Array(frontierCount + openUnlabeled);
  let head = 0;
  let tail = 0;

  if (frontierCount > 0) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        if (labels[idx] === 0) continue;
        if (
          (x > 0 && wall[idx - 1] === 0 && labels[idx - 1] === 0) ||
          (x + 1 < width && wall[idx + 1] === 0 && labels[idx + 1] === 0) ||
          (y > 0 && wall[idx - width] === 0 && labels[idx - width] === 0) ||
          (y + 1 < height && wall[idx + width] === 0 && labels[idx + width] === 0)
        ) {
          queue[tail++] = idx;
        }
      }
    }

    while (head < tail) {
      const idx = queue[head++];
      const l = labels[idx];
      const x = idx % width;
      const y = (idx - x) / width;
      if (x > 0) {
        const n = idx - 1;
        if (wall[n] === 0 && labels[n] === 0) {
          labels[n] = l;
          queue[tail++] = n;
        }
      }
      if (x + 1 < width) {
        const n = idx + 1;
        if (wall[n] === 0 && labels[n] === 0) {
          labels[n] = l;
          queue[tail++] = n;
        }
      }
      if (y > 0) {
        const n = idx - width;
        if (wall[n] === 0 && labels[n] === 0) {
          labels[n] = l;
          queue[tail++] = n;
        }
      }
      if (y + 1 < height) {
        const n = idx + width;
        if (wall[n] === 0 && labels[n] === 0) {
          labels[n] = l;
          queue[tail++] = n;
        }
      }
    }
  }

  // Any remaining `wall === 0 && labels === 0` pixels are fully enclosed areas narrower than closeGap.
  let count = initialCount;
  if (tail - frontierCount < openUnlabeled) {
    for (let i = 0; i < total; i++) {
      if (wall[i] !== 0 || labels[i] !== 0) continue;
      const id = ++count;
      labels[i] = id;
      let qh = 0;
      let qt = 0;
      queue[qt++] = i;
      while (qh < qt) {
        const idx = queue[qh++];
        const x = idx % width;
        const y = (idx - x) / width;
        if (x > 0 && wall[idx - 1] === 0 && labels[idx - 1] === 0) {
          labels[idx - 1] = id;
          queue[qt++] = idx - 1;
        }
        if (x + 1 < width && wall[idx + 1] === 0 && labels[idx + 1] === 0) {
          labels[idx + 1] = id;
          queue[qt++] = idx + 1;
        }
        if (y > 0 && wall[idx - width] === 0 && labels[idx - width] === 0) {
          labels[idx - width] = id;
          queue[qt++] = idx - width;
        }
        if (y + 1 < height && wall[idx + width] === 0 && labels[idx + width] === 0) {
          labels[idx + width] = id;
          queue[qt++] = idx + width;
        }
      }
    }
  }

  return count;
}

/** Finds closed areas bounded by ink, ordered largest-first with the edge-touching background last. */
export function findLineRegions(
  source: SketchSource | null,
  width: number,
  height: number,
  options: RegionOptions = {}
): LineRegionsResult {
  const total = width * height;
  const closeGap = Math.max(0, Math.min(20, Math.round(options.closeGap ?? 4)));
  const rawMin = options.minArea;
  const minAreaPx =
    rawMin === undefined
      ? Math.max(1, Math.round(total * DEFAULT_MIN_AREA_SHARE))
      : rawMin > 0 && rawMin < 1
        ? Math.max(1, Math.round(total * rawMin))
        : Math.max(1, Math.round(rawMin));

  const { ink, wall, hasInk } = buildInkAndWall(source, width, height);
  const dilated = dilateWall(wall, width, height, closeGap);
  const labeled = labelConnected4(dilated, width, height);
  const totalComps = closeGap > 0
    ? expandAndFillNarrow(labeled.labels, wall, width, height, labeled.count)
    : labeled.count;

  const rawLabels = labeled.labels;
  const counts = new Uint32Array(totalComps + 1);
  const minX = new Int32Array(totalComps + 1).fill(width);
  const minY = new Int32Array(totalComps + 1).fill(height);
  const maxX = new Int32Array(totalComps + 1).fill(-1);
  const maxY = new Int32Array(totalComps + 1).fill(-1);
  const touchesEdge = new Uint8Array(totalComps + 1);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    const edgeY = y === 0 || y === height - 1;
    for (let x = 0; x < width; x++) {
      const id = rawLabels[row + x];
      if (id === 0) continue;
      counts[id]++;
      if (x < minX[id]) minX[id] = x;
      if (x > maxX[id]) maxX[id] = x;
      if (y < minY[id]) minY[id] = y;
      if (y > maxY[id]) maxY[id] = y;
      if (edgeY || x === 0 || x === width - 1) touchesEdge[id] = 1;
    }
  }

  // Largest edge-touching region >= minAreaPx is the background; everything else >= minAreaPx is colourable.
  let bgRaw = 0;
  let bgSize = 0;
  for (let id = 1; id <= totalComps; id++) {
    if (touchesEdge[id] && counts[id] >= minAreaPx && counts[id] > bgSize) {
      bgSize = counts[id];
      bgRaw = id;
    }
  }

  const interior: number[] = [];
  for (let id = 1; id <= totalComps; id++) {
    if (id !== bgRaw && counts[id] >= minAreaPx) interior.push(id);
  }
  let small = 0;
  for (let id = 1; id <= totalComps; id++) if (counts[id] > MAX_GRAIN && counts[id] < minAreaPx) small++;
  interior.sort((a, b) => counts[b] - counts[a] || minY[a] - minY[b] || minX[a] - minX[b]);

  const maxInterior = bgRaw !== 0 ? MAX_AREAS - 1 : MAX_AREAS;
  const keptInterior = interior.slice(0, maxInterior);
  const omitted = interior.length - keptInterior.length;
  const ordered = bgRaw !== 0 ? [...keptInterior, bgRaw] : keptInterior;

  const remap = new Uint8Array(totalComps + 1);
  for (let i = 0; i < ordered.length; i++) remap[ordered[i]] = i + 1;

  const finalLabels = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const raw = rawLabels[i];
    finalLabels[i] = remap[raw];
    if (raw !== 0 && remap[raw] === 0 && counts[raw] <= MAX_GRAIN) ink[i] = Math.max(ink[i], INK_THRESHOLD);
  }

  // Two-pass 3-4 Chamfer distance transform to find the point deepest inside each kept area.
  const nAreas = ordered.length;
  const bestDist = new Int32Array(nAreas + 1).fill(-1);
  const bestTie = new Float64Array(nAreas + 1).fill(Infinity);
  const bestX = new Int32Array(nAreas + 1);
  const bestY = new Int32Array(nAreas + 1);
  const centerX = new Float64Array(nAreas + 1);
  const centerY = new Float64Array(nAreas + 1);
  for (let i = 0; i < nAreas; i++) {
    const raw = ordered[i];
    centerX[i + 1] = (minX[raw] + maxX[raw]) * 0.5;
    centerY[i + 1] = (minY[raw] + maxY[raw]) * 0.5;
  }

  if (nAreas > 0) {
    const dist = new Uint16Array(total);
    const CAP = 65000;

    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const idx = row + x;
        const l = finalLabels[idx];
        if (l === 0) continue;
        let d = x > 0 && finalLabels[idx - 1] === l ? dist[idx - 1] + 3 : 3;
        const up = y > 0 && finalLabels[idx - width] === l ? dist[idx - width] + 3 : 3;
        if (up < d) d = up;
        const ul = x > 0 && y > 0 && finalLabels[idx - width - 1] === l ? dist[idx - width - 1] + 4 : 4;
        if (ul < d) d = ul;
        const ur = x + 1 < width && y > 0 && finalLabels[idx - width + 1] === l ? dist[idx - width + 1] + 4 : 4;
        if (ur < d) d = ur;
        dist[idx] = d > CAP ? CAP : d;
      }
    }

    for (let y = height - 1; y >= 0; y--) {
      const row = y * width;
      for (let x = width - 1; x >= 0; x--) {
        const idx = row + x;
        const l = finalLabels[idx];
        if (l === 0) continue;
        let d = dist[idx];
        const right = x + 1 < width && finalLabels[idx + 1] === l ? dist[idx + 1] + 3 : 3;
        if (right < d) d = right;
        const dn = y + 1 < height && finalLabels[idx + width] === l ? dist[idx + width] + 3 : 3;
        if (dn < d) d = dn;
        const dr = x + 1 < width && y + 1 < height && finalLabels[idx + width + 1] === l ? dist[idx + width + 1] + 4 : 4;
        if (dr < d) d = dr;
        const dl = x > 0 && y + 1 < height && finalLabels[idx + width - 1] === l ? dist[idx + width - 1] + 4 : 4;
        if (dl < d) d = dl;
        dist[idx] = d;

        const bd = bestDist[l];
        if (d > bd) {
          bestDist[l] = d;
          const dxC = x - centerX[l];
          const dyC = y - centerY[l];
          bestTie[l] = dxC * dxC + dyC * dyC;
          bestX[l] = x;
          bestY[l] = y;
        } else if (d === bd) {
          const dxC = x - centerX[l];
          const dyC = y - centerY[l];
          const tie = dxC * dxC + dyC * dyC;
          if (tie < bestTie[l]) {
            bestTie[l] = tie;
            bestX[l] = x;
            bestY[l] = y;
          }
        }
      }
    }
  }

  const areas: RegionInfo[] = ordered.map((raw, i) => {
    const id = i + 1;
    const bx = minX[raw];
    const by = minY[raw];
    const bw = maxX[raw] - bx + 1;
    const bh = maxY[raw] - by + 1;
    const share = Math.round((counts[raw] / total) * 100_000) / 100_000;
    const info: RegionInfo = {
      id,
      x: bestX[id],
      y: bestY[id],
      width: bw,
      height: bh,
      share,
      box: { x: bx, y: by, width: bw, height: bh },
    };
    if (raw === bgRaw) info.background = true;
    return info;
  });

  return { width, height, labels: finalLabels, ink, areas, omitted, small, hasInk };
}

export function paintDigitRun(
  rgba: Uint8ClampedArray,
  outW: number,
  outH: number,
  text: string,
  cx: number,
  cy: number,
  scale: number
) {
  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const gap = scale;
  const totalW = text.length * glyphW + (text.length - 1) * gap;
  const pad = scale + 1;
  const x0 = Math.max(pad, Math.min(outW - totalW - pad, Math.round(cx - totalW / 2)));
  const y0 = Math.max(pad, Math.min(outH - glyphH - pad, Math.round(cy - glyphH / 2)));

  const stamp = (px: number, py: number, r: number, g: number, b: number) => {
    if (px < 0 || py < 0 || px >= outW || py >= outH) return;
    const o = (py * outW + px) << 2;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = 255;
  };

  // First pass: crisp light halo around every digit pixel.
  const halo = Math.max(1, scale);
  for (let c = 0; c < text.length; c++) {
    const glyph = DIGITS_5X7[text.charCodeAt(c) - 48];
    if (!glyph) continue;
    const gx = x0 + c * (glyphW + gap);
    for (let row = 0; row < 7; row++) {
      const mask = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((mask & (1 << (4 - col))) === 0) continue;
        const bx = gx + col * scale;
        const by = y0 + row * scale;
        for (let dy = -halo; dy < scale + halo; dy++) {
          for (let dx = -halo; dx < scale + halo; dx++) {
            stamp(bx + dx, by + dy, 255, 255, 255);
          }
        }
      }
    }
  }

  // Second pass: dark glyph interior on top of the halo.
  for (let c = 0; c < text.length; c++) {
    const glyph = DIGITS_5X7[text.charCodeAt(c) - 48];
    if (!glyph) continue;
    const gx = x0 + c * (glyphW + gap);
    for (let row = 0; row < 7; row++) {
      const mask = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((mask & (1 << (4 - col))) === 0) continue;
        const bx = gx + col * scale;
        const by = y0 + row * scale;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            stamp(bx + dx, by + dy, 18, 18, 24);
          }
        }
      }
    }
  }
}

/** Renders the sketch over lightly tinted areas with readable numbers at each area's deepest point. */
export function renderRegionMap(result: LineRegionsResult, maxSide = 1024): PreviewImage {
  const { width, height, labels, ink, areas } = result;
  const longest = Math.max(width, height);
  const ratio = longest > maxSide ? maxSide / longest : 1;
  const outW = Math.max(1, Math.round(width * ratio));
  const outH = Math.max(1, Math.round(height * ratio));
  const rgba = new Uint8ClampedArray(outW * outH * 4);

  const bgId = areas.find((a) => a.background)?.id ?? 0;

  for (let oy = 0; oy < outH; oy++) {
    const sy0 = Math.floor((oy * height) / outH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((oy + 1) * height) / outH));
    const syMid = (sy0 + sy1) >> 1;
    const dstRow = oy * outW;

    for (let ox = 0; ox < outW; ox++) {
      const sx0 = Math.floor((ox * width) / outW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((ox + 1) * width) / outW));
      const sxMid = (sx0 + sx1) >> 1;

      const label = labels[syMid * width + sxMid];
      let tintR = 255;
      let tintG = 255;
      let tintB = 255;
      if (label > 0) {
        const tint = label === bgId ? BG_TINT : TINTS[(label - 1) % TINTS.length];
        tintR = tint[0];
        tintG = tint[1];
        tintB = tint[2];
      }

      // Preserve 1 px lines when downscaling by taking peak ink darkness in the source cell.
      let maxInk = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const sRow = sy * width;
        for (let sx = sx0; sx < sx1; sx++) {
          const v = ink[sRow + sx];
          if (v > maxInk) maxInk = v;
        }
      }

      const o = (dstRow + ox) << 2;
      if (maxInk > 0) {
        const inv = 255 - maxInk;
        rgba[o] = (tintR * inv + 20 * maxInk) >> 8;
        rgba[o + 1] = (tintG * inv + 20 * maxInk) >> 8;
        rgba[o + 2] = (tintB * inv + 28 * maxInk) >> 8;
      } else {
        rgba[o] = tintR;
        rgba[o + 1] = tintG;
        rgba[o + 2] = tintB;
      }
      rgba[o + 3] = 255;
    }
  }

  for (const area of areas) {
    const cx = ((area.x + 0.5) * outW) / width;
    const cy = ((area.y + 0.5) * outH) / height;
    const previewSpan = Math.min(area.width * ratio, area.height * ratio);
    const scale = previewSpan >= 28 ? 2 : 1;
    paintDigitRun(rgba, outW, outH, String(area.id), cx, cy, scale);
  }

  return { width: outW, height: outH, rgba };
}

/**
 * Paints requested areas flat on top of existing pixels, expanding under ink up to `expand`
 * pixels without crossing into any neighbour area, with a soft edge only under ink.
 */
export function fillLineRegions(
  result: LineRegionsResult,
  existing: SketchSource | null,
  fills: readonly RegionFillItem[],
  options: FillRegionsOptions = {}
): FilledRect | null {
  if (fills.length === 0) return null;
  const { width, height, labels, ink, areas } = result;
  const expand = Math.max(0, Math.min(16, Math.round(options.expand ?? DEFAULT_EXPAND)));
  const opacity = Math.max(0, Math.min(1, options.opacity ?? 1));

  // Map requested area ID -> 1-based fill index (1..fills.length).
  const fillIndex = new Uint8Array(MAX_AREAS + 2);
  let rx0 = width;
  let ry0 = height;
  let rx1 = 0;
  let ry1 = 0;

  for (let i = 0; i < fills.length; i++) {
    const areaInfo = areas[fills[i].area - 1];
    if (!areaInfo) continue;
    fillIndex[areaInfo.id] = i + 1;
    rx0 = Math.min(rx0, areaInfo.box.x);
    ry0 = Math.min(ry0, areaInfo.box.y);
    rx1 = Math.max(rx1, areaInfo.box.x + areaInfo.box.width);
    ry1 = Math.max(ry1, areaInfo.box.y + areaInfo.box.height);
  }
  if (rx0 >= rx1 || ry0 >= ry1) return null;

  rx0 = Math.max(0, rx0 - expand);
  ry0 = Math.max(0, ry0 - expand);
  rx1 = Math.min(width, rx1 + expand);
  ry1 = Math.min(height, ry1 + expand);
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  // Search window padded by `expand` so neighbouring non-ink areas stop expansion at the ink centerline.
  const wx0 = Math.max(0, rx0 - expand);
  const wy0 = Math.max(0, ry0 - expand);
  const wx1 = Math.min(width, rx1 + expand);
  const wy1 = Math.min(height, ry1 + expand);
  const sw = wx1 - wx0;
  const sh = wy1 - wy0;

  const owner = new Uint8Array(sw * sh);
  const dist = new Uint8Array(sw * sh);
  const BLOCKED = 255;

  let reqRing: number[] = [];
  let blkRing: number[] = [];

  for (let ly = 0; ly < sh; ly++) {
    const gy = wy0 + ly;
    const gRow = gy * width;
    const lRow = ly * sw;
    for (let lx = 0; lx < sw; lx++) {
      const gx = wx0 + lx;
      const g = gRow + gx;
      const l = lRow + lx;
      const areaId = labels[g];
      if (areaId > 0) {
        const fi = fillIndex[areaId];
        owner[l] = fi > 0 ? fi : BLOCKED;
      } else if (ink[g] < INK_THRESHOLD) {
        // Unlabeled non-ink (omitted or tiny area) still blocks expansion from crossing ink into it.
        owner[l] = BLOCKED;
      }
    }
  }

  if (expand > 0) {
    for (let ly = 0; ly < sh; ly++) {
      const lRow = ly * sw;
      for (let lx = 0; lx < sw; lx++) {
        const l = lRow + lx;
        const ow = owner[l];
        if (ow === 0) continue;
        if (
          (lx > 0 && owner[l - 1] === 0) ||
          (lx + 1 < sw && owner[l + 1] === 0) ||
          (ly > 0 && owner[l - sw] === 0) ||
          (ly + 1 < sh && owner[l + sw] === 0)
        ) {
          if (ow === BLOCKED) blkRing.push(l);
          else reqRing.push(l);
        }
      }
    }

    for (let step = 1; step <= expand && (reqRing.length > 0 || blkRing.length > 0); step++) {
      const nextReq: number[] = [];
      const nextBlk: number[] = [];

      const expandRing = (ring: number[], out: number[]) => {
        for (let i = 0; i < ring.length; i++) {
          const l = ring[i];
          const ow = owner[l];
          const lx = l % sw;
          const ly = (l - lx) / sw;
          if (lx > 0 && owner[l - 1] === 0) {
            owner[l - 1] = ow;
            dist[l - 1] = step;
            out.push(l - 1);
          }
          if (lx + 1 < sw && owner[l + 1] === 0) {
            owner[l + 1] = ow;
            dist[l + 1] = step;
            out.push(l + 1);
          }
          if (ly > 0 && owner[l - sw] === 0) {
            owner[l - sw] = ow;
            dist[l - sw] = step;
            out.push(l - sw);
          }
          if (ly + 1 < sh && owner[l + sw] === 0) {
            owner[l + sw] = ow;
            dist[l + sw] = step;
            out.push(l + sw);
          }
        }
      };

      // Requested areas claim equidistant 1 px ink before unrequested neighbours, while thicker ink splits at its centerline.
      expandRing(reqRing, nextReq);
      expandRing(blkRing, nextBlk);
      reqRing = nextReq;
      blkRing = nextBlk;
    }
  }

  // Copy existing target pixels in `rect`, then composite painted areas over them.
  const rgba = new Uint8ClampedArray(rw * rh * 4);
  if (existing && existing.width > 0 && existing.height > 0) {
    const cx0 = Math.max(rx0, existing.x);
    const cy0 = Math.max(ry0, existing.y);
    const cx1 = Math.min(rx1, existing.x + existing.width);
    const cy1 = Math.min(ry1, existing.y + existing.height);
    if (cx0 < cx1 && cy0 < cy1) {
      const spanBytes = (cx1 - cx0) * 4;
      for (let y = cy0; y < cy1; y++) {
        const srcOff = ((y - existing.y) * existing.width + (cx0 - existing.x)) * 4;
        const dstOff = ((y - ry0) * rw + (cx0 - rx0)) * 4;
        rgba.set(existing.rgba.subarray(srcOff, srcOff + spanBytes), dstOff);
      }
    }
  }

  for (let y = 0; y < rh; y++) {
    const ly = ry0 - wy0 + y;
    const lRow = ly * sw + (rx0 - wx0);
    const dstRow = y * rw;
    for (let x = 0; x < rw; x++) {
      const l = lRow + x;
      const fi = owner[l];
      if (fi === 0 || fi === BLOCKED) continue;
      const d = dist[l];
      const edgeFactor = d === 0 ? 1 : d < expand ? 1 : expand === 1 ? 0.7 : 0.5;
      const srcA = opacity * edgeFactor;
      if (srcA <= 0) continue;
      const [sr, sg, sb] = fills[fi - 1].color;
      const o = (dstRow + x) << 2;
      if (srcA >= 1) {
        rgba[o] = sr;
        rgba[o + 1] = sg;
        rgba[o + 2] = sb;
        rgba[o + 3] = 255;
      } else {
        const dstA = rgba[o + 3] / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) continue;
        const keep = (dstA * (1 - srcA)) / outA;
        const put = srcA / outA;
        rgba[o] = Math.round(sr * put + rgba[o] * keep);
        rgba[o + 1] = Math.round(sg * put + rgba[o + 1] * keep);
        rgba[o + 2] = Math.round(sb * put + rgba[o + 2] * keep);
        rgba[o + 3] = Math.round(outA * 255);
      }
    }
  }

  return { rect: { x: rx0, y: ry0, width: rw, height: rh }, rgba };
}
