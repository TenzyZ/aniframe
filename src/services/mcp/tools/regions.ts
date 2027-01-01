/**
 * Area-based colouring of line art: find closed areas in a sketch (with a numbered map and
 * automatic sketch lock), fill chosen areas flat under the lines in one undo step, and lock or
 * release a sketch layer on purpose.
 */
import type { LayerItem } from '../../../types/editor';
import {
  fillLineRegions,
  fingerprintSketch,
  type LineRegionsResult,
  type SketchSource,
} from '../../../utils/lineRegions';
import { findLineGapsAsync } from '../../../utils/lineGapsAsync';
import { findLineRegionsAsync } from '../../../utils/lineRegionsAsync';
import { MCP_LIMITS, hexColor, layerId, objectSchema, revision, unitInterval } from '../mcpSchema';
import {
  ToolError,
  computeMcpRevision,
  findLayer,
  isBackgroundLayer,
  isHiddenCel,
  isLockedWithAncestors,
  textResult,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpTool,
} from '../mcpToolKit';
import { setSketchLock } from '../sketchLock';
import { guardCommit, requireIdle } from './commitGuard';
import { pngResult } from './raster';

/** Over all documents: a set of a 2480x3508 page takes 17 MB, and closed tabs do not report here. */
const MAX_SETS = 4;
const PREVIEW_MAX_SIDE = 1024;

interface CachedRegionSet {
  id: string;
  docId: string;
  sketchLayerId: string;
  fingerprint: string;
  result: LineRegionsResult;
}

const setById = new Map<string, CachedRegionSet>();
let nextSetNumber = 1;

/** What the bridge closed without saying, so that a real opening in a line is not taken for none. */
async function bridgedOpenings(source: SketchSource | null, width: number, height: number, closeGap: number) {
  if (closeGap <= 0) return { note: '', bridged: [] };
  const { gaps } = await findLineGapsAsync(source, width, height, { maxGap: closeGap });
  const bridged = gaps.filter((g) => g.reason !== 'tiny area').map(({ middle, width: px }) => ({ ...middle, width: px }));
  if (!bridged.length) return { note: '', bridged };
  const places = bridged.slice(0, 6).map((g) => `(${g.x},${g.y})`).join(', ');
  const more = bridged.length > 6 ? ` and ${bridged.length - 6} more` : '';
  return {
    note: ` ${bridged.length} opening(s) up to ${closeGap} px were bridged at ${places}${more}; gaps_find shows them.`,
    bridged,
  };
}

/** Exposed for tests. */
export function clearRegionCache(): void {
  setById.clear();
  nextSetNumber = 1;
}

function storeRegionSet(entry: Omit<CachedRegionSet, 'id'>): CachedRegionSet {
  const id = `rs${nextSetNumber++}`;
  const full: CachedRegionSet = { id, ...entry };
  setById.set(id, full);
  // A Map keeps insertion order, so the first key is the oldest set.
  if (setById.size > MAX_SETS) setById.delete(setById.keys().next().value!);
  return full;
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function sampleColorHex(source: SketchSource | null, x: number, y: number): string | null {
  if (!source) return null;
  const sx = x - source.x;
  const sy = y - source.y;
  if (sx < 0 || sy < 0 || sx >= source.width || sy >= source.height) return null;
  const o = (sy * source.width + sx) * 4;
  if (source.rgba[o + 3] < 16) return null;
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return `#${hex(source.rgba[o])}${hex(source.rgba[o + 1])}${hex(source.rgba[o + 2])}`;
}

function sampleAlpha(
  updated: { rect: { x: number; y: number; width: number; height: number }; rgba: Uint8ClampedArray },
  existing: SketchSource | null,
  x: number,
  y: number
): number {
  const { rect, rgba } = updated;
  if (x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height) {
    return rgba[((y - rect.y) * rect.width + (x - rect.x)) * 4 + 3];
  }
  if (existing && x >= existing.x && y >= existing.y && x < existing.x + existing.width && y < existing.y + existing.height) {
    return existing.rgba[((y - existing.y) * existing.width + (x - existing.x)) * 4 + 3];
  }
  return 0;
}

export async function readSketchPixels(
  adapter: McpEditorAdapter,
  snapshot: McpEditorSnapshot,
  layer: LayerItem
): Promise<SketchSource | null> {
  const direct = await adapter.groups.raster.readLayer(snapshot.docId, layer.id);
  if (direct) return direct;
  if (layer.type !== 'vector') return null;
  const keep = new Set<string>([layer.id]);
  let parentId: string | null = layer.parentId;
  while (parentId) {
    keep.add(parentId);
    parentId = snapshot.layers.find((l) => l.id === parentId)?.parentId ?? null;
  }
  const visibility: Record<string, boolean> = {};
  for (const l of snapshot.layers) visibility[l.id] = keep.has(l.id);
  const rendered = await adapter.groups.raster.render(snapshot.docId, {
    maxSize: Math.max(snapshot.width, snapshot.height),
    crop: null,
    visibility,
  });
  return { x: 0, y: 0, width: rendered.width, height: rendered.height, rgba: rendered.rgba };
}

function findFlatLayerBelow(
  adapter: McpEditorAdapter,
  snapshot: McpEditorSnapshot,
  sketchId: string
): LayerItem | null {
  const idx = snapshot.layers.findIndex((l) => l.id === sketchId);
  if (idx < 0) return null;
  for (let i = idx + 1; i < snapshot.layers.length; i++) {
    const l = snapshot.layers[i];
    if (l.type !== 'raster' || isBackgroundLayer(l) || isHiddenCel(snapshot, l.id)) continue;
    if (!adapter.isLayerEffectivelyVisible(l.id)) continue;
    return l;
  }
  return null;
}

function requireWritableTarget(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, id: string): LayerItem {
  const layer = findLayer(snapshot, id);
  if (layer.type !== 'raster') {
    throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer. Nothing was changed. Choose a raster layer.`);
  }
  if (isBackgroundLayer(layer)) {
    throw new ToolError('The Background paper layer is reserved for the artist. Nothing was changed. Create a layer first.');
  }
  if (isLockedWithAncestors(snapshot, layer)) {
    throw new ToolError(`Layer "${layer.name}" is locked by the artist. Nothing was changed.`);
  }
  if (layer.alphaLocked) {
    throw new ToolError(`Layer "${layer.name}" has its transparency locked. Nothing was changed.`);
  }
  if (!adapter.isLayerEffectivelyVisible(id)) {
    throw new ToolError(`Layer "${layer.name}" is hidden. Nothing was changed.`);
  }
  return layer;
}

const regionsFind: McpTool = {
  name: 'regions_find',
  title: 'Find areas',
  description:
    'Find closed areas in a sketch layer and return a numbered map with each area\'s coordinates and share. Protects the sketch layer from agent edits until unlocked.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      layerId,
      closeGap: { type: 'integer', minimum: 0, maximum: 20, default: 4, description: 'Bridge line gaps up to this many pixels.' },
      minArea: {
        type: 'number',
        minimum: 0,
        maximum: MCP_LIMITS.maxCoordinate * MCP_LIMITS.maxCoordinate,
        description: 'Smallest area in pixels (or 0..1 share of the canvas). Defaults to 0.00005 of the canvas.',
      },
    },
    ['expectedRevision', 'layerId']
  ),
  kind: 'editor',
  run: async (tool) => {
    const { ctx, args, adapter, snapshot, options } = tool;
    await requireIdle(adapter, options);
    const currentRevision = computeMcpRevision(snapshot, await adapter.getHistoryKey(ctx.docId));
    if (args.expectedRevision !== currentRevision) {
      throw new ToolError('The document changed since your last read. Call canvas_state and try again.', { currentRevision });
    }

    const sketch = findLayer(snapshot, args.layerId as string);
    if (sketch.type !== 'raster' && sketch.type !== 'vector') {
      throw new ToolError(`Layer "${sketch.name}" is a ${sketch.type} layer. Give a raster or vector sketch layer.`);
    }

    const source = await readSketchPixels(adapter, snapshot, sketch);
    const closeGap = (args.closeGap as number | undefined) ?? 4;
    const minArea = args.minArea as number | undefined;
    const { result, preview } = await findLineRegionsAsync(
      source,
      snapshot.width,
      snapshot.height,
      { closeGap, minArea },
      PREVIEW_MAX_SIDE
    );
    if (!result.hasInk) {
      throw new ToolError(`Layer "${sketch.name}" has no lines drawn on it. Draw the sketch first, or pass the line art layer ID.`);
    }

    const openings = await bridgedOpenings(source, snapshot.width, snapshot.height, closeGap);
    const flatLayer = findFlatLayerBelow(adapter, snapshot, sketch.id);
    const flatPixels = flatLayer ? await adapter.groups.raster.readLayer(ctx.docId, flatLayer.id) : null;

    const fingerprint = fingerprintSketch(source, snapshot.width, snapshot.height);
    const entry = storeRegionSet({
      docId: ctx.docId,
      sketchLayerId: sketch.id,
      fingerprint,
      result,
    });
    setSketchLock(ctx.docId, sketch.id, true);

    const areas = result.areas.map((a) => ({
      id: a.id,
      x: a.x,
      y: a.y,
      width: a.width,
      height: a.height,
      share: a.share,
      color: sampleColorHex(flatPixels, a.x, a.y),
      ...(a.background ? { background: true } : {}),
    }));

    const omittedNote = result.omitted > 0 ? ` (${result.omitted} smaller area(s) left out)` : '';
    const smallNote = result.small > 0 ? ` ${result.small} tiny area(s) are not numbered and would stay without colour: call again with a smaller minArea to include them.` : '';
    const text =
      `Found ${areas.length} area(s) in "${sketch.name}" as regionSet "${entry.id}"${omittedNote}. ` +
      `"${sketch.name}" is now protected against edits; call regions_fill on a layer below it.${smallNote}${openings.note}`;

    return pngResult(preview, text, {
      regionSet: entry.id,
      layerId: sketch.id,
      locked: true,
      width: snapshot.width,
      height: snapshot.height,
      areas,
      omitted: result.omitted,
      small: result.small,
      ...(openings.bridged.length ? { bridged: openings.bridged } : {}),
    });
  },
};

const regionsFill: McpTool = {
  name: 'regions_fill',
  title: 'Color areas',
  description:
    'Fill numbered areas from regions_find on a layer below the sketch as one undo step. Grows slightly under ink without crossing into neighbouring areas.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      regionSet: { type: 'string', minLength: 1, maxLength: 32, description: 'regionSet ID from regions_find.' },
      layerId,
      fills: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: objectSchema(
          {
            area: { type: 'integer', minimum: 1, maximum: 10_000 },
            color: hexColor,
          },
          ['area', 'color']
        ),
      },
      expand: { type: 'integer', minimum: 0, maximum: 16, description: 'Pixels to grow under the lines. Defaults to 8, and never passes the middle of a line.' },
      opacity: { ...unitInterval, default: 1 },
    },
    ['expectedRevision', 'regionSet', 'layerId', 'fills']
  ),
  kind: 'write',
  run: async (tool) => {
    const { ctx, args, adapter, snapshot } = tool;
    const check = await guardCommit(tool);

    const setId = args.regionSet as string;
    const entry = setById.get(setId);
    if (!entry) {
      throw new ToolError(`Region set "${setId}" is unknown or expired. Nothing was changed. Run regions_find again.`);
    }
    if (entry.docId !== ctx.docId) {
      throw new ToolError(`Region set "${setId}" belongs to another document. Nothing was changed. Run regions_find on this document.`);
    }

    const targetId = args.layerId as string;
    if (targetId === entry.sketchLayerId) {
      throw new ToolError('Cannot fill onto the sketch layer itself. Nothing was changed. Paint on a layer below it.');
    }

    const rawFills = args.fills as Array<{ area: number; color: string }>;
    const seen = new Set<number>();
    const maxAreaId = entry.result.areas.length;
    for (const item of rawFills) {
      if (seen.has(item.area)) {
        throw new ToolError(`Area ${item.area} is listed more than once. Nothing was changed.`);
      }
      if (item.area < 1 || item.area > maxAreaId) {
        throw new ToolError(
          `Area ${item.area} does not exist in region set "${setId}" (valid: 1..${maxAreaId}). Nothing was changed. Run regions_find again.`
        );
      }
      seen.add(item.area);
    }

    const target = requireWritableTarget(adapter, snapshot, targetId);

    const sketch = snapshot.layers.find((l) => l.id === entry.sketchLayerId);
    if (!sketch || snapshot.width !== entry.result.width || snapshot.height !== entry.result.height) {
      throw new ToolError('The sketch changed since regions_find ran. Nothing was changed. Run regions_find again.');
    }
    const currentSketch = await readSketchPixels(adapter, snapshot, sketch);
    if (fingerprintSketch(currentSketch, snapshot.width, snapshot.height) !== entry.fingerprint) {
      throw new ToolError('The sketch changed since regions_find ran. Nothing was changed. Run regions_find again.');
    }

    const existing = await adapter.groups.raster.readLayer(ctx.docId, target.id);
    const expand = args.expand as number | undefined;
    const opacity = (args.opacity as number | undefined) ?? 1;
    const fills = rawFills.map((f) => ({ area: f.area, color: hexToRgb(f.color) }));
    const filled = fillLineRegions(entry.result, existing, fills, { expand, opacity });
    if (!filled) {
      throw new ToolError('None of the requested areas had pixels to fill. Nothing was changed.');
    }

    await check();
    await adapter.groups.raster.writeRect(ctx.docId, target.id, filled.rect, filled.rgba, 'Agent: color areas');

    const remaining = entry.result.areas
      .filter((a) => !a.background && sampleAlpha(filled, existing, a.x, a.y) < 16)
      .map((a) => a.id);

    const targetIdx = snapshot.layers.findIndex((l) => l.id === target.id);
    const sketchIdx = snapshot.layers.findIndex((l) => l.id === entry.sketchLayerId);
    const aboveSketch = targetIdx >= 0 && sketchIdx >= 0 && targetIdx < sketchIdx;

    const parts = [`Filled ${rawFills.length} area(s) on "${target.name}".`];
    if (aboveSketch) parts.push('This layer is above the sketch; move it below.');
    if (remaining.length > 0) parts.push(`Still without colour: ${remaining.join(', ')}.`);
    else parts.push('All areas now have colour.');

    return tool.finishWrite(parts.join(' '), [target.id], {
      layerId: target.id,
      regionSet: entry.id,
      filled: rawFills.map((f) => f.area),
      remaining,
      ...(aboveSketch ? { aboveSketch: true } : {}),
    });
  },
};

const sketchLockTool: McpTool = {
  name: 'sketch_lock',
  title: 'Protect sketch',
  description:
    'Protect a sketch layer so agent edits cannot alter its lines, or release the lock to edit it on purpose.',
  schema: objectSchema(
    {
      layerId,
      locked: { type: 'boolean', description: 'true to protect the sketch, false to allow edits.' },
    },
    ['layerId', 'locked']
  ),
  kind: 'editor',
  run: async ({ ctx, args, snapshot }) => {
    const layer = findLayer(snapshot, args.layerId as string);
    const locked = args.locked as boolean;
    setSketchLock(ctx.docId, layer.id, locked);
    const text = locked
      ? `Protected "${layer.name}" against agent edits.`
      : `Released the sketch lock on "${layer.name}".`;
    return textResult(text, { layerId: layer.id, locked });
  },
};

export const regionTools: McpTool[] = [regionsFind, regionsFill, sketchLockTool];
