/** What `canvas_state` tells an agent about the open document. */
import type { AnimationTimeline, LayerItem } from '../../types/editor';
import { getCelSpans, getUnassignedCelIds, listAnimationTracks, trackView } from '../../utils/animationEngine';
import { panelBounds } from '../../utils/panelBounds';
import { MCP_LIMITS } from './mcpSchema';
import {
  isBackgroundLayer,
  isCel,
  isHiddenCel,
  isLockedWithAncestors,
  trackName,
  type McpEditorAdapter,
  type McpEditorSnapshot,
} from './mcpToolKit';

export function describeTimeline(snapshot: McpEditorSnapshot) {
  const tl = snapshot.timeline;
  if (!tl) return null;
  const valid = new Set(snapshot.layers.map((l) => l.id));
  const cels = (view: AnimationTimeline) =>
    getCelSpans(view, valid).map((s) => ({ layerId: s.layerId, startFrame: s.startFrame, duration: s.duration }));
  const unassigned = (ids: string[]) => ids.filter((id) => valid.has(id));
  const mainUnassigned = unassigned(tl.unassignedCels ?? []);
  return {
    fps: tl.fps,
    totalFrames: tl.totalFrames,
    currentFrame: tl.currentFrame,
    frameIndexing: 'zero-based',
    loop: tl.loop !== false,
    // With one track its cels stand alone; with more, each track lists its own.
    ...(tl.tracks
      ? {
          tracks: listAnimationTracks(tl).map((track) => {
            const trackUnassigned = unassigned(track.unassignedCels);
            return {
              id: track.id,
              name: trackName(track),
              visible: !track.hidden,
              cels: cels(trackView(tl, track.id)),
              ...(trackUnassigned.length > 0 ? { unassignedDrawings: trackUnassigned } : {}),
            };
          }),
        }
      : {
          cels: cels(tl),
          ...(mainUnassigned.length > 0 ? { unassignedDrawings: mainUnassigned } : {}),
        }),
    onionSkin: {
      enabled: tl.onionSkin.enabled,
      previousFrames: tl.onionSkin.prevFrames,
      nextFrames: tl.onionSkin.nextFrames,
    },
  };
}

/** In how many places each drawing of the animation is shown: 0 for one that is on no frame. */
function celUses({ timeline, layers }: McpEditorSnapshot): Map<string, number> {
  const uses = new Map<string, number>();
  if (!timeline) return uses;
  const valid = new Set(layers.map((l) => l.id));
  for (const id of getUnassignedCelIds(timeline, valid)) uses.set(id, 0);
  for (const track of listAnimationTracks(timeline)) {
    for (const { layerId } of getCelSpans(trackView(timeline, track.id), valid)) uses.set(layerId, (uses.get(layerId) ?? 0) + 1);
  }
  return uses;
}

/** What only some layers have. A layer without it gets no field for it. */
function describeExtras(snapshot: McpEditorSnapshot, l: LayerItem, uses: ReadonlyMap<string, number>) {
  const styles = Object.entries(l.styles ?? {}).filter(([, style]) => style?.enabled).map(([name]) => name);
  const exposures = uses.get(l.id);
  return {
    ...(l.hasMask ? { hasMask: true, maskEnabled: l.maskEnabled !== false } : {}),
    ...(l.toneEnabled || l.isToneLayer ? { tone: true } : {}),
    ...(styles.length > 0 ? { styles } : {}),
    ...(l.adjustmentData ? { adjustment: l.adjustmentData.type } : {}),
    ...(l.textData ? { text: l.textData.text.slice(0, 80) } : {}),
    ...(l.comicFrames ? { panels: l.comicFrames.map((f) => panelBounds(f.polygon)) } : {}),
    ...(l.isReference ? { isReference: true } : {}),
    ...(l.isPicture ? { isPicture: true } : {}),
    ...(isCel(snapshot, l.id) ? { isCel: true } : {}),
    ...(exposures === 0 ? { unassigned: true } : {}),
    ...(exposures !== undefined && exposures >= 2 ? { exposures } : {}),
  };
}

/**
 * One answer's worth of layers, in stacking order. The active layer, the cel on screen, everything
 * that is not a cel and then the cels by how near the playhead they are come first, so scenery and
 * paper are never cut off by a long animation. `from` continues where an earlier answer stopped.
 */
function pageLayers(snapshot: McpEditorSnapshot, from: number) {
  const timeline = snapshot.timeline;
  const distance = new Map<string, number>();
  for (const [frame, id] of (timeline ? listAnimationTracks(timeline) : []).flatMap((track) => Object.entries(track.cels))) {
    const away = Math.abs(Number(frame) - timeline!.currentFrame);
    distance.set(id, Math.min(away, distance.get(id) ?? away));
  }
  const rank = ({ id }: LayerItem) => {
    const away = id === snapshot.activeLayerId ? 0 : distance.get(id);
    return away === undefined ? 1 : away === 0 ? 0 : 1 + away;
  };
  const page = new Set([...snapshot.layers].sort((a, b) => rank(a) - rank(b)).slice(from, from + MCP_LIMITS.maxLayersListed));
  const next = from + page.size;
  return { listed: snapshot.layers.filter((l) => page.has(l)), next, left: snapshot.layers.length - next };
}

export type StateDetail = 'short' | 'full';

/** What an omitted field in short `canvas_state` means. */
const STATE_DEFAULTS = {
  visible: true,
  locked: false,
  opacity: 1,
  blendMode: 'normal',
  alphaLocked: false,
  clipped: false,
  isBackground: false,
  parentId: null,
  layersTruncated: false,
  busy: null,
} as const;

type Uses = ReadonlyMap<string, number>;

function describeLayerFull(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, l: LayerItem, uses: Uses) {
  const hiddenCel = isHiddenCel(snapshot, l.id);
  return {
    id: l.id,
    name: l.name,
    type: l.type,
    parentId: l.parentId ?? null,
    visible: l.visible && !hiddenCel && adapter.isLayerEffectivelyVisible(l.id),
    locked: isLockedWithAncestors(snapshot, l),
    opacity: l.opacity,
    blendMode: l.blendMode,
    alphaLocked: Boolean(l.alphaLocked),
    clipped: Boolean(l.clipped),
    isBackground: isBackgroundLayer(l),
    ...describeExtras(snapshot, l, uses),
  };
}

function describeLayerShort(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, l: LayerItem, uses: Uses) {
  const hiddenCel = isHiddenCel(snapshot, l.id);
  const visible = l.visible && !hiddenCel && adapter.isLayerEffectivelyVisible(l.id);
  const locked = isLockedWithAncestors(snapshot, l);
  const alphaLocked = Boolean(l.alphaLocked);
  const clipped = Boolean(l.clipped);
  const isBackground = isBackgroundLayer(l);
  return {
    id: l.id,
    name: l.name,
    type: l.type,
    ...(l.parentId != null ? { parentId: l.parentId } : {}),
    ...(!visible ? { visible: false } : {}),
    ...(locked ? { locked: true } : {}),
    ...(l.opacity !== 1 ? { opacity: l.opacity } : {}),
    ...(l.blendMode !== 'normal' ? { blendMode: l.blendMode } : {}),
    ...(alphaLocked ? { alphaLocked: true } : {}),
    ...(clipped ? { clipped: true } : {}),
    ...(isBackground ? { isBackground: true } : {}),
    ...describeExtras(snapshot, l, uses),
  };
}

export function describeState(
  adapter: McpEditorAdapter,
  snapshot: McpEditorSnapshot,
  revision: string,
  busy: string | null,
  layersFrom = 0,
  detail: StateDetail = 'short'
) {
  const { listed, next, left } = pageLayers(snapshot, layersFrom);
  const uses = celUses(snapshot);
  const base = {
    needsCanvas: false,
    mode: snapshot.timeline ? 'animation' : 'drawing',
    docId: snapshot.docId,
    name: snapshot.name,
    revision,
    width: snapshot.width,
    height: snapshot.height,
    colorMode: snapshot.colorMode,
    coordinates: 'document pixels, origin top left, x right, y down',
    activeLayerId: snapshot.activeLayerId,
    hasSavedFile: snapshot.hasSavedFile === true,
  };
  const truncated = left > 0 ? `${left} more layers: call canvas_state with layersFrom ${next}.` : false;

  if (detail === 'full') {
    return {
      ...base,
      layers: listed.map((l) => describeLayerFull(adapter, snapshot, l, uses)),
      layersTruncated: truncated,
      animation: describeTimeline(snapshot),
      busy,
      limits: {
        maxStrokes: MCP_LIMITS.maxStrokes,
        maxPointsTotal: MCP_LIMITS.maxPointsTotal,
        brushSize: [MCP_LIMITS.minBrushSize, MCP_LIMITS.maxBrushSize],
        previewMaxSize: MCP_LIMITS.maxPreviewSize,
        maxFrames: MCP_LIMITS.maxFrames,
        maxBatchSteps: MCP_LIMITS.maxBatchSteps,
      },
    };
  }

  return {
    ...base,
    defaults: STATE_DEFAULTS,
    layers: listed.map((l) => describeLayerShort(adapter, snapshot, l, uses)),
    ...(truncated ? { layersTruncated: truncated } : {}),
    animation: describeTimeline(snapshot),
    ...(busy !== null ? { busy } : {}),
  };
}
