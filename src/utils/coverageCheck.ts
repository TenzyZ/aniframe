/**
 * Finds what was missed in cel paint: see-through and half-through pixels inside the painted
 * shape, on a picture of the drawing without its paper.
 */
import type { Rect, Rgba } from './pixelPatch';

/** Paint this opaque counts as solid; the renderer may leave full paint a level short. */
const SOLID = 254;
/** How deep the soft edge of the outline reaches into the shape before it counts as inside. */
const RIM = 2;
const MOST_BOXES = 5;

export interface Coverage {
  /** Fully clear pixels inside the painted shape. */
  seeThrough: number;
  /** Partly clear pixels inside it. */
  halfThrough: number;
  /** The largest connected spots, largest first, in the picture's pixels. */
  spots: Array<Rect & { pixels: number }>;
}

/**
 * Outside is the clear ground connected to the picture's edge, with `RIM` pixels of soft edge
 * beside it. A gap that opens onto that ground is part of it and is not counted.
 */
export function checkCoverage({ width, height, rgba }: Rgba): Coverage {
  const total = width * height;
  const alpha = (p: number) => rgba[p * 4 + 3];
  const outside = new Uint8Array(total);
  const queue = new Int32Array(total);
  let end = 0;
  const reach = (p: number) => {
    if (!outside[p] && alpha(p) === 0) {
      outside[p] = 1;
      queue[end++] = p;
    }
  };
  const around = (p: number, visit: (q: number) => void) => {
    const x = p % width;
    if (x > 0) visit(p - 1);
    if (x < width - 1) visit(p + 1);
    if (p >= width) visit(p - width);
    if (p < total - width) visit(p + width);
  };
  for (let x = 0; x < width; x++) {
    reach(x);
    reach(total - width + x);
  }
  for (let y = 0; y < height; y++) {
    reach(y * width);
    reach(y * width + width - 1);
  }
  for (let at = 0; at < end; at++) around(queue[at], reach);

  // The outline's own anti-aliasing, grown one pixel at a time from the outside.
  const soft = (p: number) => !outside[p] && alpha(p) > 0 && alpha(p) < SOLID;
  let edge: number[] = [];
  for (let p = 0; p < total; p++) {
    const x = p % width;
    if (soft(p) && (x === 0 || x === width - 1 || p < width || p >= total - width)) edge.push(p);
  }
  for (let at = 0; at < end; at++) around(queue[at], (q) => { if (soft(q)) edge.push(q); });
  for (let step = 0; step < RIM && edge.length; step++) {
    const next: number[] = [];
    for (const p of edge) outside[p] = 1;
    for (const p of edge) around(p, (q) => { if (soft(q)) next.push(q); });
    edge = next;
  }

  let seeThrough = 0;
  let halfThrough = 0;
  const spots: Coverage['spots'] = [];
  const seen = new Uint8Array(total);
  const missed = (p: number) => !outside[p] && !seen[p] && alpha(p) < SOLID;
  for (let start = 0; start < total; start++) {
    if (!missed(start)) continue;
    seen[start] = 1;
    queue[0] = start;
    let left = width, right = 0, top = height, bottom = 0, length = 1;
    for (let at = 0; at < length; at++) {
      const p = queue[at];
      const x = p % width;
      const y = (p - x) / width;
      if (alpha(p) === 0) seeThrough++;
      else halfThrough++;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      // Diagonal neighbours belong to the same spot: a slanted seam is one miss, not many.
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
          const q = p + dy * width + dx;
          if (!missed(q)) continue;
          seen[q] = 1;
          queue[length++] = q;
        }
      }
    }
    spots.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels: length });
    spots.sort((a, b) => b.pixels - a.pixels);
    spots.length = Math.min(spots.length, MOST_BOXES);
  }
  return { seeThrough, halfThrough, spots };
}
