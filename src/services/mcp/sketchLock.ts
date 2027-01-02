/**
 * Keeps a sketch layer safe from agent edits while the agent is colouring it.
 * Lives only in memory per document and binds agents only — the artist can always draw on it.
 */
import { isFolderLikeLayer, type LayerItem } from '../../types/editor';
import { getFolderDescendantIds } from '../../hooks/layerManager/layerTreeOps';
import { getCelSpanAtFrame, listAnimationTracks, MAIN_TRACK_ID, trackView } from '../../utils/animationEngine';
import type { McpEditorSnapshot } from './mcpToolKit';

const lockedByDoc = new Map<string, Set<string>>();

const DIRECT_LAYER_TOOLS = new Set([
  'draw_strokes',
  'draw_path',
  'draw_shape',
  'fill_area',
  'fill_polygon',
  'fill_enclosed',
  'regions_fill',
  'gradient_fill',
  'retouch_stroke',
  'region_edit',
  'layer_adjust',
  'layer_transform',
  'layer_warp',
  'liquify_stroke',
  'layer_clear',
  'layer_delete',
  'layer_rasterize',
  'raster_write',
  'ink_extract',
  'vector_draw',
  'vector_edit',
  'svg_import',
  'layer_style',
  'layer_mask',
  'layer_tone',
  'layer_color',
  'text_update',
  'adjustment_layer',
]);

// `ink_over` only reads its sketch (layerId); what it writes to is the target.
const TARGET_LAYER_TOOLS = new Set(['layer_copy_region', 'line_trace', 'ink_over']);

export function setSketchLock(docId: string, layerId: string, locked: boolean): void {
  if (locked) {
    let set = lockedByDoc.get(docId);
    if (!set) {
      set = new Set();
      lockedByDoc.set(docId, set);
    }
    set.add(layerId);
    return;
  }
  const set = lockedByDoc.get(docId);
  if (!set) return;
  set.delete(layerId);
  if (set.size === 0) lockedByDoc.delete(docId);
}

export function isSketchLocked(docId: string, layerId: string): boolean {
  return lockedByDoc.get(docId)?.has(layerId) ?? false;
}

export function getLockedSketches(docId: string): ReadonlySet<string> {
  return lockedByDoc.get(docId) ?? new Set();
}

export function clearSketchLocks(docId?: string): void {
  if (docId === undefined) lockedByDoc.clear();
  else lockedByDoc.delete(docId);
}

function refusalMessage(layer: LayerItem): string {
  return `"${layer.name}" is the sketch you are colouring, so nothing was changed. Paint on a layer below it. To change the lines on purpose, call sketch_lock with locked false first.`;
}

function findLockedInSubtree(snapshot: McpEditorSnapshot, locked: ReadonlySet<string>, layerId: unknown): LayerItem | null {
  if (typeof layerId !== 'string' || layerId.length === 0) return null;
  const layer = snapshot.layers.find((l) => l.id === layerId);
  if (!layer) return null;
  if (locked.has(layer.id)) return layer;
  if (isFolderLikeLayer(layer)) {
    const descendants = getFolderDescendantIds(snapshot.layers, layer.id);
    for (const id of descendants) {
      if (locked.has(id)) {
        const hit = snapshot.layers.find((l) => l.id === id);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function celAtFrame(snapshot: McpEditorSnapshot, frame: unknown, track: unknown): string | null {
  if (!snapshot.timeline || typeof frame !== 'number') return null;
  const trackId = typeof track === 'string' && track.length > 0 ? track : MAIN_TRACK_ID;
  const view = trackView(snapshot.timeline, trackId);
  const valid = new Set(snapshot.layers.map((l) => l.id));
  return getCelSpanAtFrame(view, frame, valid)?.layerId ?? null;
}

export function refuseSketchEdit(
  tool: string,
  args: Record<string, unknown>,
  snapshot: McpEditorSnapshot
): string | null {
  const locked = lockedByDoc.get(snapshot.docId);
  if (!locked || locked.size === 0) return null;

  if (DIRECT_LAYER_TOOLS.has(tool)) {
    const hit = findLockedInSubtree(snapshot, locked, args.layerId);
    return hit ? refusalMessage(hit) : null;
  }

  if (TARGET_LAYER_TOOLS.has(tool)) {
    const hit = findLockedInSubtree(snapshot, locked, args.targetLayerId);
    return hit ? refusalMessage(hit) : null;
  }

  if (tool === 'layer_update') {
    const changesLook = args.opacity !== undefined || args.blendMode !== undefined || args.clipped !== undefined;
    if (!changesLook) return null;
    const hit = findLockedInSubtree(snapshot, locked, args.layerId);
    return hit ? refusalMessage(hit) : null;
  }

  if (tool === 'layer_merge_down') {
    const direct = findLockedInSubtree(snapshot, locked, args.layerId);
    if (direct) return refusalMessage(direct);
    if (typeof args.layerId === 'string') {
      const idx = snapshot.layers.findIndex((l) => l.id === args.layerId);
      if (idx >= 0) {
        const below = snapshot.layers.slice(idx + 1).find((l) => l.type === 'raster');
        const hit = below ? findLockedInSubtree(snapshot, locked, below.id) : null;
        if (hit) return refusalMessage(hit);
      }
    }
    return null;
  }

  if (tool === 'layer_merge' || tool === 'comic_panels') {
    const hit = findLockedInSubtree(snapshot, locked, args.folderId);
    return hit ? refusalMessage(hit) : null;
  }

  // Taking a sketch off a frame, or showing it on another, leaves its lines alone.
  if ((tool === 'cel_delete' && args.keepDrawing === false) || tool === 'cel_import') {
    const celId = celAtFrame(snapshot, args.frame, args.track);
    const hit = findLockedInSubtree(snapshot, locked, celId);
    return hit ? refusalMessage(hit) : null;
  }

  if (tool === 'reference_place' && args.as === 'cel') {
    const celId = celAtFrame(snapshot, args.frame, args.track);
    const hit = findLockedInSubtree(snapshot, locked, celId);
    return hit ? refusalMessage(hit) : null;
  }

  if (tool === 'track_delete' && snapshot.timeline && typeof args.trackId === 'string') {
    const track = listAnimationTracks(snapshot.timeline).find((t) => t.id === args.trackId);
    if (track) {
      for (const celId of [...Object.values(track.cels), ...track.unassignedCels]) {
        const hit = findLockedInSubtree(snapshot, locked, celId);
        if (hit) return refusalMessage(hit);
      }
    }
  }

  return null;
}
