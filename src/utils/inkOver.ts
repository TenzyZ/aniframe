/**
 * Pen lines that follow a pencil sketch. Each rough path is moved to the middle of the pencil marks
 * beside it, so that a line sketched twice becomes one, and reduced to a few editable Bezier knots.
 * Where there is no pencil nothing is drawn. Only the band around each path is read.
 */
export type Pt = [number, number];

/** A layer's own pixels with straight alpha, and where they lie on the canvas. */
export interface Sketch {
  rgba: Uint8ClampedArray;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RoughLine {
  points: Pt[];
  /** Pen width in the middle of the line. */
  width: number;
  closed?: boolean;
}

export interface InkKnot {
  x: number;
  y: number;
  width: number;
  in?: Pt;
  out?: Pt;
}

export interface InkStroke {
  knots: InkKnot[];
  closed: boolean;
}

/** A stretch of a rough path that was not drawn. `nearest` is set when pencil lies just out of reach. */
export interface Skipped {
  from: Pt;
  to: Pt;
  nearest: number | null;
}

export interface InkedLine {
  /** Empty when the line was not drawn; more than one when a long stretch has no pencil. */
  strokes: InkStroke[];
  /** How far, at most, the drawn line lies from the rough path. */
  moved: number;
  /** Share of the rough path that has pencil beside it. */
  support: number;
  skipped: Skipped[];
}

/** Sample spacing along a path, in pixels. */
const STEP = 2;
/** A rough path turning more sharply than this keeps a corner there. */
const CORNER = (70 * Math.PI) / 180;
const MIN_SUPPORT = 0.4;
const MIN_LENGTH = 8;
/** Gaps up to this many pixels, or three pencil widths, are drawn across. */
const BRIDGE = 12;
const FIT_TOLERANCE = 0.35;
// The taper of agents' brush strokes (`services/mcp/strokeShape.ts`).
const START_TAPER = 0.12;
const END_TAPER = 0.18;
const TIP = 0.35;
/** Dynamic programming: samples looked back, and the costs of going without a mark, of changing
 * offset and of picking up again after a longer break. */
const LOOKBACK = 24;
const SKIP = 1.4;
const JUMP = 0.3;
const RESTART = 6;
/** Closer than this to the line round a corner, pencil marks cannot be told to be one line's or the other's. */
const APART = 12;

const distance = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);

function unit(from: Pt, to: Pt): Pt {
  const length = distance(from, to);
  return length > 1e-9 ? [(to[0] - from[0]) / length, (to[1] - from[1]) / length] : [1, 0];
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

// ---------------------------------------------------------------------------
// The pencil
// ---------------------------------------------------------------------------

interface Ink {
  at(x: number, y: number): number;
  /** The strength of the firmer marks. */
  full: number;
  /** Less than this is no mark. */
  threshold: number;
}

/** Ink is alpha; a sketch on an opaque light sheet is read by how dark it is instead. */
function inkOf({ rgba, x: left, y: top, width, height }: Sketch): Ink {
  const pixels = width * height;
  const every = Math.max(1, Math.floor(pixels / 500_000)) | 1;
  const light = new Uint32Array(256);
  let sheet = 0;
  let looked = 0;
  for (let p = 0; p < pixels; p += every) {
    looked++;
    const at = p * 4;
    if (rgba[at + 3] < 250) continue;
    const grey = (rgba[at] * 3 + rgba[at + 1] * 6 + rgba[at + 2]) / 10;
    if (grey < 150) continue;
    sheet++;
    light[grey | 0]++;
  }
  let data: Uint8ClampedArray = rgba;
  let stride = 4;
  let offset = 3;
  if (sheet > looked * 0.6) {
    let paper = 0;
    for (let below = 0; paper < 255 && (below += light[paper]) < sheet / 2; ) paper++;
    data = new Uint8ClampedArray(pixels);
    for (let p = 0; p < pixels; p++) {
      const at = p * 4;
      const grey = (rgba[at] * 3 + rgba[at + 1] * 6 + rgba[at + 2]) / 10;
      data[p] = ((paper - grey - 10) * rgba[at + 3]) / 255;
    }
    stride = 1;
    offset = 0;
  }

  const found = new Uint32Array(256);
  let marked = 0;
  for (let p = 0; p < pixels; p += every) {
    const value = data[p * stride + offset];
    if (value < 8) continue;
    found[value]++;
    marked++;
  }
  let full = 0;
  for (let below = 0; full < 255 && (below += found[full]) < marked * 0.9; ) full++;
  full = marked ? Math.max(full, 24) : 255;

  const pixel = (column: number, row: number) =>
    column < 0 || row < 0 || column >= width || row >= height ? 0 : data[(row * width + column) * stride + offset];

  return {
    full,
    threshold: Math.max(12, full * 0.22),
    at(x, y) {
      const u = x - left - 0.5;
      const v = y - top - 0.5;
      const column = Math.floor(u);
      const row = Math.floor(v);
      const fx = u - column;
      const fy = v - row;
      // Nearly every sample lies inside the layer, and this is asked for millions of times.
      if (column >= 0 && row >= 0 && column < width - 1 && row < height - 1) {
        const i = (row * width + column) * stride + offset;
        const j = i + width * stride;
        const above = data[i] + (data[i + stride] - data[i]) * fx;
        return above + (data[j] + (data[j + stride] - data[j]) * fx - above) * fy;
      }
      return (
        (pixel(column, row) * (1 - fx) + pixel(column + 1, row) * fx) * (1 - fy) +
        (pixel(column, row + 1) * (1 - fx) + pixel(column + 1, row + 1) * fx) * fy
      );
    },
  };
}

// ---------------------------------------------------------------------------
// The rough path
// ---------------------------------------------------------------------------

/** A smooth (centripetal Catmull-Rom) curve through the points, as a dense polyline. */
function curveThrough(points: Pt[], closed: boolean): Pt[] {
  const n = points.length;
  const at = (i: number): Pt => {
    if (closed) return points[(i + n) % n];
    if (i < 0) return [2 * points[0][0] - points[1][0], 2 * points[0][1] - points[1][1]];
    if (i >= n) return [2 * points[n - 1][0] - points[n - 2][0], 2 * points[n - 1][1] - points[n - 2][1]];
    return points[i];
  };
  const out: Pt[] = [points[0]];
  const segments = closed ? n : n - 1;
  for (let i = 0; i < segments; i++) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const t1 = Math.max(1e-4, Math.sqrt(distance(p0, p1)));
    const t2 = t1 + Math.max(1e-4, Math.sqrt(distance(p1, p2)));
    const t3 = t2 + Math.max(1e-4, Math.sqrt(distance(p2, p3)));
    const steps = Math.max(1, Math.ceil(distance(p1, p2) / STEP));
    for (let s = 1; s <= steps; s++) {
      const t = t1 + ((t2 - t1) * s) / steps;
      const mix = (a: Pt, b: Pt, from: number, to: number): Pt => {
        const u = (t - from) / (to - from);
        return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
      };
      const a1 = mix(p0, p1, 0, t1);
      const a2 = mix(p1, p2, t1, t2);
      const a3 = mix(p2, p3, t2, t3);
      out.push(mix(mix(a1, a2, 0, t2), mix(a2, a3, t1, t3), t1, t2));
    }
  }
  return out;
}

/** Evenly spaced points along a polyline, with `carried` points taken along at the same places. */
function resample(points: Pt[], carried: Pt[], closed: boolean): { points: Pt[]; carried: Pt[] } {
  const n = points.length;
  const segments = closed ? n : n - 1;
  const lengths = [0];
  for (let i = 0; i < segments; i++) lengths.push(lengths[i] + distance(points[i], points[(i + 1) % n]));
  const total = lengths[segments];
  const count = Math.max(closed ? 3 : 2, Math.round(total / STEP) + (closed ? 0 : 1));
  const spacing = total / (closed ? count : count - 1);
  const out = { points: [] as Pt[], carried: [] as Pt[] };
  for (let k = 0, i = 0; k < count; k++) {
    const wanted = k * spacing;
    while (i < segments - 1 && lengths[i + 1] < wanted) i++;
    const u = clamp((wanted - lengths[i]) / (lengths[i + 1] - lengths[i] || 1), 0, 1);
    const mix = (list: Pt[]): Pt => {
      const a = list[i];
      const b = list[(i + 1) % n];
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
    };
    out.points.push(mix(points));
    out.carried.push(mix(carried));
  }
  return out;
}

function normals(points: Pt[], closed: boolean): Pt[] {
  const n = points.length;
  return points.map((_, i) => {
    const before = points[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const after = points[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    const [x, y] = unit(before, after);
    return [-y, x];
  });
}

/** A part of a rough line between two corners. */
interface Piece {
  controls: Pt[];
  closed: boolean;
  cornerStart: boolean;
  cornerEnd: boolean;
}

function piecesOf(rough: Pt[], closed: boolean, round: boolean): Piece[] {
  const points = rough.filter((p, i) => i === 0 || distance(p, rough[i - 1]) > 0.5);
  if (closed && points.length > 1 && distance(points[0], points[points.length - 1]) <= 0.5) points.pop();
  const n = points.length;
  if (n < 2) return [];
  const loop = closed && n > 2;
  const corners: number[] = [];
  for (let i = loop ? 0 : 1; !round && i < (loop ? n : n - 1); i++) {
    const a = unit(points[(i - 1 + n) % n], points[i]);
    const b = unit(points[i], points[(i + 1) % n]);
    if (Math.acos(clamp(a[0] * b[0] + a[1] * b[1], -1, 1)) > CORNER) corners.push(i);
  }
  if (!corners.length) return [{ controls: points, closed: loop, cornerStart: false, cornerEnd: false }];

  const cuts = loop ? [...corners, corners[0] + n] : [0, ...corners, n - 1];
  return cuts.slice(1).map((end, k) => {
    const controls: Pt[] = [];
    for (let i = cuts[k]; i <= end; i++) controls.push(points[i % n]);
    return {
      controls,
      closed: false,
      cornerStart: loop || k > 0,
      cornerEnd: loop || k < cuts.length - 2,
    };
  });
}

/** Share of a rough path, piece by piece, that runs close to the pencil. */
function closeness(ink: Ink, pieces: Piece[], tolerance: number): number {
  let [near, all] = [0, 0];
  for (const piece of pieces) {
    const curve = curveThrough(piece.controls, piece.closed);
    const { points } = resample(curve, curve, false);
    const across = normals(points, false);
    points.forEach(([x, y], i) => {
      all++;
      for (let t = -tolerance; t <= tolerance; t++) {
        if (ink.at(x + across[i][0] * t, y + across[i][1] * t) >= ink.threshold) return near++;
      }
    });
  }
  return all ? near / all : 0;
}

/**
 * A few points round a circle or a U turn as sharply as a corner. They are taken for a round line
 * when the pencil runs clearly closer to a smooth curve through them.
 */
function readPath(ink: Ink, line: RoughLine, reach: number): Piece[] {
  const cornered = piecesOf(line.points, line.closed === true, false);
  if (!cornered.some((piece) => piece.cornerStart || piece.cornerEnd)) return cornered;
  const round = piecesOf(line.points, line.closed === true, true);
  const tolerance = Math.max(3, Math.round(reach / 2));
  return closeness(ink, round, tolerance) > closeness(ink, cornered, tolerance) + 0.15 ? round : cornered;
}

// ---------------------------------------------------------------------------
// Looking for the pencil beside a path
// ---------------------------------------------------------------------------

/** Pencil met on one cross-section, as offsets from the path. */
interface Mark {
  left: number;
  right: number;
  peak: number;
}

interface Choice extends Mark {
  /** The middle of the marks that make up one line. */
  offset: number;
  cost: number;
  /** How much the smoothing listens to it. */
  trust: number;
}

function median5(a: number, b: number, c: number, d: number, e: number): number {
  let t: number;
  if (a > b) (t = a), (a = b), (b = t);
  if (d > e) (t = d), (d = e), (e = t);
  if (a > d) (t = a), (a = d), (d = t), (t = b), (b = e), (e = t);
  if (b > c) (t = b), (b = c), (c = t);
  if (b > d) (t = b), (b = d), (d = t), (t = c), (c = e), (e = t);
  return c < d ? c : d;
}

/**
 * The marks on each cross-section. The median of a few neighbouring sections takes out paper grain
 * and lines that cross the path, which a single section cannot tell from the line being followed.
 */
function marksAlong(ink: Ink, points: Pt[], across: Pt[], periodic: boolean, reach: number): Mark[][] {
  const n = points.length;
  const half = Math.ceil(reach) + 10;
  const size = half * 2 + 1;
  const raw = new Float32Array(n * size);
  for (let i = 0; i < n; i++) {
    const [x, y] = points[i];
    const [nx, ny] = across[i];
    for (let k = 0; k < size; k++) raw[i * size + k] = ink.at(x + nx * (k - half), y + ny * (k - half));
  }
  const row = (i: number) => (periodic ? (i + n) % n : clamp(i, 0, n - 1)) * size;
  const middle = new Float32Array(size);
  const values = new Float32Array(size);
  const out: Mark[][] = [];
  for (let i = 0; i < n; i++) {
    const [a, b, c, d, e] = [row(i - 2), row(i - 1), row(i), row(i + 1), row(i + 2)];
    for (let k = 0; k < size; k++) middle[k] = median5(raw[a + k], raw[b + k], raw[c + k], raw[d + k], raw[e + k]);
    for (let k = 1; k < size - 1; k++) values[k] = (middle[k - 1] + 2 * middle[k] + middle[k + 1]) / 4;
    const marks: Mark[] = [];
    for (let k = 1; k < size - 1; k++) {
      if (values[k] < ink.threshold) continue;
      const first = k;
      let peak = 0;
      for (; k < size - 1 && values[k] >= ink.threshold; k++) peak = Math.max(peak, values[k]);
      // The edges are where the mark falls to half its own strength.
      const level = Math.max(ink.threshold, peak / 2);
      let l = first;
      while (values[l] < level) l++;
      let r = k - 1;
      while (values[r] < level) r--;
      const edge = (inside: number, outside: number) =>
        inside + (outside - inside) * clamp((values[inside] - level) / (values[inside] - values[outside] || 1), 0, 1) - half;
      marks.push({ left: edge(l, l - 1), right: edge(r, r + 1), peak });
    }
    out.push(marks);
  }
  return out;
}

function pencilWidth(sections: Mark[][]): number {
  const widths = sections.flatMap((marks) => marks.map((m) => m.right - m.left)).sort((a, b) => a - b);
  return widths.length ? clamp(widths[Math.floor(widths.length * 0.35)], 1.5, 12) : 3;
}

/**
 * Marks close together are one line sketched twice, and count as one with its middle as the target.
 * The closest are joined first, and never into more than such a pair can span, so that a second line
 * running nearby stays on its own.
 */
function choicesOf(marks: Mark[], width: number, ink: Ink, reach: number): Choice[] {
  const gap = clamp(width * 1.6, 4, 14);
  const span = gap + width * 2.5;
  const groups = marks.map((m) => ({ ...m }));
  for (;;) {
    let best = -1;
    let closest = gap;
    for (let i = 0; i + 1 < groups.length; i++) {
      const apart = groups[i + 1].left - groups[i].right;
      if (apart <= closest && groups[i + 1].right - groups[i].left <= span) (best = i), (closest = apart);
    }
    if (best < 0) break;
    const [a, b] = groups.splice(best, 2);
    groups.splice(best, 0, { left: a.left, right: b.right, peak: Math.max(a.peak, b.peak) });
  }
  return groups.flatMap((group) => {
    const offset = (group.left + group.right) / 2;
    if (Math.abs(offset) > reach + 0.5) return [];
    const near = (offset / reach) ** 2;
    const firm = Math.min(1, group.peak / ink.full);
    // Far wider than a line: two lines running into each other, not to be trusted much.
    const blot = group.right - group.left > span + 2;
    return [{ ...group, offset, cost: 0.6 * near + 0.5 * (1 - firm) + (blot ? 0.5 : 0), trust: blot ? 0.2 : 1 }];
  });
}

/** Picks one line for every section together, so that the path cannot hop from one line to another. */
function follow(sections: Choice[][]): (Choice | null)[] {
  const n = sections.length;
  const total: number[][] = sections.map((s) => new Array<number>(s.length));
  const back: ([number, number] | null)[][] = sections.map((s) => new Array(s.length).fill(null));
  // The cheapest way to any mark further back than the look-back, less what skipping up to it cost.
  let earlier = Infinity;
  let earlierAt: [number, number] | null = null;
  let best = Infinity;
  let last: [number, number] | null = null;
  for (let i = 0; i < n; i++) {
    const gone = i - LOOKBACK - 1;
    if (gone >= 0) {
      total[gone].forEach((cost, c) => {
        if (cost - SKIP * gone < earlier) (earlier = cost - SKIP * gone), (earlierAt = [gone, c]);
      });
    }
    sections[i].forEach((choice, c) => {
      let cost = SKIP * i;
      let from: [number, number] | null = null;
      for (let j = Math.max(0, i - LOOKBACK); j < i; j++) {
        for (let d = 0; d < sections[j].length; d++) {
          const move = choice.offset - sections[j][d].offset;
          const via = total[j][d] + SKIP * (i - j - 1) + (JUMP * move * move) / (i - j);
          if (via < cost) (cost = via), (from = [j, d]);
        }
      }
      if (earlier + SKIP * (i - 1) + RESTART < cost) (cost = earlier + SKIP * (i - 1) + RESTART), (from = earlierAt);
      total[i][c] = cost + choice.cost;
      back[i][c] = from;
      const whole = total[i][c] + SKIP * (n - 1 - i);
      if (whole < best) (best = whole), (last = [i, c]);
    });
  }
  const out: (Choice | null)[] = new Array(n).fill(null);
  for (let at: [number, number] | null = last; at; at = back[at[0]][at[1]]) out[at[0]] = sections[at[0]][at[1]];
  return out;
}

/**
 * Where one line ends, the search may go on along a neighbouring one. Starting from the best
 * supported stretch, stretches that begin a jump away from it are dropped: they are other lines.
 */
function dropOtherLines(chosen: (Choice | null)[], width: number, reach: number): void {
  const allowed = clamp(width * 1.6, 5, 14);
  const stretches: number[][] = [];
  let before = -1;
  chosen.forEach((choice, i) => {
    if (!choice) return;
    if (before < 0 || Math.abs(choice.offset - chosen[before]!.offset) > 4) stretches.push([]);
    stretches[stretches.length - 1].push(i);
    before = i;
  });
  if (stretches.length < 2) return;
  const weight = (list: number[]) => list.reduce((sum, i) => sum + 1.2 - (chosen[i]!.offset / reach) ** 2, 0);
  const anchor = stretches.reduce((a, b) => (weight(b) > weight(a) ? b : a));
  const at = stretches.indexOf(anchor);
  for (const direction of [-1, 1]) {
    let edge = anchor[direction < 0 ? 0 : anchor.length - 1];
    for (let s = at + direction; s >= 0 && s < stretches.length; s += direction) {
      const list = stretches[s];
      const near = list[direction < 0 ? list.length - 1 : 0];
      const apart = Math.abs(near - edge) - 1;
      if (Math.abs(chosen[near]!.offset - chosen[edge]!.offset) <= allowed + Math.min(2, 0.1 * apart)) {
        edge = list[direction < 0 ? 0 : list.length - 1];
      } else {
        for (const i of list) chosen[i] = null;
      }
    }
  }
}

/**
 * Where only one of two sketched marks goes on, its middle is not the middle of the line. Such
 * sections count for little, so that the line passes from the pair to the single mark gradually.
 */
function trustOf(chosen: (Choice | null)[], k: number): { trust: number; span: number } {
  const choice = chosen[k]!;
  const width = choice.right - choice.left;
  let [around, wider] = [0, 0];
  let span = width;
  for (let i = Math.max(0, k - 10); i <= Math.min(chosen.length - 1, k + 10); i++) {
    const near = chosen[i];
    if (!near) continue;
    around++;
    if ((near.right - near.left) * 0.7 <= width) continue;
    wider++;
    span = Math.max(span, near.right - near.left);
  }
  // A pair hereabouts, seen on more than three sections in ten, and only one of it here?
  if (wider <= around * 0.3) return { trust: choice.trust, span: width };
  // One of a pair stops a little before the other. The last bit of the other shows how far the line
  // goes, not where to: listening to it would end the line in a hook.
  const last = !chosen.slice(k + 11).some(Boolean) || !chosen.slice(0, Math.max(0, k - 10)).some(Boolean);
  return { trust: last ? 1e-4 : 0.1, span };
}

/**
 * Least squares with a penalty on bending (Whittaker): straight trends, such as a rough path drawn
 * at a slight angle, pass unchanged, and samples without a mark are filled from their neighbours.
 */
function smooth(values: Float64Array, weights: Float64Array, stiffness: number): Float64Array {
  const n = values.length;
  const a0 = new Float64Array(n).fill(1e-7);
  const a1 = new Float64Array(n);
  const a2 = new Float64Array(n);
  for (let i = 0; i < n; i++) a0[i] += weights[i];
  for (let i = 0; i + 2 < n; i++) {
    a0[i] += stiffness;
    a0[i + 1] += 4 * stiffness;
    a0[i + 2] += stiffness;
    a1[i] -= 2 * stiffness;
    a1[i + 1] -= 2 * stiffness;
    a2[i] += stiffness;
  }
  // Banded Cholesky.
  const l0 = new Float64Array(n);
  const l1 = new Float64Array(n);
  const l2 = new Float64Array(n);
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (i > 1) l2[i] = a2[i - 2] / l0[i - 2];
    if (i > 0) l1[i] = (a1[i - 1] - (i > 1 ? l2[i] * l1[i - 1] : 0)) / l0[i - 1];
    l0[i] = Math.sqrt(a0[i] - l1[i] * l1[i] - l2[i] * l2[i]);
    const rest = weights[i] * values[i] - (i > 0 ? l1[i] * z[i - 1] : 0) - (i > 1 ? l2[i] * z[i - 2] : 0);
    z[i] = rest / l0[i];
  }
  const out = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const rest = z[i] - (i + 1 < n ? l1[i + 1] * out[i + 1] : 0) - (i + 2 < n ? l2[i + 2] * out[i + 2] : 0);
    out[i] = rest / l0[i];
  }
  return out;
}

interface Pass {
  points: Pt[];
  supported: boolean[];
  width: number;
}

/** Moves a path onto the pencil beside it, once. `skip` marks samples too close to a corner to read. */
function snap(ink: Ink, path: Pt[], closed: boolean, skip: boolean[], reach: number, stiffness: number): Pass {
  const n = path.length;
  const across = normals(path, closed);
  const sections = marksAlong(ink, path, across, closed, reach);
  const width = pencilWidth(sections);
  // A closed path is read once round, with a run-up at both ends.
  const pad = closed ? Math.min(n, 40) : 0;
  const index = Array.from({ length: n + pad * 2 }, (_, k) => (k - pad + n * 2) % n);
  const choices = sections.map((marks, i) => (skip[i] ? [] : choicesOf(marks, width, ink, reach)));
  const chosen = follow(index.map((i) => choices[i]));
  dropOtherLines(chosen, width, reach);

  const values = new Float64Array(index.length);
  const weights = new Float64Array(index.length);
  const spans = new Float64Array(index.length);
  chosen.forEach((choice, k) => {
    if (!choice) return;
    values[k] = choice.offset;
    ({ trust: weights[k], span: spans[k] } = trustOf(chosen, k));
  });
  const offsets = smooth(values, weights, stiffness);
  const supported: boolean[] = [];
  const points = path.map((p, i): Pt => {
    const choice = chosen[i + pad];
    const offset = offsets[i + pad];
    supported.push(!!choice && Math.abs(offset - choice.offset) <= Math.max(3, spans[i + pad] / 2 + 1.5));
    return [p[0] + across[i][0] * offset, p[1] + across[i][1] * offset];
  });
  return { points, supported, width };
}

// ---------------------------------------------------------------------------
// From pieces to lines
// ---------------------------------------------------------------------------

/** A line on its way: where each sample is, where the rough path had it, and what is known of it. */
interface Trail {
  points: Pt[];
  origin: Pt[];
  supported: boolean[];
  corner: boolean[];
}

/** `before` and `after` are the rough paths that run into this piece's corners. */
function snapPiece(ink: Ink, piece: Piece, reach: number, before: Pt[], after: Pt[]): Trail & { width: number } {
  const rough = curveThrough(piece.controls, piece.closed);
  if (piece.closed) rough.pop();
  const start = resample(rough, rough, piece.closed);
  const length = (start.points.length - 1) * STEP;
  const guard = Math.min(Math.max(6, reach * 0.6), length / 4);
  // Nothing is read next to a corner, nor, at a pointed one, where the two lines still run together.
  const skipped = (points: Pt[]) => {
    const unread = (corner: boolean, rival: Pt[], from: Pt[]) => {
      let i = 0;
      while (
        corner &&
        i * STEP < length * 0.45 &&
        (i * STEP < guard || rival.some((p) => distance(p, from[i]) < APART))
      ) {
        i++;
      }
      return i;
    };
    const head = unread(piece.cornerStart, before, points);
    const tail = unread(piece.cornerEnd, after, [...points].reverse());
    return points.map((_, i) => i < head || i >= points.length - tail);
  };

  const first = snap(ink, start.points, piece.closed, skipped(start.points), reach, 30);
  const moved = resample(first.points, start.carried, piece.closed);
  const skip = skipped(moved.points);
  const second = snap(ink, moved.points, piece.closed, skip, Math.max(6, reach * 0.6), 60);

  let from = 0;
  let to = skip.length;
  while (from < to - 2 && skip[from]) from++;
  while (to > from + 2 && skip[to - 1]) to--;
  return {
    points: second.points.slice(from, to),
    origin: moved.carried.slice(from, to),
    supported: second.supported.slice(from, to),
    corner: new Array<boolean>(to - from).fill(false),
    width: second.width,
  };
}

/** The point and heading with which a piece runs into its corner. */
function heading(trail: Trail, atEnd: boolean): { tip: Pt; toward: Pt } {
  const points = atEnd ? trail.points : [...trail.points].reverse();
  const tip = points[points.length - 1];
  return { tip, toward: unit(points[Math.max(0, points.length - 9)], tip) };
}

/** Where two pieces meet: the crossing of their headings, or between their ends if they run on. */
function meeting(a: Trail, b: Trail, rough: Pt, reach: number): { at: Pt; sharp: boolean } {
  const one = heading(a, true);
  const two = heading(b, false);
  const between: Pt = [(one.tip[0] + two.tip[0]) / 2, (one.tip[1] + two.tip[1]) / 2];
  const cross = one.toward[0] * two.toward[1] - one.toward[1] * two.toward[0];
  const along = one.toward[0] * two.toward[0] + one.toward[1] * two.toward[1];
  // `two.toward` points back into the corner, so pieces that simply run on head at each other.
  if (-along > Math.cos((35 * Math.PI) / 180)) return { at: between, sharp: false };
  const s = ((two.tip[0] - one.tip[0]) * two.toward[1] - (two.tip[1] - one.tip[1]) * two.toward[0]) / cross;
  const at: Pt = [one.tip[0] + one.toward[0] * s, one.tip[1] + one.toward[1] * s];
  return { at: Number.isFinite(s) && distance(at, rough) <= reach * 2 ? at : between, sharp: true };
}

/** Cuts off what overshot the corner, then draws up to it. */
function reachTo(trail: Trail, at: Pt, rough: Pt, atEnd: boolean): void {
  const lists = [trail.points, trail.origin, trail.supported, trail.corner] as unknown[][];
  const flip = () => lists.forEach((list) => list.reverse());
  if (!atEnd) flip();
  const { toward } = heading(trail, true);
  while (trail.points.length > 2) {
    const last = trail.points[trail.points.length - 1];
    if ((last[0] - at[0]) * toward[0] + (last[1] - at[1]) * toward[1] <= -STEP / 2) break;
    lists.forEach((list) => list.pop());
  }
  const last = trail.points[trail.points.length - 1];
  const supported = trail.supported[trail.supported.length - 1];
  const count = Math.floor(distance(last, at) / STEP);
  for (let k = 1; k <= count; k++) {
    const u = k / (count + 1);
    trail.points.push([last[0] + (at[0] - last[0]) * u, last[1] + (at[1] - last[1]) * u]);
    trail.origin.push(rough);
    trail.supported.push(supported);
    trail.corner.push(false);
  }
  if (!atEnd) flip();
}

/** The pieces of one rough line, snapped and joined at their corners. */
function assemble(pieces: (Trail & { piece: Piece })[], reach: number): Trail {
  const joins: ({ at: Pt; sharp: boolean; rough: Pt } | null)[] = pieces.map((b, i) => {
    if (!b.piece.cornerStart) return null;
    const a = pieces[(i - 1 + pieces.length) % pieces.length];
    const rough = b.piece.controls[0];
    return { ...meeting(a, b, rough, reach), rough };
  });
  joins.forEach((join, i) => {
    if (!join) return;
    reachTo(pieces[(i - 1 + pieces.length) % pieces.length], join.at, join.rough, true);
    reachTo(pieces[i], join.at, join.rough, false);
  });
  const out: Trail = { points: [], origin: [], supported: [], corner: [] };
  pieces.forEach((trail, i) => {
    const join = joins[i];
    if (join) {
      out.points.push(join.at);
      out.origin.push(join.rough);
      // A corner is as well supported as the lines running into it.
      const before = pieces[(i - 1 + pieces.length) % pieces.length].supported;
      out.supported.push(before[before.length - 1] || trail.supported[0]);
      out.corner.push(join.sharp);
    }
    out.points.push(...trail.points);
    out.origin.push(...trail.origin);
    out.supported.push(...trail.supported);
    out.corner.push(...trail.corner);
  });
  return out;
}

const cut = (trail: Trail, from: number, to: number): Trail => ({
  points: trail.points.slice(from, to),
  origin: trail.origin.slice(from, to),
  supported: trail.supported.slice(from, to),
  corner: trail.corner.slice(from, to),
});

const lengthOf = (points: Pt[]) => points.reduce((sum, p, i) => (i ? sum + distance(points[i - 1], p) : 0), 0);

/** The stretches to draw, as sample ranges: short gaps are crossed, long ones left open. */
function stretches(supported: boolean[], bridge: number): [number, number][] {
  const out: [number, number][] = [];
  supported.forEach((on, i) => {
    if (!on) return;
    const last = out[out.length - 1];
    if (last && (i - last[1]) * STEP <= bridge) last[1] = i + 1;
    else out.push([i, i + 1]);
  });
  return out;
}

/** How far from the rough path the nearest pencil is, when it is out of reach but not far. */
function nearestPencil(ink: Ink, rough: Pt[], reach: number): number | null {
  const across = normals(rough, false);
  let nearest = Infinity;
  rough.forEach(([x, y], i) => {
    for (let t = 0; t <= reach * 3 && t < nearest; t++) {
      for (const side of [t, -t]) {
        if (ink.at(x + across[i][0] * side, y + across[i][1] * side) >= ink.threshold) nearest = t;
      }
    }
  });
  return nearest > reach && nearest < Infinity ? nearest : null;
}

// ---------------------------------------------------------------------------
// Few knots
// ---------------------------------------------------------------------------

type Cubic = [Pt, Pt, Pt, Pt];

function cubicAt([a, b, c, d]: Cubic, t: number): Pt {
  const u = 1 - t;
  const [w0, w1, w2, w3] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return [w0 * a[0] + w1 * b[0] + w2 * c[0] + w3 * d[0], w0 * a[1] + w1 * b[1] + w2 * c[1] + w3 * d[1]];
}

/** Least squares handle lengths for the given end headings (Schneider, Graphics Gems 1990). */
function fitHandles(points: Pt[], t: number[], out: Pt, back: Pt): Cubic {
  const first = points[0];
  const last = points[points.length - 1];
  let [c00, c01, c11, x0, x1] = [0, 0, 0, 0, 0];
  points.forEach((p, i) => {
    const u = 1 - t[i];
    const b1 = 3 * u * u * t[i];
    const b2 = 3 * u * t[i] * t[i];
    const a1: Pt = [out[0] * b1, out[1] * b1];
    const a2: Pt = [back[0] * b2, back[1] * b2];
    const flat = cubicAt([first, first, last, last], t[i]);
    const rest: Pt = [p[0] - flat[0], p[1] - flat[1]];
    c00 += a1[0] * a1[0] + a1[1] * a1[1];
    c01 += a1[0] * a2[0] + a1[1] * a2[1];
    c11 += a2[0] * a2[0] + a2[1] * a2[1];
    x0 += a1[0] * rest[0] + a1[1] * rest[1];
    x1 += a2[0] * rest[0] + a2[1] * rest[1];
  });
  const chord = distance(first, last);
  const det = c00 * c11 - c01 * c01;
  let one = det ? (x0 * c11 - x1 * c01) / det : 0;
  let two = det ? (c00 * x1 - c01 * x0) / det : 0;
  const span = lengthOf(points);
  if (!(one > chord * 0.01 && one < span) || !(two > chord * 0.01 && two < span)) one = two = span / 3;
  return [
    first,
    [first[0] + out[0] * one, first[1] + out[1] * one],
    [last[0] + back[0] * two, last[1] + back[1] * two],
    last,
  ];
}

/** One Newton step towards the parameter of the nearest point of the curve. */
function nearerParameter(cubic: Cubic, p: Pt, t: number): number {
  const [a, b, c, d] = cubic;
  const u = 1 - t;
  const at = cubicAt(cubic, t);
  const axis = (i: 0 | 1) => {
    const d1 = 3 * (u * u * (b[i] - a[i]) + 2 * u * t * (c[i] - b[i]) + t * t * (d[i] - c[i]));
    const d2 = 6 * (u * (c[i] - 2 * b[i] + a[i]) + t * (d[i] - 2 * c[i] + b[i]));
    const off = at[i] - p[i];
    return [off * d1, d1 * d1 + off * d2];
  };
  const [x, y] = [axis(0), axis(1)];
  const slope = x[1] + y[1];
  return slope ? clamp(t - (x[0] + y[0]) / slope, 0, 1) : t;
}

/** Bezier segments that stay within the tolerance of the samples, as few as splitting finds. */
function fitCurve(points: Pt[], out: Pt, back: Pt, found: Cubic[]): void {
  const first = points[0];
  const last = points[points.length - 1];
  if (points.length < 3) {
    const reach = distance(first, last) / 3;
    found.push([
      first,
      [first[0] + out[0] * reach, first[1] + out[1] * reach],
      [last[0] + back[0] * reach, last[1] + back[1] * reach],
      last,
    ]);
    return;
  }
  const lengths = [0];
  for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + distance(points[i - 1], points[i]));
  let t = lengths.map((length) => length / (lengths[lengths.length - 1] || 1));
  let cubic = fitHandles(points, t, out, back);
  let worst = 0;
  let split = points.length >> 1;
  for (let round = 0; round < 5; round++) {
    if (round) {
      t = t.map((at, i) => nearerParameter(cubic, points[i], at));
      cubic = fitHandles(points, t, out, back);
    }
    worst = 0;
    for (let i = 1; i < points.length - 1; i++) {
      const off = distance(cubicAt(cubic, t[i]), points[i]);
      if (off > worst) (worst = off), (split = i);
    }
    if (worst <= FIT_TOLERANCE) {
      found.push(cubic);
      return;
    }
    if (worst > FIT_TOLERANCE * 4) break;
  }
  split = clamp(split, 1, points.length - 2);
  const middle = unit(points[split + 1], points[split - 1]);
  fitCurve(points.slice(0, split + 1), out, middle, found);
  fitCurve(points.slice(split), [-middle[0], -middle[1]], back, found);
}

/** Editable knots for one line: firm in the middle, thin at the free ends. */
function toStroke(samples: Pt[], corners: boolean[], closed: boolean, width: number): InkStroke {
  const points = closed ? [...samples, samples[0]] : [...samples];
  const corner = closed ? [...corners, corners[0]] : [...corners];
  const lengths = [0];
  for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + distance(points[i - 1], points[i]));
  const total = lengths[lengths.length - 1];

  // Knots that must be there: the ends, the corners and where the taper stops.
  const breaks = new Set<number>([0, points.length - 1]);
  corner.forEach((is, i) => is && breaks.add(i));
  const wanted = closed ? [0.25, 0.5, 0.75] : [START_TAPER, 1 - END_TAPER];
  for (const share of wanted) {
    const at = lengths.findIndex((length) => length >= share * total);
    if (at > 0 && [...breaks].every((b) => Math.abs(lengths[b] - lengths[at]) > (closed ? total / 8 : 5))) {
      breaks.add(at);
    }
  }

  const n = points.length;
  const near = (i: number, step: number): Pt => {
    if (closed) return points[(i + step + n - 1) % (n - 1)];
    return points[clamp(i + step, 0, n - 1)];
  };
  const headingAt = (i: number, leaving: boolean): Pt => {
    const from = corner[i] ? (leaving ? points[i] : near(i, -3)) : near(i, -2);
    const to = corner[i] ? (leaving ? near(i, 3) : points[i]) : near(i, 2);
    return unit(from, to);
  };

  const sorted = [...breaks].sort((a, b) => a - b);
  const cubics: Cubic[] = [];
  for (let k = 0; k + 1 < sorted.length; k++) {
    const [from, to] = [sorted[k], sorted[k + 1]];
    const end = headingAt(to, false);
    fitCurve(points.slice(from, to + 1), headingAt(from, true), [-end[0], -end[1]], cubics);
  }

  const knots: InkKnot[] = [{ x: cubics[0][0][0], y: cubics[0][0][1], width, out: cubics[0][1] }];
  cubics.forEach((cubic, i) => {
    const next = cubics[i + 1];
    knots.push({ x: cubic[3][0], y: cubic[3][1], width, in: cubic[2], ...(next ? { out: next[1] } : {}) });
  });
  if (closed) {
    const seam = knots.pop()!;
    knots[0].in = seam.in;
  } else {
    let along = 0;
    const lengthsAt = [0];
    for (const cubic of cubics) {
      let before = cubic[0];
      for (let s = 1; s <= 8; s++) {
        const p = cubicAt(cubic, s / 8);
        along += distance(before, p);
        before = p;
      }
      lengthsAt.push(along);
    }
    knots.forEach((knot, i) => {
      const u = lengthsAt[i] / (along || 1);
      const share = Math.min(1, u / START_TAPER, (1 - u) / END_TAPER);
      // Knots placed for the taper's end land a hair off it.
      knot.width = width * (share > 0.93 ? 1 : TIP + (1 - TIP) * share);
    });
  }
  return { knots, closed };
}

// ---------------------------------------------------------------------------

function inkLine(ink: Ink, line: RoughLine, reach: number): InkedLine {
  const pieces = readPath(ink, line, reach);
  if (!pieces.length) return { strokes: [], moved: 0, support: 0, skipped: [] };
  const closed = line.closed === true && (pieces[0].closed || pieces[0].cornerStart);
  // The half of each neighbouring piece nearest to the corner they share.
  const curves = pieces.map((piece) => curveThrough(piece.controls, piece.closed));
  const snapped = pieces.map((piece, i) => {
    const before = curves[(i - 1 + pieces.length) % pieces.length];
    const after = curves[(i + 1) % pieces.length];
    const half = (curve: Pt[]) => Math.ceil(curve.length / 2);
    return { ...snapPiece(ink, piece, reach, before.slice(-half(before)), after.slice(0, half(after))), piece };
  });
  const pencil = Math.max(...snapped.map((s) => s.width));
  const bridge = Math.max(BRIDGE, pencil * 3);
  let trail = assemble(snapped, reach);
  const support = trail.supported.filter(Boolean).length / trail.supported.length;

  let loop = closed;
  if (closed) {
    const count = trail.supported.length;
    // Turned to begin in a long gap if there is one; without, the line goes all the way round.
    const twice = [...trail.supported, ...trail.supported];
    const found = stretches(twice, bridge);
    const gap = found.find((stretch, i) => i + 1 < found.length && stretch[1] < count)?.[1];
    const start = gap ?? (found.length ? undefined : 0);
    if (start !== undefined) {
      const turn = <T>(list: T[]) => [...list.slice(start), ...list.slice(0, start)];
      trail = { points: turn(trail.points), origin: turn(trail.origin), supported: turn(trail.supported), corner: turn(trail.corner) };
      loop = false;
    }
  }

  const count = trail.points.length;
  const drawn = loop ? [[0, count] as [number, number]] : stretches(trail.supported, bridge);
  const kept =
    support < MIN_SUPPORT ? [] : drawn.filter(([from, to]) => lengthOf(trail.points.slice(from, to)) >= MIN_LENGTH);

  const skipped: Skipped[] = [];
  let done = 0;
  for (const [from, to] of [...kept, [count, count]]) {
    if ((from - done) * STEP > bridge || (!kept.length && from > done)) {
      const rough = trail.origin.slice(done, from);
      skipped.push({ from: rough[0], to: rough[rough.length - 1], nearest: nearestPencil(ink, rough, reach) });
    }
    done = to;
  }

  let moved = 0;
  const strokes = kept.map(([from, to]) => {
    const part = cut(trail, from, to);
    const across = normals(part.points, loop);
    part.points.forEach((p, i) => {
      if (!part.supported[i]) return;
      const off = Math.abs((p[0] - part.origin[i][0]) * across[i][0] + (p[1] - part.origin[i][1]) * across[i][1]);
      moved = Math.max(moved, off);
    });
    return toStroke(part.points, part.corner, loop, line.width);
  });
  return { strokes, moved, support, skipped };
}

/** One result per rough line, in order. Coordinates are those of the canvas. */
export function inkOver(sketch: Sketch, lines: RoughLine[], maxDistance: number): InkedLine[] {
  const ink = inkOf(sketch);
  return lines.map((line) => inkLine(ink, line, maxDistance));
}
