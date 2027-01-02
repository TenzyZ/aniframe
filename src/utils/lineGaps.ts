/**
 * Openings in line art that a fill would leak through. The open areas are labelled again with the
 * lines bridged: where two bridged areas touch with no ink between them, the lines have an opening.
 * Only reads pixels.
 */
import {
  buildInkAndWall,
  dilateWall,
  expandAndFillNarrow,
  labelConnected4,
  paintDigitRun,
  type PreviewImage,
  type SketchSource,
} from './lineRegions';

export interface Point {
  x: number;
  y: number;
}

export interface GapSide {
  /** A, B, C by size, or "outside". */
  name: string;
  pixels: number;
}

/** `leak` is probably unintended; `open` looks meant to be open. */
export type GapKind = 'leak' | 'open';
export type GapReason = 'narrow' | 'stops short' | 'nearly touching' | 'wide' | 'line ends' | 'tiny area';

export interface LineGap {
  middle: Point;
  /** Where the two sides of the opening are. */
  ends: [Point, Point];
  /** Free pixels between the ends. */
  width: number;
  /** From one end to the other, in degrees clockwise from the x axis, 0 to 179. */
  direction: number;
  areas: [GapSide, GapSide];
  kind: GapKind;
  reason: GapReason;
}

export interface LineGapsResult {
  width: number;
  height: number;
  /** Leaks first, the ones between the largest areas first. */
  gaps: LineGap[];
  /** Openings past the most one answer lists. */
  omitted: number;
  /** Areas of some size with the lines as they are, and with openings bridged. */
  strictAreas: number;
  bridgedAreas: number;
  lineWidth: number;
  hasInk: boolean;
  ink: Uint8Array;
}

export interface GapOptions {
  maxGap?: number;
}

const MAX_GAPS = 60;
/** Holes up to this size are paper grain inside a line, as in `lineRegions.ts`. */
const MAX_GRAIN = 24;

interface Area {
  pixels: number;
  cx: number;
  cy: number;
  edge: boolean;
}

interface Level {
  labels: Int32Array;
  areas: Area[];
}

function labelBridged(wall: Uint8Array, width: number, height: number, bridge: number): Level {
  const { labels, count } = labelConnected4(dilateWall(wall, width, height, bridge), width, height);
  const total = bridge > 0 ? expandAndFillNarrow(labels, wall, width, height, count) : count;
  const areas: Area[] = Array.from({ length: total + 1 }, () => ({ pixels: 0, cx: 0, cy: 0, edge: false }));
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const area = areas[labels[i]];
      area.pixels++;
      area.cx += x;
      area.cy += y;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) area.edge = true;
    }
  }
  for (const area of areas) {
    area.cx /= area.pixels || 1;
    area.cy /= area.pixels || 1;
  }
  return { labels, areas };
}

/** The pixels along which two bridged areas touch, one list for each place they do. */
function cutsOf({ labels }: Level, wall: Uint8Array, width: number, height: number) {
  const pairs = new Map<number, [number, number]>();
  const mark = (i: number, a: number, b: number) => pairs.set(i, a < b ? [a, b] : [b, a]);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (wall[i]) continue;
      for (const j of [x + 1 < width ? i + 1 : -1, y + 1 < height ? i + width : -1]) {
        if (j < 0 || wall[j] || labels[j] === labels[i]) continue;
        mark(i, labels[i], labels[j]);
        mark(j, labels[i], labels[j]);
      }
    }
  }
  const cuts: { pixels: number[]; sides: [number, number] }[] = [];
  const seen = new Set<number>();
  for (const [start, sides] of pairs) {
    if (seen.has(start)) continue;
    seen.add(start);
    const pixels = [start];
    for (let head = 0; head < pixels.length; head++) {
      const x = pixels[head] % width;
      const y = (pixels[head] - x) / width;
      // Two apart, so that a slanted cut stays in one piece.
      for (let yy = Math.max(0, y - 2); yy <= Math.min(height - 1, y + 2); yy++) {
        for (let xx = Math.max(0, x - 2); xx <= Math.min(width - 1, x + 2); xx++) {
          const n = yy * width + xx;
          const other = pairs.get(n);
          if (other && !seen.has(n) && other[0] === sides[0] && other[1] === sides[1]) {
            seen.add(n);
            pixels.push(n);
          }
        }
      }
    }
    cuts.push({ pixels, sides });
  }
  return cuts;
}

/** The two ink pieces the cut runs between, as the points where they are closest, and the space between. */
function measure(cut: number[], wall: Uint8Array, width: number, height: number, margin: number) {
  const points = cut.map((i) => ({ x: i % width, y: Math.floor(i / width) }));
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (const { x, y } of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  left = Math.max(0, left - margin);
  top = Math.max(0, top - margin);
  right = Math.min(width - 1, right + margin);
  bottom = Math.min(height - 1, bottom + margin);
  const w = right - left + 1;
  const h = bottom - top + 1;

  // Ink pieces inside the window.
  const piece = new Int32Array(w * h);
  const edges: Point[][] = [];
  const inked = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && wall[y * width + x] === 1;
  for (let start = 0; start < w * h; start++) {
    if (piece[start] || !inked(left + (start % w), top + Math.floor(start / w))) continue;
    const id = edges.push([]);
    piece[start] = id;
    const stack = [start];
    while (stack.length) {
      const at = stack.pop()!;
      const x = left + (at % w);
      const y = top + Math.floor(at / w);
      if (!inked(x - 1, y) || !inked(x + 1, y) || !inked(x, y - 1) || !inked(x, y + 1)) edges[id - 1].push({ x, y });
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < left || yy < top || xx > right || yy > bottom || !inked(xx, yy)) continue;
          const n = (yy - top) * w + (xx - left);
          if (!piece[n]) {
            piece[n] = id;
            stack.push(n);
          }
        }
      }
    }
  }

  const touching = new Set<number>();
  for (const { x, y } of points) {
    for (let yy = Math.max(top, y - 2); yy <= Math.min(bottom, y + 2); yy++) {
      for (let xx = Math.max(left, x - 2); xx <= Math.min(right, x + 2); xx++) {
        const id = piece[(yy - top) * w + (xx - left)];
        if (id) touching.add(id);
      }
    }
  }

  const thin = (list: Point[]) => (list.length > 1500 ? list.filter((_, i) => i % Math.ceil(list.length / 1500) === 0) : list);
  const sides = [...touching].map((id) => thin(edges[id - 1]));
  let best: { a: Point[]; b: Point[]; d: number } | null = null;
  for (let i = 0; i < sides.length; i++) {
    for (let j = i + 1; j < sides.length; j++) {
      let d = Infinity;
      for (const p of sides[i]) for (const q of sides[j]) d = Math.min(d, (p.x - q.x) ** 2 + (p.y - q.y) ** 2);
      if (!best || d < best.d) best = { a: sides[i], b: sides[j], d };
    }
  }

  const mean = (list: Point[]) => ({
    x: list.reduce((n, p) => n + p.x, 0) / list.length,
    y: list.reduce((n, p) => n + p.y, 0) / list.length,
  });
  if (best) {
    const near = (from: Point[], to: Point[]) => {
      const limit = (Math.sqrt(best!.d) + 0.5) ** 2;
      return from.filter((p) => to.some((q) => (p.x - q.x) ** 2 + (p.y - q.y) ** 2 <= limit));
    };
    return { ends: [mean(near(best.a, best.b)), mean(near(best.b, best.a))] as [Point, Point], space: Math.sqrt(best.d) - 1 };
  }

  // Both sides are one piece of ink here, as in a small loop: measure from the ends of the cut.
  const wallPixels = edges.flat();
  if (!wallPixels.length) return null;
  const far = (from: Point) =>
    points.reduce((a, b) => (Math.hypot(b.x - from.x, b.y - from.y) > Math.hypot(a.x - from.x, a.y - from.y) ? b : a));
  const first = far(points[0]);
  const ends = [first, far(first)].map((p) =>
    wallPixels.reduce((a, b) => (Math.hypot(b.x - p.x, b.y - p.y) < Math.hypot(a.x - p.x, a.y - p.y) ? b : a))
  ) as [Point, Point];
  return { ends, space: Math.hypot(ends[0].x - ends[1].x, ends[0].y - ends[1].y) - 1 };
}

/** The usual thickness of the lines: the shorter of the runs through an ink pixel, sampled. */
function lineWidthOf(wall: Uint8Array, width: number, height: number): number {
  let inked = 0;
  for (let i = 0; i < wall.length; i++) inked += wall[i];
  const every = Math.max(1, Math.floor(inked / 4000));
  const runs: number[] = [];
  const run = (x: number, y: number, dx: number, dy: number) => {
    let n = 0;
    for (let k = 1; k <= 64; k++, n++) {
      const xx = x + dx * k;
      const yy = y + dy * k;
      if (xx < 0 || yy < 0 || xx >= width || yy >= height || !wall[yy * width + xx]) break;
    }
    return n;
  };
  for (let i = 0, seen = 0; i < wall.length; i++) {
    if (!wall[i] || seen++ % every) continue;
    const x = i % width;
    const y = (i - x) / width;
    runs.push(Math.min(1 + run(x, y, 1, 0) + run(x, y, -1, 0), 1 + run(x, y, 0, 1) + run(x, y, 0, -1)));
  }
  runs.sort((a, b) => a - b);
  return runs[Math.floor(runs.length / 2)] ?? 1;
}

/**
 * The way a line points where it ends: from the middle of the ink near the end to the end. Long for
 * a line that stops there, short for a point on the side of a line that goes on.
 */
function pointing(end: Point, wall: Uint8Array, width: number, height: number, radius: number): Point {
  const cx = Math.round(end.x);
  const cy = Math.round(end.y);
  let seed = -1;
  let nearest = Infinity;
  for (let y = Math.max(0, cy - radius); y <= Math.min(height - 1, cy + radius); y++) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(width - 1, cx + radius); x++) {
      const d = (x - end.x) ** 2 + (y - end.y) ** 2;
      if (wall[y * width + x] && d < nearest) {
        nearest = d;
        seed = y * width + x;
      }
    }
  }
  if (seed < 0) return { x: 0, y: 0 };
  const seen = new Set([seed]);
  const queue = [seed];
  let sx = 0;
  let sy = 0;
  for (let head = 0; head < queue.length; head++) {
    const x = queue[head] % width;
    const y = (queue[head] - x) / width;
    sx += x;
    sy += y;
    for (let yy = Math.max(0, y - 1); yy <= Math.min(height - 1, y + 1); yy++) {
      for (let xx = Math.max(0, x - 1); xx <= Math.min(width - 1, x + 1); xx++) {
        const n = yy * width + xx;
        if (wall[n] && !seen.has(n) && (xx - end.x) ** 2 + (yy - end.y) ** 2 <= radius ** 2) {
          seen.add(n);
          queue.push(n);
        }
      }
    }
  }
  return { x: (end.x - sx / queue.length) / radius, y: (end.y - sy / queue.length) / radius };
}

/** How far from the middle of its ink a line's end is, in radii, to count as ending there. */
const TIP = 0.32;

function judge(
  ends: [Point, Point],
  space: number,
  smallest: number,
  tiny: number,
  lineWidth: number,
  tangent: (end: Point) => Point
): { kind: GapKind; reason: GapReason } {
  if (smallest < tiny) return { kind: 'open', reason: 'tiny area' };
  if (space > Math.max(6, lineWidth * 3)) return { kind: 'open', reason: 'wide' };
  const ways = ends.map(tangent);
  const tips = ways.map((v) => Math.hypot(v.x, v.y) > TIP);
  // Does a line that ends at one side head for the other side?
  const facing = ways.map((v, i) => {
    const dx = ends[1 - i].x - ends[i].x;
    const dy = ends[1 - i].y - ends[i].y;
    return tips[i] && (v.x * dx + v.y * dy) / (Math.hypot(v.x, v.y) * Math.hypot(dx, dy) || 1) > 0.6;
  });
  if (facing[0] || facing[1]) return { kind: 'leak', reason: facing[0] && facing[1] ? 'narrow' : 'stops short' };
  if (tips[0] && tips[1]) return { kind: 'open', reason: 'line ends' };
  return { kind: 'leak', reason: 'nearly touching' };
}

export function findLineGaps(
  source: SketchSource | null,
  width: number,
  height: number,
  options: GapOptions = {}
): LineGapsResult {
  const maxGap = Math.max(1, Math.min(20, Math.round(options.maxGap ?? 8)));
  const { ink, wall, hasInk } = buildInkAndWall(source, width, height);
  const empty = { width, height, gaps: [], omitted: 0, strictAreas: 0, bridgedAreas: 0, lineWidth: 0, hasInk, ink };
  if (!hasInk) return empty;

  const tiny = Math.max(32, Math.round(width * height * 0.00005));
  const lineWidth = lineWidthOf(wall, width, height);
  const radius = Math.max(8, Math.round(lineWidth * 2.5));
  const sizeable = (level: Level) => level.areas.filter((a, i) => i > 0 && a.pixels >= tiny).length;
  const strictAreas = sizeable(labelBridged(wall, width, height, 0));

  // A short bridge first: a long one swallows small areas whole, and with them their openings.
  const bridges = [...new Set([Math.min(3, maxGap + 1), maxGap + 1])];
  const known: Area[] = [];
  const found: (Omit<LineGap, 'areas'> & { sides: [number, number] })[] = [];
  let bridgedAreas = 0;
  const sideOf = (area: Area) => {
    const same = known.findIndex(
      (k) => Math.abs(k.pixels - area.pixels) <= area.pixels * 0.03 + 30 && Math.hypot(k.cx - area.cx, k.cy - area.cy) <= maxGap + 2
    );
    return same >= 0 ? same : known.push(area) - 1;
  };
  for (const bridge of bridges) {
    const level = labelBridged(wall, width, height, bridge);
    bridgedAreas = sizeable(level);
    for (const { pixels, sides } of cutsOf(level, wall, width, height)) {
      const areas = sides.map((label) => level.areas[label]);
      const [smallest, largest] = areas.map((a) => a.pixels).sort((a, b) => a - b);
      if (smallest <= MAX_GRAIN || largest < tiny) continue;
      const measured = measure(pixels, wall, width, height, Math.max(3, Math.ceil(lineWidth / 2) + 1));
      if (!measured) continue;
      const space = Math.max(1, Math.round(measured.space));
      if (space > maxGap) continue;
      const [a, b] = measured.ends;
      const middle = { x: Math.round((a.x + b.x) / 2), y: Math.round((a.y + b.y) / 2) };
      if (found.some((g) => Math.hypot(g.middle.x - middle.x, g.middle.y - middle.y) <= Math.max(g.width, space) + 3)) continue;
      const degrees = Math.round((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI);
      found.push({
        middle,
        ends: [{ x: Math.round(a.x), y: Math.round(a.y) }, { x: Math.round(b.x), y: Math.round(b.y) }],
        width: space,
        direction: (degrees + 360) % 180,
        sides: [sideOf(areas[0]), sideOf(areas[1])],
        ...judge(measured.ends, space, smallest, tiny, lineWidth, (end) => pointing(end, wall, width, height, radius)),
      });
    }
  }

  const smallest = (g: (typeof found)[number]) => Math.min(known[g.sides[0]].pixels, known[g.sides[1]].pixels);
  found.sort((a, b) => Number(a.kind === 'open') - Number(b.kind === 'open') || smallest(b) - smallest(a));
  const listed = found.slice(0, MAX_GAPS);

  const used = [...new Set(listed.flatMap((g) => g.sides))].sort((a, b) => known[b].pixels - known[a].pixels);
  const outside = used.find((i) => known[i].edge);
  const names = new Map<number, string>();
  let letter = 0;
  for (const i of used) {
    names.set(i, i === outside ? 'outside' : String.fromCharCode(...(letter < 26 ? [65 + letter] : [64 + Math.floor(letter / 26), 65 + (letter % 26)])));
    if (i !== outside) letter++;
  }
  const side = (i: number): GapSide => ({ name: names.get(i)!, pixels: known[i].pixels });

  return {
    ...empty,
    gaps: listed.map(({ sides, ...gap }) => ({ ...gap, areas: [side(sides[0]), side(sides[1])] })),
    omitted: found.length - listed.length,
    strictAreas,
    bridgedAreas,
    lineWidth,
  };
}

const LEAK: readonly [number, number, number] = [220, 30, 40];
const OPEN: readonly [number, number, number] = [30, 100, 220];

function dot(image: PreviewImage, x: number, y: number, colour: readonly number[]) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  image.rgba.set([colour[0], colour[1], colour[2], 255], (y * image.width + x) * 4);
}

/** The lines on white, shrunk without losing thin ones. `left`, `top`, `side` choose the part shown. */
function inkPicture(result: LineGapsResult, left: number, top: number, w: number, h: number, outW: number, outH: number) {
  const image: PreviewImage = { width: outW, height: outH, rgba: new Uint8ClampedArray(outW * outH * 4) };
  for (let oy = 0; oy < outH; oy++) {
    const y0 = top + Math.floor((oy * h) / outH);
    const y1 = Math.max(y0 + 1, top + Math.floor(((oy + 1) * h) / outH));
    for (let ox = 0; ox < outW; ox++) {
      const x0 = left + Math.floor((ox * w) / outW);
      const x1 = Math.max(x0 + 1, left + Math.floor(((ox + 1) * w) / outW));
      let most = 0;
      for (let y = Math.max(0, y0); y < Math.min(result.height, y1); y++) {
        for (let x = Math.max(0, x0); x < Math.min(result.width, x1); x++) {
          most = Math.max(most, result.ink[y * result.width + x]);
        }
      }
      const v = 255 - most;
      image.rgba.set([v, v, v, 255], (oy * outW + ox) * 4);
    }
  }
  return image;
}

/** The whole drawing with a numbered ring round each opening: red for leaks, blue for the others. */
export function renderGapMap(result: LineGapsResult, gaps: LineGap[] = result.gaps, maxSide = 1024): PreviewImage {
  const { width, height } = result;
  const ratio = Math.min(1, maxSide / Math.max(width, height));
  const image = inkPicture(
    result, 0, 0, width, height, Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio))
  );
  gaps.forEach((gap, i) => {
    const cx = Math.round((gap.middle.x + 0.5) * ratio);
    const cy = Math.round((gap.middle.y + 0.5) * ratio);
    const ring = Math.max(8, Math.ceil((gap.width * ratio) / 2) + 5);
    const colour = gap.kind === 'leak' ? LEAK : OPEN;
    for (let y = cy - ring - 1; y <= cy + ring + 1; y++) {
      for (let x = cx - ring - 1; x <= cx + ring + 1; x++) {
        if (Math.abs(Math.hypot(x - cx, y - cy) - ring) <= 1) dot(image, x, y, colour);
      }
    }
    paintDigitRun(image.rgba, image.width, image.height, String(i + 1), cx + ring + 6, cy - ring, 2);
  });
  return image;
}

/** One opening, enlarged with square pixels, its two ends marked. */
export function renderGapClose(result: LineGapsResult, gap: LineGap, number: number): PreviewImage {
  const side = Math.min(256, Math.max(32, gap.width * 5, result.lineWidth * 8));
  const scale = Math.max(1, Math.floor(256 / side));
  const left = gap.middle.x - Math.floor(side / 2);
  const top = gap.middle.y - Math.floor(side / 2);
  const image = inkPicture(result, left, top, side, side, side * scale, side * scale);
  for (const end of gap.ends) {
    const x = Math.floor((end.x - left + 0.5) * scale);
    const y = Math.floor((end.y - top + 0.5) * scale);
    for (let d = -3; d <= 3; d++) {
      dot(image, x + d, y, gap.kind === 'leak' ? LEAK : OPEN);
      dot(image, x, y + d, gap.kind === 'leak' ? LEAK : OPEN);
    }
  }
  paintDigitRun(image.rgba, image.width, image.height, String(number), 10, 10, 2);
  return image;
}
