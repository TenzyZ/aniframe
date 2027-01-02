import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { getFolderDescendantIds } from '../../hooks/layerManager/layerTreeOps';
import { useI18n } from '../../i18n';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { clearLightPins, placeLightPin, setLightPin, useLightTableStore, type LightPin } from '../../stores/useLightTableStore';
import type { LayerItem } from '../../types/editor';
import { canvasToScreen } from '../../utils/canvasUtils';
import { flattenNativeDocument, type NativeFlattenedImage } from '../../utils/nativeEngineBridge';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';
import { useLiveCamera } from './MotionPlanOverlay';

/** The most pixels on a side a pinned drawing is shown with. */
const DRAWING_SIZE = 2048;

/** Only this drawing: its layer, what is inside it, and the folders around it. */
function onlyDrawing(layers: LayerItem[], layerId: string): Record<string, boolean> {
  const shown = new Set([layerId, ...getFolderDescendantIds(layers, layerId).filter((id) => layers.find((l) => l.id === id)?.visible)]);
  for (let id = layers.find((l) => l.id === layerId)?.parentId; id; id = layers.find((l) => l.id === id)?.parentId) shown.add(id);
  return Object.fromEntries(layers.map((l) => [l.id, shown.has(l.id)]));
}

/** The pinned drawings, translucent over the canvas. They never take pointer input; only their controls do. */
export function LightTableOverlay(props: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const { dimensions, layers } = props.canvasProps;
  const docId = useDocumentStore((s) => s.activeDocumentId);
  const frame = useDocumentStore((s) => s.animationTimeline?.currentFrame);
  const pins = useLightTableStore((s) => (docId ? s.pins[docId] : undefined));
  const camera = useLiveCamera(props);
  const [images, setImages] = useState<Record<string, NativeFlattenedImage>>({});
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const pinned = pins?.map((pin) => pin.layerId).join('\n') ?? '';

  // Read again on another frame too, where the artist may have changed a pinned drawing.
  useEffect(() => {
    if (!docId || !pinned) return;
    let current = true;
    const maxDim = Math.min(DRAWING_SIZE, Math.max(dimensions.width, dimensions.height));
    void Promise.all(
      pinned.split('\n').map(async (id) => {
        const celVisibilityOverrides = onlyDrawing(layersRef.current, id);
        return [id, await flattenNativeDocument(docId, { maxDim, fillWhiteBackground: false, celVisibilityOverrides })] as const;
      })
    ).then((loaded) => {
      if (current) setImages(Object.fromEntries(loaded.filter((entry): entry is [string, NativeFlattenedImage] => entry[1] !== null)));
    });
    return () => {
      current = false;
    };
  }, [docId, pinned, frame, dimensions.width, dimensions.height]);

  // A pin whose layer is gone waits, unseen, for an undo to bring it back.
  const present = pins?.filter((pin) => layers.some((l) => l.id === pin.layerId)) ?? [];
  if (!docId || present.length === 0) return null;

  const matrix = (pin: LightPin, imageWidth: number) => {
    const place = placeLightPin(pin, dimensions.width, dimensions.height);
    const size = dimensions.width / imageWidth;
    const at = (x: number, y: number) => {
      const p = place.at(x * size, y * size);
      return canvasToScreen(p.x, p.y, camera.pan, camera.zoom, camera.rotation, dimensions, camera.flipX, camera.flipY);
    };
    const [origin, right, down] = [at(0, 0), at(1, 0), at(0, 1)];
    return `matrix(${right.x - origin.x}, ${right.y - origin.y}, ${down.x - origin.x}, ${down.y - origin.y}, ${origin.x}, ${origin.y})`;
  };

  const button = 'flex items-center gap-1 rounded-ui-sm bg-black/70 px-2 py-1 text-[11px] text-white cursor-pointer';
  const number = (pin: LightPin, key: 'offsetX' | 'offsetY' | 'rotation', label: string) => (
    <label className="flex items-center gap-0.5">
      {label}
      <input type="number" data-testid={`light-table-${key}`} value={pin[key]}
        className="w-14 rounded-ui-xs bg-white/15 px-1 text-right"
        onChange={(e) => {
          // A field holding only "-" reads as empty, which must not count as 0.
          const value = e.target.valueAsNumber;
          if (Number.isFinite(value)) setLightPin(docId, pin.layerId, { [key]: value });
        }} />
    </label>
  );

  return (
    <>
      {present.map((pin) => images[pin.layerId] && (
        <PinnedDrawing key={pin.layerId} image={images[pin.layerId]} opacity={pin.opacity}
          transform={matrix(pin, images[pin.layerId].width)} />
      ))}
      <div data-native-occluder="true" data-testid="light-table" onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-3 left-3 z-40 flex flex-col items-start gap-1">
        {present.map((pin) => (
          <div key={pin.layerId} className="flex flex-wrap items-center gap-1.5 rounded-ui-sm bg-black/70 px-2 py-1 text-[11px] text-white">
            <span className="max-w-28 truncate">{layers.find((l) => l.id === pin.layerId)?.name}</span>
            <input type="range" data-testid="light-table-opacity" aria-label={t('Opacity')} min={5} max={100}
              value={Math.round(pin.opacity * 100)} className="w-16"
              onChange={(e) => setLightPin(docId, pin.layerId, { opacity: Number(e.target.value) / 100 })} />
            {number(pin, 'offsetX', 'X')}
            {number(pin, 'offsetY', 'Y')}
            {number(pin, 'rotation', '°')}
            <button type="button" data-testid="light-table-remove" aria-label={t('Remove from light table')}
              title={t('Remove from light table')} className="cursor-pointer" onClick={() => clearLightPins(docId, pin.layerId)}>
              <X size={12} />
            </button>
          </div>
        ))}
        <button type="button" data-testid="light-table-clear" className={button} onClick={() => clearLightPins(docId)}>
          <X size={12} />
          {t('Clear light table')}
        </button>
      </div>
    </>
  );
}

function PinnedDrawing({ image, opacity, transform }: { image: NativeFlattenedImage; opacity: number; transform: string }) {
  const picture = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const node = picture.current;
    if (!node) return;
    node.width = image.width;
    node.height = image.height;
    node.getContext('2d')?.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
  }, [image]);
  return (
    <canvas ref={picture} aria-hidden="true" data-testid="light-table-drawing"
      className="absolute top-0 left-0 z-30 origin-top-left pointer-events-none select-none"
      style={{ opacity, transform }} />
  );
}
