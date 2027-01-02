import { useLayoutEffect, useRef } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  guideShapes,
  pictureMatrix,
  removeCompareGuide,
  setCompareGuide,
  useCompareGuideStore,
} from '../../stores/useCompareGuideStore';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { canvasToScreen } from '../../utils/canvasUtils';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';
import { MarkSvg, useLiveCamera } from './MotionPlanOverlay';

/** The proportion guide, drawn over the canvas. It is never artwork and never takes pointer input over the drawing. */
export function CompareOverlay(props: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const { dimensions } = props.canvasProps;
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const guide = useCompareGuideStore((s) => (docId ? s.guides[docId] : undefined));
  const camera = useLiveCamera(props);
  const picture = useRef<HTMLCanvasElement>(null);
  const image = guide?.visible ? guide.image : undefined;

  useLayoutEffect(() => {
    const node = picture.current;
    if (!node || !image) return;
    node.width = image.width;
    node.height = image.height;
    node.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(image.rgba), image.width, image.height), 0, 0);
  }, [image]);

  if (!docId || !guide) return null;
  const map = (x: number, y: number) =>
    canvasToScreen(x, y, camera.pan, camera.zoom, camera.rotation, dimensions, camera.flipX, camera.flipY);
  const button = 'flex items-center gap-1 rounded-ui-sm bg-black/70 px-2 py-1 text-[11px] text-white cursor-pointer';
  return (
    <>
      {guide.visible && (
        <>
          <canvas ref={picture} aria-hidden="true" data-testid="compare-picture"
            className="absolute top-0 left-0 z-30 origin-top-left pointer-events-none select-none"
            style={{ opacity: guide.opacity, transform: `matrix(${pictureMatrix(guide, map).join(', ')})` }} />
          <MarkSvg shapes={guideShapes(guide, map)} testId="compare-lines" />
        </>
      )}
      <div data-native-occluder="true" onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-[5.25rem] left-3 z-40 flex flex-wrap items-center gap-1">
        <button type="button" data-testid="compare-visible" className={button}
          onClick={() => setCompareGuide(docId, { ...guide, visible: !guide.visible })}>
          {guide.visible ? <EyeOff size={12} /> : <Eye size={12} />}
          {guide.visible ? t('Hide comparison') : t('Show comparison')}
        </button>
        <label className={button}>
          {t('Opacity')}
          <input type="range" data-testid="compare-opacity" min={5} max={100} value={Math.round(guide.opacity * 100)}
            className="w-20"
            onChange={(e) => setCompareGuide(docId, { ...guide, opacity: Number(e.target.value) / 100 })} />
        </label>
        <button type="button" data-testid="compare-lines-toggle" aria-pressed={guide.lines}
          className={`${button} ${guide.lines ? '' : 'line-through'}`}
          onClick={() => setCompareGuide(docId, { ...guide, lines: !guide.lines })}>
          {t('Lines')}
        </button>
        <button type="button" data-testid="compare-remove" className={button} onClick={() => removeCompareGuide(docId)}>
          <X size={12} />
          {t('Remove comparison')}
        </button>
      </div>
    </>
  );
}
