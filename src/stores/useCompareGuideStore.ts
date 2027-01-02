/**
 * The proportion guide: another picture of the same character laid over the drawing, aligned from
 * skull top to chin. View state, not a layer, so it is never saved, flattened or exported.
 */
import type { Rgba } from '../utils/pixelPatch';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';
import type { MarkShape, Point, Rgb, ScreenPoint } from './useMotionPlanStore';

export interface HeadMarks {
  top: Point;
  chin: Point;
  eyes?: Point;
  jawLeft?: Point;
  jawRight?: Point;
}

export interface CompareGuide {
  /** Tinted, ready to show. */
  image: Rgba;
  /** Pixels of `image` in one unit of the source marks. */
  pixelsPerUnit: number;
  /** In the pixels of the picture compared with. */
  source: HeadMarks;
  /** In document pixels. */
  target: HeadMarks;
  offset: { x: number; y: number };
  opacity: number;
  lines: boolean;
  visible: boolean;
  /** The picture came from the References panel, which the artist shares separately. */
  fromReferences?: boolean;
}

export const SOURCE_COLOR: Rgb = [37, 99, 235];
export const TARGET_COLOR: Rgb = [220, 38, 38];

export const useCompareGuideStore = createStore<{ guides: Record<string, CompareGuide> }>(() => ({
  /** By document ID, until that tab closes. */
  guides: {},
}));

export function setCompareGuide(docId: string, guide: CompareGuide): void {
  useCompareGuideStore.setState((s) => ({ guides: { ...s.guides, [docId]: guide } }));
}

export function removeCompareGuide(docId = useDocumentStore.getState().activeDocumentId): void {
  if (!docId) return;
  useCompareGuideStore.setState((s) => {
    const { [docId]: _removed, ...guides } = s.guides;
    return { guides };
  });
}

// A reopened file gets its old ID back, so a closed tab's guide must not wait for it.
useDocumentStore.subscribe(() => {
  const open = useDocumentStore.getState().documents;
  for (const docId of Object.keys(useCompareGuideStore.getState().guides)) {
    if (!open.some((d) => d.id === docId)) removeCompareGuide(docId);
  }
});

/** The picture in one colour. White drops out, so a drawing on white paper does not wash the canvas. */
export function tintPicture({ width, height, rgba }: Rgba): Rgba {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const light = (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) / 255;
    out.set(SOURCE_COLOR, i);
    out[i + 3] = rgba[i + 3] * (1 - light ** 3);
  }
  return { width, height, rgba: out };
}

const span = (marks: HeadMarks) => ({ x: marks.chin[0] - marks.top[0], y: marks.chin[1] - marks.top[1] });

/**
 * Moves, scales and turns the source so that its skull top and chin land on the drawing's. No
 * stretch, so what differs in the proportions stays different.
 */
export function alignment({ source, target, offset }: Pick<CompareGuide, 'source' | 'target' | 'offset'>) {
  const from = span(source);
  const to = span(target);
  const scale = Math.hypot(to.x, to.y) / Math.hypot(from.x, from.y);
  const turn = Math.atan2(to.y, to.x) - Math.atan2(from.y, from.x);
  const cos = Math.cos(turn) * scale;
  const sin = Math.sin(turn) * scale;
  const origin = { x: target.top[0] + offset.x, y: target.top[1] + offset.y };
  return {
    scale,
    degrees: (Math.atan2(Math.sin(turn), Math.cos(turn)) * 180) / Math.PI,
    /** Source units to document pixels. */
    toDocument(x: number, y: number): ScreenPoint {
      const dx = x - source.top[0];
      const dy = y - source.top[1];
      return { x: origin.x + dx * cos - dy * sin, y: origin.y + dx * sin + dy * cos };
    },
    /** Document pixels to source units. */
    toSource(x: number, y: number): ScreenPoint {
      const dx = x - origin.x;
      const dy = y - origin.y;
      const square = scale * scale;
      return { x: source.top[0] + (dx * cos + dy * sin) / square, y: source.top[1] + (dy * cos - dx * sin) / square };
    },
  };
}

/** Eye height as a share of the head, top to chin, and jaw width against that height, in percent. */
export function proportions(marks: HeadMarks): { eyeHeight?: number; jawWidth?: number } {
  const axis = span(marks);
  const height = Math.hypot(axis.x, axis.y);
  const round = (value: number) => Math.round(value * 1000) / 10;
  return {
    ...(marks.eyes
      ? { eyeHeight: round(((marks.eyes[0] - marks.top[0]) * axis.x + (marks.eyes[1] - marks.top[1]) * axis.y) / height ** 2) }
      : {}),
    ...(marks.jawLeft && marks.jawRight
      ? { jawWidth: round(Math.hypot(marks.jawRight[0] - marks.jawLeft[0], marks.jawRight[1] - marks.jawLeft[1]) / height) }
      : {}),
  };
}

/** The lines for skull top, eye height, jaw width and chin of one head, in document pixels. */
function headLines(marks: HeadMarks): ScreenPoint[][] {
  const axis = span(marks);
  const height = Math.hypot(axis.x, axis.y);
  const along = { x: axis.x / height, y: axis.y / height };
  const jaw = marks.jawLeft && marks.jawRight
    ? Math.hypot(marks.jawRight[0] - marks.jawLeft[0], marks.jawRight[1] - marks.jawLeft[1])
    : 0;
  const half = Math.max(jaw * 0.65, height * 0.4);
  const level = (p: Point): ScreenPoint[] => {
    const down = (p[0] - marks.top[0]) * along.x + (p[1] - marks.top[1]) * along.y;
    const at = { x: marks.top[0] + along.x * down, y: marks.top[1] + along.y * down };
    return [
      { x: at.x - along.y * half, y: at.y + along.x * half },
      { x: at.x + along.y * half, y: at.y - along.x * half },
    ];
  };
  const lines = [level(marks.top), level(marks.chin)];
  if (marks.eyes) lines.push(level(marks.eyes));
  if (marks.jawLeft && marks.jawRight) {
    lines.push([marks.jawLeft, marks.jawRight].map(([x, y]) => ({ x, y })));
  }
  return lines;
}

/** The lines of both heads. `map` takes document pixels to the target. */
export function guideShapes(guide: CompareGuide, map: (x: number, y: number) => ScreenPoint): MarkShape[] {
  if (!guide.lines) return [];
  const { toDocument } = alignment(guide);
  const carried = (p?: Point): Point | undefined => {
    if (!p) return undefined;
    const q = toDocument(p[0], p[1]);
    return [q.x, q.y];
  };
  const source: HeadMarks = {
    top: carried(guide.source.top)!,
    chin: carried(guide.source.chin)!,
    eyes: carried(guide.source.eyes),
    jawLeft: carried(guide.source.jawLeft),
    jawRight: carried(guide.source.jawRight),
  };
  return [[source, SOURCE_COLOR] as const, [guide.target, TARGET_COLOR] as const].flatMap(([marks, color]) =>
    headLines(marks).map((line): MarkShape => ({ type: 'line', points: line.map((p) => map(p.x, p.y)), color, width: 1.5 }))
  );
}

/** The CSS matrix that lays the source picture on the screen; `map` takes document pixels there. */
export function pictureMatrix(guide: CompareGuide, map: (x: number, y: number) => ScreenPoint): number[] {
  const { toDocument } = alignment(guide);
  const at = (u: number, v: number) => {
    const p = toDocument(u / guide.pixelsPerUnit, v / guide.pixelsPerUnit);
    return map(p.x, p.y);
  };
  const origin = at(0, 0);
  const right = at(1, 0);
  const down = at(0, 1);
  return [right.x - origin.x, right.y - origin.y, down.x - origin.x, down.y - origin.y, origin.x, origin.y];
}
