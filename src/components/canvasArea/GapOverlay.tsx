import { useLayoutEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { CameraTransformState } from '../../hooks/useCanvasNavigation';
import { useI18n } from '../../i18n';
import { cameraForArea } from '../../services/mcp/agentCamera';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { useGapStore } from '../../stores/useGapStore';
import { getShownCelIds, getTimelineCelIds } from '../../utils/animationEngine';
import { canvasToScreen } from '../../utils/canvasUtils';
import type { LineGap } from '../../utils/lineGaps';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';

/** Ring size on screen, the same at every zoom. */
const RING = 26;

/** The view of one opening: near enough for hard pixels, far enough to see where the two lines come from. */
export function cameraForGap(
  gap: LineGap,
  viewport: { width: number; height: number },
  doc: { width: number; height: number },
  current: CameraTransformState
): CameraTransformState {
  const side = Math.max(64, gap.width * 8, Math.min(viewport.width, viewport.height) / 8);
  const area = { x: gap.middle.x - side / 2, y: gap.middle.y - side / 2, width: side, height: side };
  return cameraForArea(area, viewport, doc, current);
}

/** Openings in the lines, marked over the canvas. It is never artwork and never takes pointer input over the drawing. */
export function GapOverlay({
  canvasProps: { navigation, dimensions, viewportRef, layers },
  livePan, liveZoom, liveRotation, liveFlipX, liveFlipY,
}: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const marks = useGapStore((s) => (docId ? s.marks[docId] : undefined));
  const timeline = useDocumentStore((s) => s.animationTimeline);
  const holder = useRef<HTMLDivElement>(null);

  // Marks of a drawing that is not on screen would point at another drawing's lines.
  const offScreen =
    Boolean(timeline && marks && getTimelineCelIds(timeline).includes(marks.layerId)) &&
    !getShownCelIds(timeline!, timeline!.currentFrame).includes(marks!.layerId);
  const layer = layers?.find((l) => l.id === marks?.layerId);
  const shown = Boolean(marks?.gaps.length && !offScreen && layer?.visible !== false);

  useLayoutEffect(() => {
    const node = holder.current;
    if (!node || !marks || !shown) return;
    const place = (camera: { pan: { x: number; y: number }; zoom: number; rotation: number; flipX?: boolean; flipY?: boolean }) => {
      marks.gaps.forEach(({ middle }, i) => {
        const at = canvasToScreen(
          middle.x + 0.5, middle.y + 0.5, camera.pan, camera.zoom, camera.rotation, dimensions, camera.flipX, camera.flipY
        );
        const ring = node.children[i] as HTMLElement;
        ring.style.transform = `translate(${at.x - RING / 2}px, ${at.y - RING / 2}px)`;
      });
    };
    place(navigation?.getCameraState() ?? { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
    return navigation?.subscribeCamera(place);
  }, [marks, shown, navigation, dimensions, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY]);

  if (!docId || !marks) return null;
  const store = useGapStore.getState();

  const goTo = (gap: LineGap | undefined) => {
    const viewport = viewportRef?.current;
    if (!gap || !viewport || !navigation?.setCameraLive) return;
    const size = { width: viewport.clientWidth, height: viewport.clientHeight };
    navigation.setCameraLive(cameraForGap(gap, size, dimensions, navigation.getCameraState()), true, 'programmatic');
  };

  const count = marks.gaps.length;
  const button = 'flex items-center gap-1 rounded-ui-sm px-1.5 py-1 text-[11px] text-white cursor-pointer hover:bg-white/15';
  return (
    <>
      {shown && (
        <div ref={holder} aria-hidden="true" data-testid="gap-marks"
          className="absolute inset-0 z-30 overflow-hidden pointer-events-none select-none">
          {marks.gaps.map((gap, i) => (
            <div key={i} className="absolute top-0 left-0 rounded-full"
              style={{
                width: RING,
                height: RING,
                border: `${i === marks.index ? 3 : 2}px solid ${gap.kind === 'leak' ? '#dc1e28' : '#1e64dc'}`,
                boxShadow: '0 0 0 1px #fff, inset 0 0 0 1px #fff',
              }}>
              <span className="absolute -top-3 left-full rounded-full px-1 text-[10px] leading-4 text-white"
                style={{ background: gap.kind === 'leak' ? '#dc1e28' : '#1e64dc' }}>
                {i + 1}
              </span>
            </div>
          ))}
        </div>
      )}
      <div data-native-occluder="true" onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-3 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1 rounded-ui-sm bg-black/70 px-1.5 py-0.5 text-[11px] text-white">
        <span role="status" className="px-1 whitespace-nowrap">
          {count === 0 ? t('No gaps found') : count === 1 ? t('1 gap') : t('{n} gaps', { n: count })}
        </span>
        {count > 0 && (
          <>
            <button type="button" className={button} aria-label={t('Previous gap')} title={t('Previous gap')}
              onClick={() => goTo(store.step(docId, -1))}>
              <ChevronLeft size={14} />
            </button>
            <button type="button" className={button} aria-label={t('Next gap')} title={t('Next gap')}
              onClick={() => goTo(store.step(docId, 1))}>
              <ChevronRight size={14} />
            </button>
          </>
        )}
        <button type="button" className={button} aria-label={t('Close gap marks')} title={t('Close gap marks')}
          onClick={() => store.clear(docId)}>
          <X size={14} />
        </button>
      </div>
    </>
  );
}
