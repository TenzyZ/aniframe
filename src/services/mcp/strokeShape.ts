/**
 * Shapes an agent stroke before it goes to the engine: natural tapered ends when the agent gives
 * no pressure, while keeping supplied pressures, sharp corners, closed outlines, dots, and limits.
 */
import type { McpBrush } from './mcpCatalog';
import { MCP_LIMITS } from './mcpSchema';

export interface ShapedPoint {
  x: number;
  y: number;
  pressure: number;
}

type InputPoint = { x: number; y: number; pressure?: number };

const START_TAPER = 0.12;
const END_TAPER = 0.18;
const MIN_PRESSURE = 0.35;
const KNOT_TOLERANCE = 0.015;
const COS_CORNER_THRESHOLD = Math.cos((70 * Math.PI) / 180);

function toolPressure(pressure: number, tool: McpBrush): number {
  return tool === 'pen' ? 0.7 + pressure * 0.3 : pressure;
}

/** Used as it is for the pen too: its firm nib would leave the ends 80% wide, which does not read as a taper. */
function taperFactor(u: number): number {
  if (u < START_TAPER) return MIN_PRESSURE + (1 - MIN_PRESSURE) * (u / START_TAPER);
  if (u > 1 - END_TAPER) return MIN_PRESSURE + (1 - MIN_PRESSURE) * ((1 - u) / END_TAPER);
  return 1;
}

function clampVec(x: number, y: number, maxLen: number): [number, number] {
  const len = Math.hypot(x, y);
  if (len <= maxLen || len < 1e-6) return [x, y];
  const s = maxLen / len;
  return [x * s, y * s];
}

/** Evaluates the centripetal Catmull-Rom cubic matching `polyline_to_bezier_segments` in ink-engine. */
function evalCentripetal(p0: InputPoint, p1: InputPoint, p2: InputPoint, p3: InputPoint, t: number): { x: number; y: number } {
  const d01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const d12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  const d23 = Math.hypot(p3.x - p2.x, p3.y - p2.y);
  if (d12 < 1e-6) return { x: p1.x, y: p1.y };

  const dt1 = Math.sqrt(d12);
  let m1x = p2.x - p1.x;
  let m1y = p2.y - p1.y;
  if (d01 >= 1e-3) {
    const dt0 = Math.sqrt(d01);
    const dt01 = dt0 + dt1;
    m1x = ((p1.x - p0.x) / dt0 - (p2.x - p0.x) / dt01 + (p2.x - p1.x) / dt1) * dt1;
    m1y = ((p1.y - p0.y) / dt0 - (p2.y - p0.y) / dt01 + (p2.y - p1.y) / dt1) * dt1;
  }

  let m2x = p2.x - p1.x;
  let m2y = p2.y - p1.y;
  if (d23 >= 1e-3) {
    const dt2 = Math.sqrt(d23);
    const dt12 = dt1 + dt2;
    m2x = ((p2.x - p1.x) / dt1 - (p3.x - p1.x) / dt12 + (p3.x - p2.x) / dt2) * dt1;
    m2y = ((p2.y - p1.y) / dt1 - (p3.y - p1.y) / dt12 + (p3.y - p2.y) / dt2) * dt1;
  }

  const maxH = 0.38 * d12;
  const [h1x, h1y] = clampVec(m1x / 3, m1y / 3, maxH);
  const [h2x, h2y] = clampVec(m2x / 3, m2y / 3, maxH);

  const b1x = p1.x + h1x;
  const b1y = p1.y + h1y;
  const b2x = p2.x - h2x;
  const b2y = p2.y - h2y;

  const u = 1 - t;
  const u2 = u * u;
  const t2 = t * t;
  return {
    x: u2 * u * p1.x + 3 * u2 * t * b1x + 3 * u * t2 * b2x + t2 * t * p2.x,
    y: u2 * u * p1.y + 3 * u2 * t * b1y + 3 * u * t2 * b2y + t2 * t * p2.y,
  };
}

function detectCorners(points: ReadonlyArray<InputPoint>): boolean[] {
  const n = points.length;
  const corners = new Array<boolean>(n).fill(false);
  for (let i = 1; i < n - 1; i++) {
    const ax = points[i].x - points[i - 1].x;
    const ay = points[i].y - points[i - 1].y;
    const bx = points[i + 1].x - points[i].x;
    const by = points[i + 1].y - points[i].y;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (la > 1e-3 && lb > 1e-3) {
      const cosTurn = (ax * bx + ay * by) / (la * lb);
      if (cosTurn < COS_CORNER_THRESHOLD) corners[i] = true;
    }
  }
  return corners;
}

export function shapeStroke(
  points: ReadonlyArray<InputPoint>,
  tool: McpBrush = 'brush'
): ShapedPoint[] {
  const passthrough = () =>
    points.map(({ x, y, pressure = 1 }) => ({ x, y, pressure: toolPressure(pressure, tool) }));

  if (points.length < 3 || tool === 'airbrush' || tool === 'eraser') return passthrough();
  if (points.some((p) => p.pressure !== undefined)) return passthrough();

  const n = points.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const totalLen = cum[n - 1];
  if (totalLen < 1) return passthrough();

  const endGap = Math.hypot(points[n - 1].x - points[0].x, points[n - 1].y - points[0].y);
  if (endGap <= Math.min(6, totalLen * 0.05)) return passthrough();

  const corners = detectCorners(points);
  const targetUs: number[] = [];
  let budget = MCP_LIMITS.maxPointsTotal - n;
  for (const targetU of [START_TAPER, 1 - END_TAPER]) {
    if (budget <= 0) break;
    let covered = false;
    for (let i = 0; i < n; i++) {
      if (Math.abs(cum[i] / totalLen - targetU) <= KNOT_TOLERANCE) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      targetUs.push(targetU);
      budget--;
    }
  }

  const out: ShapedPoint[] = [];
  let tIdx = 0;

  for (let i = 0; i < n; i++) {
    const uHere = cum[i] / totalLen;
    out.push({ x: points[i].x, y: points[i].y, pressure: taperFactor(uHere) });

    if (i < n - 1) {
      const segStart = cum[i];
      const segEnd = cum[i + 1];
      const segLen = segEnd - segStart;
      while (tIdx < targetUs.length && targetUs[tIdx] * totalLen < segEnd) {
        const uTarget = targetUs[tIdx++];
        const sTarget = uTarget * totalLen;
        if (segLen > 1e-6 && sTarget > segStart) {
          const frac = (sTarget - segStart) / segLen;
          const p0 = i === 0 || corners[i] ? points[i] : points[i - 1];
          const p3 = i + 2 >= n || corners[i + 1] ? points[i + 1] : points[i + 2];
          const pt = evalCentripetal(p0, points[i], points[i + 1], p3, frac);
          out.push({ x: pt.x, y: pt.y, pressure: taperFactor(uTarget) });
        }
      }
    }
  }

  return out;
}

/** Default ink taper, in line widths, and the share of the stroke it may use at most. */
const INK_TAPER_IN = [2, 0.12];
const INK_TAPER_OUT = [3, 0.18];
/** How thin a tapered ink tip gets, as a share of the width there. */
const INK_TIP = 0.15;
const STABILIZE_CORNER_COS = Math.cos((55 * Math.PI) / 180);

/** How far each point is along the straight pieces from the first. */
function distancesAlong(points: ReadonlyArray<InputPoint>): number[] {
  const at = [0];
  for (let i = 1; i < points.length; i++) {
    at.push(at[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  return at;
}

/** A point of the curve between points `i` and `i + 1`, as the engine will draw it. */
function onCurve(points: ReadonlyArray<InputPoint>, corners: boolean[], i: number, t: number) {
  const p0 = i === 0 || corners[i] ? points[i] : points[i - 1];
  const p3 = i + 2 >= points.length || corners[i + 1] ? points[i + 1] : points[i + 2];
  return evalCentripetal(p0, points[i], points[i + 1], p3, t);
}

/**
 * Real corners of a shaky line: the direction over a few widths turns sharply, and most sharply
 * there. Single points are too noisy to tell.
 */
function steadyCorners(points: ReadonlyArray<InputPoint>, window: number): boolean[] {
  const at = distancesAlong(points);
  const turns = points.map((p, i) => {
    let a = i;
    let b = i;
    while (a > 0 && at[i] - at[a] < window) a--;
    while (b < points.length - 1 && at[b] - at[i] < window) b++;
    const [ax, ay] = [p.x - points[a].x, p.y - points[a].y];
    const [bx, by] = [points[b].x - p.x, points[b].y - p.y];
    const lengths = Math.hypot(ax, ay) * Math.hypot(bx, by);
    return lengths > 1e-6 ? (ax * bx + ay * by) / lengths : 1;
  });
  return turns.map(
    (cos, i) =>
      cos < STABILIZE_CORNER_COS &&
      turns.every((other, j) => Math.abs(at[j] - at[i]) >= window || other > cos || (other === cos && j >= i))
  );
}

/** Takes the shake out. Ends and corners stay; a smoothing and a widening step in turn keep curves from shrinking. */
function steady(points: ReadonlyArray<InputPoint>, amount: number, size: number): InputPoint[] {
  let out = points.map((p) => ({ ...p }));
  if (amount <= 0 || out.length < 3) return out;
  const fixed = steadyCorners(points, Math.max(8, size * 1.5));
  const passes = 1 + Math.round((Math.min(100, amount) / 100) * 19);
  for (let pass = 0; pass < passes * 2; pass++) {
    const by = pass % 2 === 0 ? 0.5 : -0.53;
    out = out.map((p, i) => {
      if (i === 0 || i === out.length - 1 || fixed[i]) return p;
      return {
        ...p,
        x: p.x + by * ((out[i - 1].x + out[i + 1].x) / 2 - p.x),
        y: p.y + by * ((out[i - 1].y + out[i + 1].y) / 2 - p.y),
      };
    });
  }
  return out;
}

export interface InkShape {
  size: number;
  /** Length of the thinning at the start and the end, in document pixels. */
  taper?: readonly number[];
  /** 0..100. */
  stabilize?: number;
}

/**
 * The ink pen's line. Pressure is the share of the width: the given pressure times the taper,
 * with points added along the curve where the taper needs them.
 */
export function shapeInk(points: ReadonlyArray<InputPoint>, { size, taper, stabilize = 0 }: InkShape): ShapedPoint[] {
  const distinct = points.filter((p, i) => i === 0 || Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y) > 0.01);
  const line = steady(distinct, stabilize, size);
  const plain = line.map(({ x, y, pressure = 1 }) => ({ x, y, pressure }));
  const at = distancesAlong(line);
  const total = at[at.length - 1];
  if (total < 1) return plain;

  const closed =
    line.length > 2 &&
    Math.hypot(line[line.length - 1].x - line[0].x, line[line.length - 1].y - line[0].y) <= Math.min(6, total * 0.05);
  let [start, end] = taper ?? (closed ? [0, 0] : [INK_TAPER_IN, INK_TAPER_OUT].map(([widths, share]) => Math.min(widths * size, share * total)));
  const over = (start + end) / total;
  if (over > 1) [start, end] = [start / over, end / over];
  if (start <= 0 && end <= 0) return plain;

  // Quickly wide, then slowly to the full width, as a nib does.
  const rise = (u: number) => INK_TIP + (1 - INK_TIP) * Math.sin((Math.min(1, u) * Math.PI) / 2);
  const factor = (s: number) =>
    Math.min(start > 0 ? rise(s / start) : 1, end > 0 ? rise((total - s) / end) : 1);
  const knots = [0.2, 0.45, 0.7, 1]
    .flatMap((u) => [...(start > 0 ? [u * start] : []), ...(end > 0 ? [total - u * end] : [])])
    .sort((a, b) => a - b);

  const corners = detectCorners(line);
  const out: ShapedPoint[] = [];
  let next = 0;
  for (let i = 0; i < line.length; i++) {
    out.push({ x: line[i].x, y: line[i].y, pressure: plain[i].pressure * factor(at[i]) });
    if (i === line.length - 1) break;
    const length = at[i + 1] - at[i];
    for (; next < knots.length && knots[next] < at[i + 1] - 0.5; next++) {
      if (knots[next] <= at[i] + 0.5) continue;
      const t = (knots[next] - at[i]) / length;
      const pressure = plain[i].pressure + (plain[i + 1].pressure - plain[i].pressure) * t;
      out.push({ ...onCurve(line, corners, i, t), pressure: pressure * factor(knots[next]) });
    }
  }
  return out;
}

/**
 * The curve the engine draws through `points`, as short straight pieces. `sharp` keeps corners,
 * as the ink pen does; the other brushes round them.
 */
export function flattenStroke(points: ReadonlyArray<ShapedPoint>, sharp: boolean, step = 3): ShapedPoint[] {
  const corners = sharp ? detectCorners(points) : new Array<boolean>(points.length).fill(false);
  const out: ShapedPoint[] = points.length ? [points[0]] : [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    const pieces = Math.max(1, Math.min(256, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step)));
    for (let k = 1; k < pieces; k++) {
      const t = k / pieces;
      out.push({ ...onCurve(points, corners, i, t), pressure: a.pressure + (b.pressure - a.pressure) * t });
    }
    out.push(b);
  }
  return out;
}
