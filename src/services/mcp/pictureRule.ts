/**
 * The rule against copying pictures into the artwork. An agent may look at a picture and draw from
 * it. Every call, batch steps included, passes here before its tool runs.
 */
import { getFolderDescendantIds } from '../../hooks/layerManager/layerTreeOps';
import type { LayerItem } from '../../types/editor';
import { getCelSpanAtFrame, listAnimationTracks, MAIN_TRACK_ID, trackView } from '../../utils/animationEngine';
import type { DispatchOptions, McpEditorSnapshot } from './mcpToolKit';

export const PICTURE_COPY_REFUSED =
  "Copying a picture into the drawing is not allowed, so nothing was changed. Look at it with reference_view, or lay it over the canvas with reference_place as guide, then draw it yourself with draw_strokes. Only the artist can allow it, in Aniframe's robot button.";

function layerById(snapshot: McpEditorSnapshot, id: unknown): LayerItem | undefined {
  return typeof id === 'string' ? snapshot.layers.find((l) => l.id === id) : undefined;
}

function hasPictureInTree(snapshot: McpEditorSnapshot, rootId: unknown): boolean {
  const root = layerById(snapshot, rootId);
  if (!root) return false;
  if (root.isPicture) return true;
  const descendants = new Set(getFolderDescendantIds(snapshot.layers, root.id));
  return snapshot.layers.some((l) => descendants.has(l.id) && Boolean(l.isPicture));
}

function isEffectivelyVisible(snapshot: McpEditorSnapshot, layer: LayerItem): boolean {
  const seen = new Set<string>();
  let current: LayerItem | undefined = layer;
  while (current && !seen.has(current.id)) {
    if (!current.visible) return false;
    seen.add(current.id);
    current = current.parentId ? snapshot.layers.find((l) => l.id === current!.parentId) : undefined;
  }
  return true;
}

function isPictureCel(snapshot: McpEditorSnapshot, args: Record<string, unknown>): boolean {
  const timeline = snapshot.timeline;
  if (!timeline || typeof args.frame !== 'number') return false;
  const trackId = (typeof args.track === 'string' ? args.track : undefined) ?? MAIN_TRACK_ID;
  if (!listAnimationTracks(timeline).some((t) => t.id === trackId)) return false;
  const valid = new Set(snapshot.layers.map((l) => l.id));
  const span = getCelSpanAtFrame(trackView(timeline, trackId), args.frame, valid);
  return Boolean(span && hasPictureInTree(snapshot, span.layerId));
}

/** Why the call would copy a picture into the drawing, or null when it would not. */
export function refusePictureCopy(
  tool: string,
  args: Record<string, unknown>,
  snapshot: McpEditorSnapshot,
  options: DispatchOptions
): string | null {
  if (options.pictures === true) return null;

  switch (tool) {
    case 'image_import':
    case 'cel_import':
      return PICTURE_COPY_REFUSED;
    case 'reference_place':
      return args.as === 'layer' || args.as === 'cel' ? PICTURE_COPY_REFUSED : null;
    case 'raster_write':
      return args.data !== undefined ? PICTURE_COPY_REFUSED : null;
    case 'svg_import':
      return args.path !== undefined ? PICTURE_COPY_REFUSED : null;
    case 'line_trace':
      return args.reference !== undefined || layerById(snapshot, args.layerId)?.isPicture
        ? PICTURE_COPY_REFUSED
        : null;
    case 'ink_extract':
    case 'ink_over':
    case 'layer_copy_region':
      return layerById(snapshot, args.layerId)?.isPicture ? PICTURE_COPY_REFUSED : null;
    case 'layer_duplicate':
      return hasPictureInTree(snapshot, args.layerId) ? PICTURE_COPY_REFUSED : null;
    case 'layer_merge_down': {
      const layer = layerById(snapshot, args.layerId);
      if (!layer) return null;
      if (layer.isPicture) return PICTURE_COPY_REFUSED;
      // Mirror mcpDispatcher's merge-down target: first raster layer below in the stack.
      const below = snapshot.layers.slice(snapshot.layers.indexOf(layer) + 1).find((l) => l.type === 'raster');
      return below?.isPicture ? PICTURE_COPY_REFUSED : null;
    }
    case 'layer_merge':
      if (args.visible === true) {
        return snapshot.layers.some((l) => l.isPicture && isEffectivelyVisible(snapshot, l))
          ? PICTURE_COPY_REFUSED
          : null;
      }
      return hasPictureInTree(snapshot, args.folderId) ? PICTURE_COPY_REFUSED : null;
    case 'region_edit':
      return args.action === 'move_to_new_layer' && layerById(snapshot, args.layerId)?.isPicture
        ? PICTURE_COPY_REFUSED
        : null;
    case 'cel_duplicate':
      return isPictureCel(snapshot, args) ? PICTURE_COPY_REFUSED : null;
    default:
      return null;
  }
}
