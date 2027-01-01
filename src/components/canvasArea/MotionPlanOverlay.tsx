import { useEffect, useLayoutEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { isImeComposing, useI18n } from '../../i18n';
import { useDocumentStore } from '../../stores/useDocumentStore';
import {
  MARK_COLORS,
  MARK_KINDS,
  addMarkPoint,
  clearMotionPlan,
  emptyPlan,
  finishMotionMarks,
  markShapes,
  startMotionMarks,
  updatePlan,
  useMotionPlanStore,
  type MarkShape,
  type Rgb,
} from '../../stores/useMotionPlanStore';
import { canvasToScreen, screenToCanvas } from '../../utils/canvasUtils';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';

type OverlayProps = Omit<CanvasArtboardOverlaysProps, 'artboardRef'>;

export interface Camera {
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
}

/** The canvas view as it moves, for overlays drawn in screen pixels. */
export function useLiveCamera({ canvasProps: { navigation }, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY }: OverlayProps): Camera {
  const [camera, setCamera] = useState<Camera>({ pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
  useLayoutEffect(() => {
    // A copy, because the view may change the same object in place.
    const show = (next: Camera) => setCamera({ ...next, pan: { ...next.pan } });
    show(navigation?.getCameraState() ?? { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
    return navigation?.subscribeCamera(show);
  }, [navigation, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY]);
  return camera;
}

const css = (color: Rgb) => `rgb(${color.join(',')})`;

/** Shapes in screen pixels, each on a white rim. */
export function MarkSvg({ shapes, testId }: { shapes: MarkShape[]; testId: string }) {
  const path = (points: Array<{ x: number; y: number }>) => points.map((p) => `${p.x},${p.y}`).join(' ');
  return (
    <svg aria-hidden="true" data-testid={testId} className="absolute inset-0 w-full h-full overflow-visible pointer-events-none select-none z-30">
      {shapes.map((shape, i) => {
        if (shape.type === 'line') {
          return (
            <g key={i} fill="none" strokeLinecap="round" strokeLinejoin="round">
              <polyline points={path(shape.points)} stroke="white" strokeWidth={shape.width + 2} />
              <polyline points={path(shape.points)} stroke={css(shape.color)} strokeWidth={shape.width} />
            </g>
          );
        }
        if (shape.type === 'circle') {
          return (
            <circle key={i} cx={shape.at.x} cy={shape.at.y} r={shape.radius} strokeWidth={2}
              fill={shape.filled ? css(shape.color) : 'white'} stroke={shape.filled ? 'white' : css(shape.color)} />
          );
        }
        const light = shape.color.every((c) => c === 255);
        return (
          <text key={i} x={shape.at.x} y={shape.at.y} textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700}
            fill={css(shape.color)} stroke={light ? 'none' : 'white'} strokeWidth={3} paintOrder="stroke">
            {shape.text}
          </text>
        );
      })}
    </svg>
  );
}

/** Motion planning marks, drawn over the canvas. It is never artwork and takes pointer input only while the artist adds marks. */
export function MotionPlanOverlay(props: OverlayProps) {
  const { t } = useI18n();
  const { dimensions } = props.canvasProps;
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const frame = useDocumentStore((s) => s.animationTimeline?.currentFrame ?? null);
  const plan = useMotionPlanStore((s) => (docId ? s.plans[docId] : undefined));
  const adding = useMotionPlanStore((s) => (s.adding && s.adding.docId === docId ? s.adding : null));
  const camera = useLiveCamera(props);
  const isAdding = adding !== null;

  useEffect(() => {
    if (!isAdding) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.key !== 'Enter') || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      finishMotionMarks();
    };
    // The pen can draw straight into the engine; this holds it off while clicks place marks.
    const root = typeof document === 'undefined' ? null : document.documentElement;
    root?.setAttribute('data-workspace-interacting', 'true');
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      root?.removeAttribute('data-workspace-interacting');
    };
  }, [isAdding]);

  if (!docId || (!plan && !adding)) return null;
  const shown = plan ?? emptyPlan();
  const map = (x: number, y: number) =>
    canvasToScreen(x, y, camera.pan, camera.zoom, camera.rotation, dimensions, camera.flipX, camera.flipY);
  const shapes = markShapes(shown, frame, map);
  if (adding && adding.points.length > 0) {
    const points = adding.points.map((p) => map(p[0], p[1]));
    shapes.push({ type: 'line', points, color: MARK_COLORS[adding.kind], width: 2 });
    points.forEach((at) => shapes.push({ type: 'circle', at, radius: 3, color: MARK_COLORS[adding.kind], filled: true }));
  }

  const names = { arcs: t('Arcs'), ground: t('Ground'), spacing: t('Spacing'), poses: t('Poses') };
  const button = 'flex items-center gap-1 rounded-ui-sm px-2 py-1 text-[11px] text-white cursor-pointer';
  return (
    <>
      <MarkSvg shapes={shapes} testId="motion-plan" />
      {adding && (
        <div data-testid="motion-plan-capture" className="absolute inset-0 z-30 cursor-crosshair touch-none"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.button !== 0) return;
            const point = screenToCanvas(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), camera.pan, camera.zoom,
              camera.rotation, dimensions, camera.flipX, camera.flipY);
            addMarkPoint(point.x, point.y);
          }} />
      )}
      <div data-native-occluder="true" onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-12 left-3 z-40 flex flex-wrap gap-1">
        {MARK_KINDS.map((kind) => (
          <button key={kind} type="button" data-testid={`motion-plan-${kind}`}
            aria-pressed={adding ? adding.kind === kind : shown.show[kind]}
            className={`${button} ${(adding ? adding.kind === kind : shown.show[kind]) ? 'bg-black/70' : 'bg-black/35 line-through'}`}
            onClick={() => adding
              ? startMotionMarks(kind)
              : updatePlan(docId, (p) => ({ ...p, show: { ...p.show, [kind]: !p.show[kind] } }))}>
            <span className="inline-block w-2 h-2 rounded-full" style={{ background: css(MARK_COLORS[kind]) }} />
            {names[kind]}
          </button>
        ))}
        <button type="button" data-testid="motion-plan-add" className={`${button} bg-black/70`}
          onClick={() => (adding ? finishMotionMarks() : startMotionMarks('arcs'))}>
          {!adding && <Plus size={12} />}
          {adding ? t('Done') : t('Add marks')}
        </button>
        <button type="button" data-testid="motion-plan-remove" className={`${button} bg-black/70`} onClick={() => clearMotionPlan(docId)}>
          <X size={12} />
          {t('Remove marks')}
        </button>
      </div>
    </>
  );
}
