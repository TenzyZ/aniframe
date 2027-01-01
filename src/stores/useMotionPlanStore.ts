/**
 * Motion planning marks over the canvas: arcs, ground lines, spacing marks and numbered poses.
 * They are view state, not a layer, so they are never saved, flattened or exported.
 */
import { drawLine, drawText, textSize, type RgbaImage } from '../utils/contactSheet';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';

export type MarkKind = 'arcs' | 'ground' | 'spacing' | 'poses';
export const MARK_KINDS: readonly MarkKind[] = ['arcs', 'ground', 'spacing', 'poses'];
export const MAX_MARKS = 64;

export type Point = [number, number];
export interface PathMark {
  points: Point[];
  label?: string;
}
export interface PoseMark {
  x: number;
  y: number;
  number: number;
  frame?: number;
}
export interface MotionPlan {
  arcs: PathMark[];
  ground: PathMark[];
  spacing: PathMark[];
  poses: PoseMark[];
  show: Record<MarkKind, boolean>;
}

/** A path the artist is clicking in, not yet part of the plan. */
interface Adding {
  docId: string;
  kind: MarkKind;
  points: Point[];
}

export const emptyPlan = (): MotionPlan => ({
  arcs: [],
  ground: [],
  spacing: [],
  poses: [],
  show: { arcs: true, ground: true, spacing: true, poses: true },
});

export const useMotionPlanStore = createStore<{ plans: Record<string, MotionPlan>; adding: Adding | null }>(() => ({
  /** By document ID, until that tab closes. */
  plans: {},
  adding: null,
}));

export function updatePlan(docId: string, change: (plan: MotionPlan) => MotionPlan): void {
  useMotionPlanStore.setState((s) => ({ plans: { ...s.plans, [docId]: change(s.plans[docId] ?? emptyPlan()) } }));
}

export function clearMotionPlan(docId = useDocumentStore.getState().activeDocumentId): void {
  if (!docId) return;
  useMotionPlanStore.setState((s) => {
    const { [docId]: _removed, ...plans } = s.plans;
    return { plans, adding: s.adding?.docId === docId ? null : s.adding };
  });
}

/** Keeps the path being clicked in, if it has two points, and stops taking clicks. */
export function finishMotionMarks(): void {
  const { adding } = useMotionPlanStore.getState();
  if (!adding) return;
  const { docId, kind, points } = adding;
  useMotionPlanStore.setState({ adding: null });
  if (kind !== 'poses' && points.length >= 2) {
    updatePlan(docId, (plan) => ({ ...plan, [kind]: [...plan[kind], { points }].slice(-MAX_MARKS) }));
  }
}

/** The next clicks on the canvas add marks of this kind, until `finishMotionMarks`. */
export function startMotionMarks(kind: MarkKind): void {
  const docId = useDocumentStore.getState().activeDocumentId;
  if (!docId) return;
  finishMotionMarks();
  updatePlan(docId, (plan) => ({ ...plan, show: { ...plan.show, [kind]: true } }));
  useMotionPlanStore.setState({ adding: { docId, kind, points: [] } });
}

export function addMarkPoint(x: number, y: number): void {
  const { adding } = useMotionPlanStore.getState();
  if (!adding) return;
  const point: Point = [Math.round(x), Math.round(y)];
  if (adding.kind !== 'poses') {
    useMotionPlanStore.setState({ adding: { ...adding, points: [...adding.points, point].slice(0, 256) } });
    return;
  }
  const frame = useDocumentStore.getState().animationTimeline?.currentFrame;
  updatePlan(adding.docId, (plan) => {
    const number = Math.min(999, Math.max(0, ...plan.poses.map((pose) => pose.number)) + 1);
    const pose: PoseMark = { x: point[0], y: point[1], number, ...(frame === undefined ? {} : { frame }) };
    return { ...plan, poses: [...plan.poses, pose].slice(-MAX_MARKS) };
  });
}

// A reopened file gets its old ID back, so a closed tab's marks must not wait for it.
useDocumentStore.subscribe(() => {
  const { plans, adding } = useMotionPlanStore.getState();
  const { documents, activeDocumentId } = useDocumentStore.getState();
  if (adding && adding.docId !== activeDocumentId) finishMotionMarks();
  for (const docId of Object.keys(plans)) if (!documents.some((d) => d.id === docId)) clearMotionPlan(docId);
});

export type Rgb = readonly [number, number, number];
export type ScreenPoint = { x: number; y: number };
/** What the marks are drawn with. Widths, radii and text are in the pixels of the target. */
export type MarkShape =
  | { type: 'line'; points: ScreenPoint[]; color: Rgb; width: number }
  | { type: 'circle'; at: ScreenPoint; radius: number; color: Rgb; filled: boolean }
  | { type: 'text'; at: ScreenPoint; text: string; color: Rgb };

/** Apart from each other and from the cyan and pink of the onion skin. */
export const MARK_COLORS: Record<MarkKind, Rgb> = {
  arcs: [234, 108, 0],
  ground: [21, 128, 61],
  spacing: [124, 58, 237],
  poses: [29, 78, 216],
};

/** A smooth curve through every point, as points close enough to draw straight between. */
function smooth(points: Point[]): Point[] {
  if (points.length < 3) return points;
  const out: Point[] = [points[0]];
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b, c, d] = [points[Math.max(0, i - 1)], points[i], points[i + 1], points[Math.min(points.length - 1, i + 2)]];
    // Close enough that no corner shows on a long arc at high zoom.
    const steps = Math.min(64, Math.max(12, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / 8)));
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const at = (axis: 0 | 1) =>
        0.5 * (2 * b[axis] + (c[axis] - a[axis]) * t + (2 * a[axis] - 5 * b[axis] + 4 * c[axis] - d[axis]) * t * t +
          (3 * b[axis] - a[axis] - 3 * c[axis] + d[axis]) * t * t * t);
      out.push([at(0), at(1)]);
    }
  }
  return out;
}

/** The unit vector along a-b, or along x when they are the same point. */
function direction(a: ScreenPoint, b: ScreenPoint): ScreenPoint {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  return length ? { x: (b.x - a.x) / length, y: (b.y - a.y) / length } : { x: 1, y: 0 };
}

/** The distances between neighbouring spacing positions, in document pixels. */
export const spacingDistances = (mark: PathMark): number[] =>
  mark.points.slice(1).map((p, i) => Math.round(Math.hypot(p[0] - mark.points[i][0], p[1] - mark.points[i][1])));

/**
 * The plan as shapes. `map` takes document pixels to the target, so widths and text stay the same
 * size at any zoom and text is never mirrored or turned.
 */
export function markShapes(plan: MotionPlan, frame: number | null, map: (x: number, y: number) => ScreenPoint): MarkShape[] {
  const shapes: MarkShape[] = [];
  const to = (p: Point) => map(p[0], p[1]);
  const label = (mark: PathMark, color: Rgb) => {
    if (!mark.label) return;
    const at = to(mark.points[0]);
    shapes.push({ type: 'text', at: { x: at.x, y: at.y - 14 }, text: mark.label, color });
  };

  if (plan.show.ground) {
    for (const mark of plan.ground) {
      shapes.push({ type: 'line', points: mark.points.map(to), color: MARK_COLORS.ground, width: 3 });
      label(mark, MARK_COLORS.ground);
    }
  }
  if (plan.show.arcs) {
    for (const mark of plan.arcs) {
      const color = MARK_COLORS.arcs;
      const points = smooth(mark.points).map(to);
      shapes.push({ type: 'line', points, color, width: 2 });
      const end = points[points.length - 1];
      const before = [...points].reverse().find((p) => Math.hypot(p.x - end.x, p.y - end.y) > 1) ?? points[0];
      const along = direction(before, end);
      const wing = (side: number) => ({
        x: end.x - 11 * along.x - side * 6 * along.y,
        y: end.y - 11 * along.y + side * 6 * along.x,
      });
      shapes.push({ type: 'line', points: [wing(1), end, wing(-1)], color, width: 2 });
      label(mark, color);
    }
  }
  if (plan.show.spacing) {
    for (const mark of plan.spacing) {
      const color = MARK_COLORS.spacing;
      const points = mark.points.map(to);
      shapes.push({ type: 'line', points, color, width: 1 });
      points.forEach((p, i) => {
        const along = direction(points[Math.max(0, i - 1)], points[Math.min(points.length - 1, i + 1)]);
        const across = (length: number) => ({ x: p.x - along.y * length, y: p.y + along.x * length });
        shapes.push({ type: 'line', points: [across(-8), across(8)], color, width: 2 });
      });
      spacingDistances(mark).forEach((distance, i) => {
        const along = direction(points[i], points[i + 1]);
        const at = {
          x: (points[i].x + points[i + 1].x) / 2 - along.y * 14,
          y: (points[i].y + points[i + 1].y) / 2 + along.x * 14,
        };
        shapes.push({ type: 'text', at, text: String(distance), color });
      });
      label(mark, color);
    }
  }
  if (plan.show.poses) {
    for (const pose of plan.poses) {
      const at = map(pose.x, pose.y);
      const now = frame !== null && pose.frame === frame;
      const color = MARK_COLORS.poses;
      shapes.push({ type: 'circle', at, radius: now ? 13 : 10, color, filled: now });
      shapes.push({ type: 'text', at, text: String(pose.number), color: now ? [255, 255, 255] : color });
    }
  }
  return shapes;
}

/** Draws the shapes into a picture for an agent, with a white rim so that they read on any ground. */
export function paintShapes(image: RgbaImage, shapes: MarkShape[]): void {
  const white: Rgb = [255, 255, 255];
  for (const shape of shapes) {
    if (shape.type === 'line') {
      for (const [color, width] of [[white, shape.width + 2], [shape.color, shape.width]] as const) {
        for (let i = 1; i < shape.points.length; i++) drawLine(image, shape.points[i - 1], shape.points[i], width, color);
      }
    } else if (shape.type === 'circle') {
      const { at, radius, color, filled } = shape;
      drawLine(image, at, at, radius * 2 + 2, white);
      drawLine(image, at, at, radius * 2, color);
      if (!filled) drawLine(image, at, at, radius * 2 - 4, white);
    } else if (/^[0-9-]+$/.test(shape.text)) {
      // The built-in font has digits but not the alphabet; the reply lists the labels in words.
      const { width, height } = textSize(shape.text);
      const x = shape.at.x - width / 2;
      const y = shape.at.y - height / 2;
      // White text sits on a filled circle; other text needs a white rim.
      if (!shape.color.every((c) => c === 255)) {
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) drawText(image, shape.text, x + dx, y + dy, white);
      }
      drawText(image, shape.text, x, y, shape.color);
    }
  }
}
