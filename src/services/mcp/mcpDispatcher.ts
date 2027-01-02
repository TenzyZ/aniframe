/**
 * Runs one validated MCP tool call against the live editor through an adapter.
 *
 * Each write checks, at the moment it runs: the call targets the granted and
 * active document, nothing else is editing (the artist's pen, a transform, a
 * modal, playback), the caller's revision is current, and the target layer or
 * frame exists and can be drawn on. A failed write never falls back to another
 * layer or document.
 */
import type { AnimationTimeline, BlendMode, LayerItem } from '../../types/editor';
import { isFolderLikeLayer } from '../../types/editor';
import { computeBatchReorderLayers, getFolderDescendantIds } from '../../hooks/layerManager/layerTreeOps';
import type { NativeImageOpSpec } from '../../utils/nativeEngineBridge';
import {
  assignExistingCelAtFrame,
  findExposedTrackOfLayer,
  buildCelVisibilityOverrides,
  findFrameAtOrAfter,
  getActiveTrackId,
  getCelSpanAtFrame,
  getCelSpans,
  isUnassignedCel,
  MAIN_TRACK_ID,
  moveCelToTrack,
  putTrackView,
  trackView,
  moveCelSpan,
  setCelSpanDuration,
  type MoveCelGapMode,
} from '../../utils/animationEngine';
import {
  ADJUSTMENTS,
  MCP_EDITOR_TOOLS,
  MCP_LIMITS,
  MCP_WRITE_TOOLS,
  type McpBrush,
  type McpBrushCategory,
  getToolSchema,
  isCatalogTool,
  validateAgainstSchema,
} from './mcpCatalog';
import {
  breakAgentRevisions,
  isRevisionAccepted,
  paintLayerScope,
  recordAgentRevision,
  restoreRevisionChain,
  snapshotRevisionChain,
} from './agentRevisions';
import {
  assignStepCursors,
  ATOMIC_PAINT_TOOLS,
  CURSOR_IDS,
  preparePaint,
  runAtomicBatch,
  type BatchStep,
  type CursorId,
  type PaintOperation,
} from './batchTransaction';
import { celTarget, hiddenCels, paintTarget } from './celTargeting';
import { withLiveView } from './liveView';
import { playLive } from './liveInk';
import { ENLARGE_NEEDS_CROP, mapping } from './liveView/pixels';
import { enlargeRgba, enlargement, type PixelMode } from '../../utils/pixelPatch';
import { renderOnGreen } from './tools/raster';
import { overLightTable } from './tools/lightTable';
import { expandPaintArgs } from './compactGeometry';
import type { McpResolvedBrush } from './mcpBrushes';
import type { McpBrushTip, McpCallToolResult, McpStroke } from './mcpIpc';
import { bytesToBase64, encodeRgbaPng } from './pngEncode';
import {
  ToolError,
  computeMcpRevision,
  errorResult,
  findLayer,
  isBackgroundLayer,
  isLockedWithAncestors,
  pair,
  parseRegion,
  parseStops,
  requireArrangeableLayer,
  requirePaintableLayer,
  requireSpanAt,
  requireTrack,
  requireTimeline,
  resolveFillBoundarySource,
  trackName,
  textResult,
  type CursorStep,
  type DispatchOptions,
  type DocPoint,
  type McpCallContext,
  type McpCrop,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpGradientRequest,
  type McpLayerPatch,
  type McpPathRequest,
  type McpRegionAction,
  type McpShapeRequest,
  type McpTextRequest,
  type McpTool,
  type McpToolContext,
} from './mcpToolKit';
import { guideText } from './guide';
import { refusePictureCopy } from './pictureRule';
import { refuseSketchEdit } from './sketchLock';
import { describeState } from './stateView';
import { shapeInk, shapeStroke } from './strokeShape';
import { asTraceStroke } from './traceLines';
import { MCP_TOOL_MODULES } from './tools';
import type { StrokeKit } from './tools/strokeLive';

export { CURSOR_IDS, type CursorId } from './batchTransaction';
export type { CursorStep, McpEditorAdapter, McpEditorSnapshot, McpPalette } from './mcpToolKit';

declare module './mcpToolKit' {
  interface DispatchOptions {
    /** Cursor 1..4 assigned to this call while in flight. */
    cursor?: CursorId;
    /** Per-cursor callback with cursor ID 1..4 and optional step tool name. */
    onCursorBatch?: (cursor: CursorId, steps: CursorStep[], action?: string) => void;
    /** False for steps of several cursors at once, which keep their replayed pointers. */
    live?: false;
  }
}
export { computeMcpRevision };
export { describeTimeline } from './stateView';

const TOOL_MODULES = new Map(MCP_TOOL_MODULES.map((tool) => [tool.name, tool]));

/** An agent's edit of one track, with the artist's playhead left alone when it is not their track. */
function agentTrackEdit(timeline: AnimationTimeline, trackId: string, view: AnimationTimeline): AnimationTimeline {
  const next = putTrackView(timeline, trackId, view);
  return trackId === getActiveTrackId(timeline) ? next : { ...next, currentFrame: timeline.currentFrame };
}

type Args = Record<string, unknown>;

type StrokeInput = {
  tool?: McpBrush;
  brushId?: string;
  color?: string;
  size: number;
  opacity?: number;
  points: Array<{ x: number; y: number; pressure?: number }>;
  taper?: number[];
  stabilize?: number;
};

/** What each simple tool adds to a plain round stroke. */
const TOOL_PRESETS: Record<McpBrush, Pick<McpStroke, 'eraser' | 'hardness' | 'flow' | 'grain' | 'ink'>> = {
  brush: {},
  pencil: { grain: 0.55, flow: 0.7 },
  pen: {},
  ink: { ink: true },
  airbrush: { hardness: 0, flow: 0.2 },
  eraser: { eraser: true },
};

/** The ink pen's own shaping, unless a brush of the artist paints the stroke. */
const isInk = (s: StrokeInput) => s.tool === 'ink' && s.brushId === undefined;

/**
 * Resolve the agent's compact presets without touching the artist's brush. `foreground` is the
 * colour for strokes that give none, `brushes` the ones named by `brushId`.
 */
export function toNativeStrokes(
  raw: unknown,
  foreground = '#000000',
  brushes: ReadonlyMap<string, McpResolvedBrush> = new Map()
): McpStroke[] {
  const strokes = raw as StrokeInput[];
  const total = strokes.reduce((n, s) => n + s.points.length, 0);
  if (total > MCP_LIMITS.maxPointsTotal) {
    throw new ToolError(`A call can have at most ${MCP_LIMITS.maxPointsTotal} points in total; this one has ${total}.`);
  }
  if (strokes.some((s) => !isInk(s) && (s.taper !== undefined || s.stabilize !== undefined))) {
    throw new ToolError('taper and stabilize are only for tool ink without brushId.');
  }
  const shaped = strokes.map((s) => (isInk(s) ? shapeInk(s.points, s) : shapeStroke(s.points, s.tool)));
  const shapedTotal = shaped.reduce((n, pts) => n + pts.length, 0);
  const useShaped = shapedTotal <= MCP_LIMITS.maxPointsTotal;
  return strokes.map((s, i) => {
    const brush = s.brushId === undefined ? undefined : brushes.get(s.brushId);
    if (s.brushId !== undefined && !brush) {
      throw new ToolError(`Brush "${s.brushId}" does not exist. Call brush_list for current IDs.`);
    }
    const tool = s.tool ?? 'brush';
    const points = useShaped
      ? shaped[i]
      : s.points.map(({ x, y, pressure = 1 }) => ({
          x,
          y,
          pressure: tool === 'pen' ? 0.7 + pressure * 0.3 : pressure,
        }));
    return {
      color: (s.color ?? (tool === 'ink' ? '#000000' : foreground)).toUpperCase(),
      size: s.size,
      // A graphite pencil is faint unless an opacity is asked for.
      opacity: s.opacity ?? (tool === 'pencil' ? 0.65 : 1),
      points,
      ...TOOL_PRESETS[tool],
      // A brush of the artist takes the ink pen's place.
      ...(brush ? { brush: brush.config, ...(tool === 'ink' ? { ink: false } : {}) } : {}),
    };
  });
}

type Mirror = { axis: 'vertical' | 'horizontal'; at: number };

/** The strokes and their reflections. The limits, copies included, are checked before this. */
function mirrorStrokes(strokes: StrokeInput[], mirror: Mirror | undefined): StrokeInput[] {
  if (!mirror) return strokes;
  const flip = (value: number) => 2 * mirror.at - value;
  return strokes.concat(
    strokes.map((stroke) => ({
      ...stroke,
      points: stroke.points.map((p) => (mirror.axis === 'vertical' ? { ...p, x: flip(p.x) } : { ...p, y: flip(p.y) })),
    }))
  );
}

/** What draw_strokes hands the engine: reflections added, brushes and colour resolved. */
async function prepareStrokes(adapter: McpEditorAdapter, args: Args): Promise<{ strokes: McpStroke[]; tips: McpBrushTip[] }> {
  const input = mirrorStrokes(args.strokes as StrokeInput[], args.mirror as Mirror | undefined).map(asTraceStroke);
  const brushes = new Map<string, McpResolvedBrush>();
  for (const id of new Set(input.flatMap((s) => s.brushId ?? []))) {
    const brush = await adapter.resolveBrush(id);
    if (brush) brushes.set(id, brush);
  }
  return {
    strokes: toNativeStrokes(input, adapter.getColors().foreground, brushes),
    tips: [...brushes.values()].flatMap((brush) => brush.tips),
  };
}

/** Where the agent cursor travels for one paint step. */
export function cursorPaths(operation: PaintOperation): Array<DocPoint[]> {
  switch (operation.tool) {
    case 'draw_strokes':
      return operation.params.strokes.map((stroke) => stroke.points);
    case 'draw_path':
      return [operation.params.anchors];
    case 'draw_shape':
      return [[operation.params.start, operation.params.end].map(([x, y]) => ({ x, y }))];
    case 'fill_polygon':
      return [operation.params.points.map(([x, y]) => ({ x, y }))];
    case 'retouch_stroke':
      return [operation.params.points];
  }
}

/** Splits an atomic batch's cursor paths by cursor 1..4 while keeping step order within each cursor. */
export function groupCursorPaths(
  operations: readonly PaintOperation[],
  cursors: readonly CursorId[]
): Array<{ cursor: CursorId; steps: CursorStep[]; action: string }> {
  const byCursor = new Map<CursorId, { steps: CursorStep[]; action: string }>();
  for (let i = 0; i < operations.length; i++) {
    const cursor = cursors[i] ?? 1;
    const paths = cursorPaths(operations[i]);
    if (!paths.length) continue;
    const bucket = byCursor.get(cursor);
    if (bucket) bucket.steps.push(...paths);
    else byCursor.set(cursor, { steps: [...paths], action: operations[i].tool });
  }
  return CURSOR_IDS.flatMap((cursor) => {
    const bucket = byCursor.get(cursor);
    return bucket ? [{ cursor, ...bucket }] : [];
  });
}

/** Values an effect cannot do without. The others have neutral defaults. */
const ADJUSTMENT_NEEDS: Partial<Record<(typeof ADJUSTMENTS)[number], string[]>> = {
  brightness_contrast: ['brightness', 'contrast'],
  hue_saturation: ['hue', 'saturation', 'lightness'],
  color_balance: ['shadows', 'midtones', 'highlights'],
  levels: ['inBlack', 'inWhite', 'gamma', 'outBlack', 'outWhite'],
  gradient_map: ['stops'],
};

function parseAdjustment(args: Args): NativeImageOpSpec {
  const effect = args.effect as (typeof ADJUSTMENTS)[number];
  const needs = ADJUSTMENT_NEEDS[effect];
  if (needs && !needs.some((key) => args[key] !== undefined)) {
    throw new ToolError(`${effect} needs ${needs.length > 1 ? 'at least one of ' : ''}${needs.join(', ')}.`);
  }
  const num = (key: string, fallback: number) => (args[key] as number | undefined) ?? fallback;
  const rgb = (key: string) => (args[key] as [number, number, number] | undefined) ?? [0, 0, 0];
  switch (effect) {
    case 'brightness_contrast':
      return { category: 'tonal', tonal: { kind: 'brightness-contrast', brightness: num('brightness', 0), contrast: num('contrast', 0) } };
    case 'hue_saturation':
      return {
        category: 'tonal',
        tonal: { kind: 'hue-saturation', hue: num('hue', 0), saturation: num('saturation', 0), luminosity: num('lightness', 0) },
      };
    case 'color_balance':
      return {
        category: 'tonal',
        tonal: {
          kind: 'color-balance', shadows: rgb('shadows'), midtones: rgb('midtones'), highlights: rgb('highlights'),
          preserveLuminosity: true,
        },
      };
    case 'levels': {
      const inBlack = num('inBlack', 0);
      const inWhite = num('inWhite', 255);
      if (inBlack >= inWhite) throw new ToolError('levels needs inBlack below inWhite.');
      return {
        category: 'tonal',
        tonal: {
          kind: 'level-correction', inBlack, inWhite, gamma: num('gamma', 1),
          outBlack: num('outBlack', 0), outWhite: num('outWhite', 255),
        },
      };
    }
    case 'posterize':
      return { category: 'tonal', tonal: { kind: 'posterization', levels: num('levels', 4) } };
    case 'threshold':
      return { category: 'tonal', tonal: { kind: 'binarization', threshold: num('threshold', 128) } };
    case 'gradient_map':
      return {
        category: 'tonal',
        tonal: { kind: 'gradient-map', stops: parseStops(args.stops).map(({ position, color }) => ({ position, color })) },
      };
    case 'invert':
      return { category: 'tonal', tonal: { kind: 'reverse-gradient' } };
    case 'blur':
      return { category: 'filter', filter: { kind: 'gaussian-blur', radius: num('radius', 6) } };
    case 'motion_blur':
      return { category: 'filter', filter: { kind: 'motion-blur', distance: num('distance', 20), angle: num('angle', 0) } };
    case 'sharpen':
      return { category: 'filter', filter: { kind: 'unsharp-mask', amount: num('amount', 100), radius: num('radius', 1.5), threshold: 0 } };
    case 'grain':
      return {
        category: 'filter',
        filter: { kind: 'film-grain', intensity: Math.min(100, num('amount', 25)), size: 1, monochrome: true, seed: 1 },
      };
  }
}

/**
 * What each agent change added to the undo history, newest last, so agents can take back their
 * own latest change and nothing else. `after` is the ID of the history entry it left current.
 */
type AgentChange = { entries: number; before: string; after: string; client?: string };
const agentChanges = new Map<string, AgentChange[]>();
const MAX_AGENT_CHANGES = 100;

/** A history key is `index:entryId:...`. The entry keeps its ID when the full history shifts it. */
function historyPosition(historyKey: string): { index: number; entry: string } {
  const [index, entry] = historyKey.split(':');
  return { index: Number(index), entry };
}

/**
 * Records what the history gained since `beforeKey` as one agent change, and says whether it moved.
 * A full history drops its oldest entry for each new one, so the index alone would stand still:
 * the count starts where the entry that was current then sits now.
 */
async function rememberAgentChange(
  adapter: McpEditorAdapter,
  docId: string,
  beforeKey: string,
  afterKey: string,
  client: string | undefined
): Promise<boolean> {
  const before = historyPosition(beforeKey);
  const after = historyPosition(afterKey);
  if (before.entry === after.entry) return false;
  // An empty history has no entry yet: its first edit puts a baseline at 0, below itself.
  const from = before.entry ? await adapter.getHistoryPosition(docId, before.entry) : 0;
  // Dropped altogether: there is nothing left to go back to.
  if (from === null) return true;
  const entries = after.index - from;
  if (!(entries > 0)) return false;
  addAgentChange(docId, { entries, before: before.entry, after: after.entry, client });
  return true;
}

function addAgentChange(docId: string, change: AgentChange): void {
  agentChanges.set(docId, [...(agentChanges.get(docId) ?? []), change].slice(-MAX_AGENT_CHANGES));
}

type StepBack = 'too-long' | 'changed' | 'artist' | 'failed' | null;

/** The guarded way back that agent_undo and a failed batch share. */
async function stepBack(
  adapter: McpEditorAdapter,
  docId: string,
  before: string,
  tip: { index: number; entry: string },
  entries: number,
  artistIdle: () => boolean
): Promise<StepBack> {
  const target = tip.index - entries;
  if (target < 0) return 'too-long';
  if (before && (await adapter.getHistoryPosition(docId, before)) !== target) return 'changed';
  if (await adapter.getBusyReason()) return 'artist';
  const current = historyPosition(await adapter.getHistoryKey(docId)).entry;
  if (!artistIdle() || current !== tip.entry) return 'artist';
  await adapter.undoTo(docId, target, { docId, entryId: tip.entry, index: tip.index });
  return historyPosition(await adapter.getHistoryKey(docId)).index === target ? null : 'failed';
}

const WHY_KEPT: Record<Exclude<StepBack, null>, string> = {
  'too-long': 'the undo history is too short to take all of them back',
  changed: 'the artist changed the drawing meanwhile',
  artist: 'the artist is working',
  failed: 'the history could not be taken back',
};

/**
 * Takes back the history entries of a failed batch. Returns null once the drawing is as it was,
 * or why the steps have to stay. The artist's work is never removed.
 */
async function rollBack(
  adapter: McpEditorAdapter,
  docId: string,
  startKey: string,
  artistIdle: () => boolean,
  isRevoked: DispatchOptions['isRevoked']
): Promise<string | null> {
  if (isRevoked?.()) return 'agent access was turned off';
  if (adapter.getActiveDocId() !== docId) return 'the artist switched to another tab';
  const start = historyPosition(startKey).entry;
  const tip = historyPosition(await adapter.getHistoryKey(docId));
  if (tip.entry === start) return null;
  // Only an unbroken run of agent changes from the tip down to where the batch began.
  const changes = agentChanges.get(docId) ?? [];
  let at = changes.length;
  let entries = 0;
  for (let reached = tip.entry; reached !== start; reached = changes[at].before) {
    if (changes[--at]?.after !== reached) return WHY_KEPT.changed;
    entries += changes[at].entries;
  }
  const kept = await stepBack(adapter, docId, start, tip, entries, artistIdle).catch((): StepBack => 'failed');
  if (kept) return WHY_KEPT[kept];
  agentChanges.set(docId, changes.slice(0, at));
  return null;
}

/** Makes the latest `count` changes one, so that a batch is taken back as a whole. */
function joinAgentChanges(docId: string, count: number): void {
  const changes = agentChanges.get(docId) ?? [];
  if (count < 2 || changes.length < count) return;
  // Only changes that sit directly on one another: whatever lies between is not the agent's.
  let first = changes.length - 1;
  while (first > changes.length - count && changes[first].before === changes[first - 1].after) first--;
  const joined = changes.slice(first);
  const entries = joined.reduce((n, change) => n + change.entries, 0);
  const last = joined[joined.length - 1];
  agentChanges.set(docId, [...changes.slice(0, first), { ...last, entries, before: joined[0].before }]);
}

const ACCESS_ENDED = 'Agent access was turned off.';
const NOT_UNDOABLE = ' The artist was working during this call, so agent_undo will not take it back.';
/** Adapter methods that change nothing and must still work after access ends. */
const READS = new Set([
  'getActiveDocId', 'getSnapshot', 'getHistoryKey', 'getHistoryPosition', 'getBusyReason',
  'getArtistInputCount', 'isLayerEffectivelyVisible', 'afterAgentEdit', 'isDocumentDirty',
]);

/** The adapter with every other method refused once the artist has turned access off. */
function revocable(adapter: McpEditorAdapter, isRevoked: () => boolean): McpEditorAdapter {
  const guard = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key) as unknown;
        if (key === 'groups' && value) {
          return Object.fromEntries(Object.entries(value as object).map(([name, group]) => [name, guard(group as object)]));
        }
        if (typeof value !== 'function' || READS.has(key as string)) return value;
        return (...args: unknown[]) => {
          if (isRevoked()) throw new ToolError(ACCESS_ENDED);
          return value.apply(object, args);
        };
      },
    });
  return guard(adapter);
}

/** These layers and every folder around them: a folder can be the boundary of another agent's fill. */
function withFolders(ids: string[], layers: readonly LayerItem[]): string[] {
  const parents = new Map(layers.map((l) => [l.id, l.parentId]));
  const found = new Set<string>();
  for (const id of ids) {
    for (let at: string | null | undefined = id; at && !found.has(at); at = parents.get(at)) found.add(at);
  }
  return [...found];
}

const LAYER_REFERENCES = ['layerId', 'targetLayerId', 'aboveLayerId', 'boundaryLayerId'];
/** Leaves the client an answer well before the native call deadline. */
const BATCH_TIME_BUDGET_MS = 20_000;

/** The first thing wrong with any step, found before the first one runs. */
function checkBatch(steps: BatchStep[], expectedRevision: string, snapshot: McpEditorSnapshot, options: DispatchOptions): string | null {
  for (const [index, { tool, arguments: input }] of steps.entries()) {
    const label = `Step ${index + 1} (${tool})`;
    if (TOOL_MODULES.get(tool)?.linkOnly && !options.link) return `${label}: This tool needs the permanent agent connection.`;
    if (typeof input.look === 'string') return `${label}: give look to batch_edit itself, not to a step.`;
    const args = MCP_WRITE_TOOLS.has(tool) ? { ...input, expectedRevision } : input;
    const invalid = validateAgainstSchema(args, getToolSchema(tool)!, `${label}: arguments`);
    if (invalid) return invalid;
    // Asked here too: an atomic paint batch never reaches the check each single call gets.
    const refused = refusePictureCopy(tool, args, snapshot, options) ?? refuseSketchEdit(tool, args, snapshot);
    if (refused) return `${label}: ${refused}`;
    try {
      expandPaintArgs(tool, args);
    } catch (err) {
      return `${label}: ${(err as Error).message}`;
    }
  }
  return null;
}

type BatchRun = Pick<McpToolContext, 'ctx' | 'args' | 'adapter' | 'options' | 'snapshot' | 'readSnapshot'> & {
  historyKey: string;
  currentRevision: string;
  artistInputs: () => number;
  runStep: (tool: string, args: Args, cursor: CursorId, manyCursors: boolean) => Promise<McpCallToolResult>;
  finishWrite: (
    summary: string,
    changedLayerIds: string[],
    extra: Record<string, unknown>,
    changed: boolean,
    entryId: string | null
  ) => Promise<McpCallToolResult>;
};

/** `batch_edit`. Unless `atomic` is false, a batch that fails leaves the drawing as it found it. */
async function runBatch(run: BatchRun): Promise<McpCallToolResult> {
  const { ctx, args, adapter, options, snapshot, historyKey, artistInputs } = run;
  const shared = args.geometry as unknown[] | undefined;
  const steps = (args.steps as BatchStep[]).map((step) => {
    const own = step.arguments.geometry ?? [];
    if (!shared || step.tool !== 'draw_strokes' || !Array.isArray(own)) return step;
    return { ...step, arguments: { ...step.arguments, geometry: [...shared, ...own] } };
  });
  const atomic = args.atomic !== false;
  const total = steps.length;
  let revision = run.currentRevision;
  // The tab may be gone by now; the last revision the batch saw is then all there is.
  const currentRevision = async () => {
    try {
      return computeMcpRevision(run.readSnapshot(), await adapter.getHistoryKey(ctx.docId));
    } catch {
      return revision;
    }
  };
  const nothingRan = (problem: string, details: Record<string, unknown> = {}) =>
    errorResult(`${problem} Nothing was changed. Revision ${revision}.`, { ...details, revision, applied: 0, total });
  const invalid = checkBatch(steps, revision, snapshot, options);
  if (invalid) return nothingRan(invalid);

  // Paint alone is staged natively and published at once. Tone layers take fills, not transactions.
  const toneTarget = steps.some((s) => snapshot.layers.find((l) => l.id === s.arguments.layerId)?.isToneLayer);
  if (atomic && !toneTarget && steps.every((s) => (ATOMIC_PAINT_TOOLS as readonly string[]).includes(s.tool))) {
    let receipt;
    try {
      receipt = await runAtomicBatch(steps, {
        ctx, adapter, historyKey,
        expectedRevision: revision,
        revision: computeMcpRevision,
        assertAccess: () => {
          if (options.isRevoked?.()) throw new ToolError(ACCESS_ENDED);
        },
        prepareStrokes: (stepArgs) => prepareStrokes(adapter, stepArgs),
        fallbackCursor: options.cursor ?? 1,
        commit: async (transaction, stepCursors) => {
          const announce = () => {
            if (options.onCursorBatch) {
              for (const group of groupCursorPaths(transaction.operations, stepCursors)) {
                options.onCursorBatch(group.cursor, group.steps, group.action);
              }
            } else {
              options.onCursor?.(transaction.operations.flatMap(cursorPaths));
            }
          };
          const live = await playLive({
            adapter,
            ctx,
            announce,
            options: {
              ...options,
              cursor: stepCursors[0] ?? options.cursor,
              ...(new Set(stepCursors).size > 1 ? { live: false as const } : {}),
            },
            parts: transaction.operations.flatMap((op) => (op.tool === 'draw_strokes' ? [op.params] : [])),
          });
          try {
            return await adapter.paintTransaction(transaction);
          } finally {
            live.end();
          }
        },
      });
    } catch (err) {
      revision = await currentRevision();
      const reason = (err instanceof Error ? err.message : String(err))
        .replace(/(?:[;,]? nothing was applied| Nothing was changed)\.?$/, '')
        .replace(/([^.!?])$/, '$1.');
      return nothingRan(reason, err instanceof ToolError ? err.details : {});
    }
    return run.finishWrite(
      `Applied ${total} step(s).`, receipt.changedLayerIds,
      { applied: total, total, layers: receipt.layers }, receipt.modified, receipt.entryId
    );
  }

  const wasDirty = adapter.isDocumentDirty?.(ctx.docId);
  const layerNames: Record<string, string> = {};
  const painted = new Set<string>();
  /** Steps that ran and that no rollback reaches. */
  const outsideHistory: string[] = [];
  const started = Date.now();
  // Found again by identity: the list of changes drops old ones at its own limit.
  const earlier = agentChanges.get(ctx.docId) ?? [];
  const lastBefore = earlier[earlier.length - 1];
  const revChainBefore = snapshotRevisionChain(ctx.docId);
  let tip = historyPosition(historyKey).entry;
  const inputsAtStart = artistInputs();
  // How much the artist had done when the batch last changed the history.
  let inputs = inputsAtStart;
  let applied = 0;
  let undoable = true;
  let problem: string | null = null;
  const stepCursors = assignStepCursors(steps, options.cursor ?? 1);
  const manyCursors = new Set(stepCursors).size > 1;
  for (const [index, step] of steps.entries()) {
    const label = `Step ${index + 1} (${step.tool})`;
    if (Date.now() - started > BATCH_TIME_BUDGET_MS) {
      problem = `Out of time after ${applied} of ${total} steps. ${atomic ? 'Send fewer steps per call.' : 'Send the rest in another call.'}`;
      break;
    }
    const stepArgs: Args = { ...step.arguments };
    if (stepArgs.newLayer) stepArgs.newLayer = { ...(stepArgs.newLayer as Args) };
    if (stepArgs.region) stepArgs.region = { ...(stepArgs.region as Args) };
    const unknown = [stepArgs, stepArgs.newLayer as Args | undefined, stepArgs.region as Args | undefined].flatMap((at) =>
      LAYER_REFERENCES.flatMap((key) => {
        const ref = at?.[key];
        if (!at || typeof ref !== 'string' || !ref.startsWith('$')) return [];
        at[key] = layerNames[ref.slice(1)] ?? ref;
        return at[key] === ref ? [ref.slice(1)] : [];
      })
    );
    if (unknown.length > 0) {
      problem = `${label}: no earlier step is named ${unknown[0]}.`;
      break;
    }
    if (MCP_WRITE_TOOLS.has(step.tool)) stepArgs.expectedRevision = revision;
    const res = await run.runStep(step.tool, stepArgs, stepCursors[index], manyCursors);
    if (res.isError) {
      problem = `${label}: ${String(res.structuredContent?.error)}`;
      break;
    }
    applied += 1;
    if (res.structuredContent?.undoable === false) undoable = false;
    revision = (res.structuredContent?.revision as string | undefined) ?? revision;
    const made = res.structuredContent?.newLayerId ?? res.structuredContent?.layerId;
    if (step.as && typeof made === 'string') layerNames[step.as] = made;
    if (typeof stepArgs.layerId === 'string') painted.add(stepArgs.layerId);
    // The grid, the symmetry ruler and the tracing guide are editor settings.
    const viewOnly = !MCP_WRITE_TOOLS.has(step.tool)
      || (step.tool === 'canvas_setup' && stepArgs.grid !== undefined)
      || (step.tool === 'ruler_set' && stepArgs.symmetry !== undefined)
      || (step.tool === 'reference_place' && stepArgs.as === 'guide');
    if (viewOnly) outsideHistory.push(`${step.tool} (step ${index + 1})`);
    const now = historyPosition(await adapter.getHistoryKey(ctx.docId)).entry;
    if (now !== tip) {
      tip = now;
      inputs = artistInputs();
    }
  }

  const changes = agentChanges.get(ctx.docId) ?? [];
  const note = () => (undoable ? '' : NOT_UNDOABLE);
  let kept: string | null = null;
  if (problem && atomic) {
    const ran = applied > 0 || changes[changes.length - 1] !== lastBefore;
    const tookBack = ran && historyPosition(await adapter.getHistoryKey(ctx.docId)).entry !== historyPosition(historyKey).entry;
    if (ran) kept = await rollBack(adapter, ctx.docId, historyKey, () => artistInputs() === inputs, options.isRevoked);
    if (kept === null) {
      if (tookBack) adapter.afterAgentEdit(ctx.docId, [...painted]);
      if (artistInputs() === inputsAtStart) restoreRevisionChain(ctx.docId, revChainBefore);
      else breakAgentRevisions(ctx.docId);
      // Saved again only if nothing but this batch touched the document meanwhile.
      if (wasDirty === false && artistInputs() === inputsAtStart) adapter.markDocumentClean?.(ctx.docId);
      revision = await currentRevision();
      const stayed = outsideHistory.length
        ? `Nothing was changed in the drawing, but these ran and stay, as the undo history does not hold them: ${outsideHistory.join(', ')}.`
        : 'Nothing was changed.';
      return errorResult(`${problem} ${stayed} Revision ${revision}.`, { revision, applied: 0, total, layers: {} });
    }
    breakAgentRevisions(ctx.docId);
  }
  joinAgentChanges(ctx.docId, changes.length - 1 - changes.indexOf(lastBefore));
  const details = { revision, applied, total, layers: layerNames, ...(undoable ? {} : { undoable }) };
  if (!problem) return textResult(`Applied ${applied} step(s).${note()} Revision ${revision}.`, details);
  return errorResult(
    `${problem} ${applied} step(s) were applied and stay${kept ? `: ${kept}` : ''}.${note()} Revision ${revision}.`,
    details
  );
}

/** Runs a tool that works on the app rather than on a shared document: there may be none, or it may switch to another. */
async function runAppTool(
  tool: McpTool,
  base: Pick<McpToolContext, 'ctx' | 'args' | 'adapter' | 'options' | 'showCanvas'>
): Promise<McpCallToolResult> {
  if (tool.kind !== 'read') {
    // With nothing open there is no canvas engine to wait for, only the app.
    const busy = await base.adapter.getBusyReason(base.adapter.getActiveDocId() === null);
    if (busy) throw new ToolError(`${busy} Try again in a moment.`, { retryable: true });
  }
  const noDocument = (): never => {
    throw new Error('This tool has no shared document.');
  };
  return tool.run({
    ...base,
    get snapshot(): McpEditorSnapshot {
      return noDocument();
    },
    readSnapshot: noDocument,
    finishWrite: noDocument,
    finishPaint: noDocument,
    colorOf: noDocument,
  });
}

/** Runs one tool call. Never throws: failures become `isError` results. */
export function dispatchMcpTool(
  ctx: McpCallContext,
  name: string,
  rawArgs: unknown,
  editor: McpEditorAdapter,
  options: DispatchOptions = {}
): Promise<McpCallToolResult> {
  // A stroke drawn in parts is judged by its place in the whole as much as close up.
  const input = name === 'stroke_live' && rawArgs && typeof rawArgs === 'object' ? { look: 'both', ...rawArgs } : rawArgs;
  return withLiveView({ ctx, tool: name, input, adapter: editor, options }, (args) =>
    runMcpTool(ctx, name, args, editor, options)
  );
}

/** One call without its picture, which batch steps and `canvas_state` re-entries use. */
async function runMcpTool(
  ctx: McpCallContext,
  name: string,
  rawArgs: unknown,
  editor: McpEditorAdapter,
  options: DispatchOptions
): Promise<McpCallToolResult> {
  const adapter = options.isRevoked ? revocable(editor, options.isRevoked) : editor;
  // Where the history stood when a write began to run, until it has recorded what it changed.
  let unrecordedFrom: string | null = null;
  // Taken before anything is awaited: any input from here on may have made a history entry.
  const artistInputs = () => adapter.getArtistInputCount?.() ?? 0;
  let inputsBefore = artistInputs();
  try {
    if (!isCatalogTool(name)) return errorResult(`Unknown tool "${String(name)}".`);
    const tool = TOOL_MODULES.get(name);
    if (tool?.linkOnly && !options.link) {
      return errorResult(options.noFileConsent
        ? 'The artist has not allowed access to files. Ask them to open the robot button in Aniframe and choose "Allow file access".'
        : 'This tool needs the permanent agent connection.');
    }
    const input = (rawArgs === undefined || rawArgs === null ? {} : rawArgs) as Args;
    const invalid = validateAgainstSchema(input, getToolSchema(name)!);
    if (invalid) return errorResult(invalid);
    // Compact points and shared geometry become point objects here, once, for every paint tool.
    const args = expandPaintArgs(name, input);
    if (name === 'aniframe_guide') return textResult(guideText(args.topic as string | undefined));

    const showCanvas = (docId: string) => runMcpTool({ ...ctx, docId }, 'canvas_state', {}, editor, options);
    if (tool?.needsDocument === false) return await runAppTool(tool, { ctx, args, adapter, options, showCanvas });

    const readSnapshot = () => {
      const active = adapter.getActiveDocId();
      const snap = adapter.getSnapshot();
      if (!active || active !== ctx.docId || !snap || snap.docId !== ctx.docId) {
        throw new ToolError('The shared document is no longer the active tab. Access has ended.');
      }
      return snap;
    };
    let snapshot = readSnapshot();
    const isWrite = MCP_WRITE_TOOLS.has(name);

    // Selecting a layer, frame or colour mid-stroke would end or change the artist's stroke, so
    // those wait too.
    if (isWrite || MCP_EDITOR_TOOLS.has(name)) {
      // Stopping the playback is the one thing that has to work while it plays.
      const busy = await adapter.getBusyReason(false, name === 'animation_play' && args.action === 'stop');
      if (busy) throw new ToolError(`${busy} Try again in a moment.`, { retryable: true });
      snapshot = readSnapshot();
    }

    let historyBefore = '';
    let revisionBefore = '';
    if (isWrite) {
      historyBefore = await adapter.getHistoryKey(ctx.docId);
      const current = computeMcpRevision(snapshot, historyBefore);
      revisionBefore = current;
      snapshot = readSnapshot();
      if (!isRevisionAccepted({
        docId: ctx.docId,
        expectedRevision: args.expectedRevision,
        currentRevision: current,
        tool: name,
        args,
        clientId: ctx.clientId,
        artistInputs: inputsBefore,
      })) {
        throw new ToolError('The document changed since your last read. Call canvas_state and try again.', {
          currentRevision: current,
        });
      }
      // A batch records each of its steps, and agent_undo adds nothing to record.
      if (name !== 'batch_edit' && name !== 'agent_undo') unrecordedFrom = historyBefore;
    }

    const finishWrite = async (
      summary: string,
      changedLayerIds: string[],
      extra: Record<string, unknown> = {},
      changed = true,
      // The history entry a native paint transaction says it added. Exact, unlike comparing history.
      entryId: string | null = null
    ) => {
      if (changed) {
        adapter.afterAgentEdit(ctx.docId, changedLayerIds);
        options.onAgentEdit?.(ctx.docId);
      }
      const after = readSnapshot();
      const historyAfter = await adapter.getHistoryKey(ctx.docId);
      let undoable = true;
      if (entryId) {
        const before = historyPosition(historyBefore).entry;
        addAgentChange(ctx.docId, { entries: 1, before, after: entryId, client: ctx.clientId });
      } else if (changed && name !== 'agent_undo') {
        undoable = artistInputs() === inputsBefore;
        if (undoable) await rememberAgentChange(adapter, ctx.docId, historyBefore, historyAfter, ctx.clientId);
      }
      unrecordedFrom = null;
      const revision = computeMcpRevision(after, historyAfter);
      if (revision !== revisionBefore) {
        const inputsAfter = artistInputs();
        const scope = paintLayerScope(name, args);
        if (inputsAfter === inputsBefore && scope) {
          recordAgentRevision(ctx.docId, {
            from: revisionBefore,
            to: revision,
            clientId: ctx.clientId,
            layers: withFolders([...changedLayerIds, ...scope.targetLayers], after.layers),
            artistInputs: inputsAfter,
          });
        } else {
          breakAgentRevisions(ctx.docId);
        }
      }
      return textResult(
        `${summary}${undoable ? '' : NOT_UNDOABLE} Revision ${revision}.`,
        { revision, ...extra, ...(undoable ? {} : { undoable }) }
      );
    };
    /** Answers a paint tool that may turn out to change no pixels. */
    const finishPaint = (res: { modified: boolean; entryId?: string | null }, layer: LayerItem, done: string, nothing: string) =>
      finishWrite(
        res.modified ? done : nothing,
        res.modified ? [layer.id] : [],
        { modified: res.modified, layerId: layer.id },
        res.modified,
        res.entryId
      );
    const colorOf = (value: unknown) => ((value as string | undefined) ?? adapter.getColors().foreground).toUpperCase();

    const refused = refusePictureCopy(name, args, snapshot, options) ?? refuseSketchEdit(name, args, snapshot);
    if (refused) throw new ToolError(refused);

    const strokeKit: StrokeKit = {
      prepare: (strokeArgs) => prepareStrokes(adapter, strokeArgs),
      shown: () => {
        inputsBefore = artistInputs();
      },
      async takeBack(entry) {
        const changes = agentChanges.get(ctx.docId) ?? [];
        const last = changes[changes.length - 1];
        const tip = historyPosition(await adapter.getHistoryKey(ctx.docId));
        if (!last || last.after !== entry || last.client !== ctx.clientId || tip.entry !== entry) return false;
        const kept = await stepBack(adapter, ctx.docId, last.before, tip, last.entries, () => artistInputs() === inputsBefore);
        if (kept) throw new ToolError(`That part stays, as ${WHY_KEPT[kept]}. Try again in a moment.`, { retryable: true });
        agentChanges.set(ctx.docId, changes.slice(0, -1));
        breakAgentRevisions(ctx.docId);
        // What this call adds now sits on what was below the part taken back.
        historyBefore = await adapter.getHistoryKey(ctx.docId);
        unrecordedFrom = historyBefore;
        return true;
      },
    };

    if (tool) {
      return await tool.run({
        ctx, args, adapter, snapshot, options, readSnapshot, finishWrite, finishPaint, colorOf, showCanvas,
        strokeKit,
      });
    }

    switch (name) {
      case 'canvas_state': {
        const busy = await adapter.getBusyReason();
        const revision = computeMcpRevision(snapshot, await adapter.getHistoryKey(ctx.docId));
        const detail = args.detail === 'full' ? 'full' : 'short';
        const state = describeState(adapter, readSnapshot(), revision, busy, args.layersFrom as number | undefined, detail);
        return textResult(JSON.stringify(state), state);
      }

      case 'canvas_preview': {
        const maxSize = (args.maxSize as number | undefined) ?? MCP_LIMITS.defaultPreviewSize;
        const frame = args.frame as number | undefined;
        if (frame !== undefined) {
          const { totalFrames } = requireTimeline(snapshot);
          if (frame >= totalFrames) throw new ToolError(`The timeline has ${totalFrames} frames (0..${totalFrames - 1}).`);
        }
        const crop = args.crop as McpCrop | undefined;
        if (crop && (crop.x + crop.width > snapshot.width || crop.y + crop.height > snapshot.height)) {
          throw new ToolError(`The crop must fit inside the ${snapshot.width}x${snapshot.height} document.`);
        }
        const enlarge = args.enlarge as number | undefined;
        if (!crop && enlarge !== undefined && enlarge > 1) throw new ToolError(ENLARGE_NEEDS_CROP);
        let missed: Awaited<ReturnType<typeof renderOnGreen>> | null = null;
        let rendered: Awaited<ReturnType<McpEditorAdapter['renderPreview']>>;
        if (args.backing === 'green') {
          // Without paper, on green: the preview render always fills paper in.
          const { timeline } = snapshot;
          const at = timeline ? (frame ?? timeline.currentFrame) : null;
          const cels = timeline && at !== null ? buildCelVisibilityOverrides(timeline, at, new Set(snapshot.layers.map((l) => l.id))) : {};
          const area = crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
          missed = await renderOnGreen(adapter, snapshot, ctx.docId, area, cels, maxSize);
          rendered = { ...missed.image, frame: at };
        } else {
          rendered = await adapter.renderPreview(ctx.docId, maxSize, { frame, crop });
        }
        if (!rendered) throw new ToolError('The preview could not be rendered. The GPU canvas may not be ready.');
        if (Math.max(rendered.width, rendered.height) > MCP_LIMITS.maxPreviewSize) {
          throw new ToolError('The preview came back larger than allowed.');
        }
        snapshot = readSnapshot();
        // Pinned drawings guide the current drawing, so another frame and the paper-free view leave them out.
        const current = frame === undefined || frame === snapshot.timeline?.currentFrame;
        const pinned = current && args.backing !== 'green'
          ? await overLightTable(adapter, ctx.docId, snapshot, { ...rendered, rgba: new Uint8ClampedArray(rendered.rgba) },
              crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height })
          : null;
        const pixels = (args.pixels as PixelMode | undefined) ?? 'sharp';
        const factor = crop ? enlargement(crop, maxSize, enlarge, pixels) : 1;
        const image = { ...enlargeRgba(pinned?.image ?? rendered, factor, pixels), frame: rendered.frame };
        const png = encodeRgbaPng(image.width, image.height, image.rgba);
        const scale = factor > 1 ? factor : image.width / (crop?.width ?? snapshot.width);
        const meta = {
          width: image.width,
          height: image.height,
          documentWidth: snapshot.width,
          documentHeight: snapshot.height,
          scale,
          frame: image.frame,
          ...(crop ? { crop } : {}),
          ...(missed && { coverage: missed.coverage }),
        };
        const guides = pinned?.shown
          ? ` ${pinned.shown} light table drawing(s) are shown translucent over it; they are not artwork.`
          : '';
        const notes = `${factor > 1 ? ` Enlarged ${pixels}.` : ''}${missed ? ` ${missed.text}` : ''}${guides}`;
        return {
          content: [
            { type: 'image', data: bytesToBase64(png), mimeType: 'image/png' },
            { type: 'text', text: `${mapping(image, snapshot, crop, scale)}${notes}` },
          ],
          structuredContent: meta,
        };
      }

      case 'color_state': {
        const { palettes, ...colors } = adapter.getColors();
        const wanted = args.paletteId as string | undefined;
        const shown = palettes.find((p) => (wanted === undefined ? p.active : p.id === wanted));
        if (wanted !== undefined && !shown) throw new ToolError(`Palette "${wanted}" does not exist.`);
        const state = {
          ...colors,
          colorMode: snapshot.colorMode,
          palettes: palettes.map((p) => ({ id: p.id, name: p.name, active: p.active, count: p.colors.length })),
          palette: shown ? { id: shown.id, name: shown.name, colors: shown.colors } : null,
        };
        return textResult(JSON.stringify(state), state);
      }

      case 'color_set': {
        const slots = (['foreground', 'background'] as const).filter((slot) => args[slot] !== undefined);
        if (slots.length === 0) throw new ToolError('Give foreground, background or both.');
        for (const slot of slots) adapter.setColor(slot, args[slot] as string);
        const { foreground, background } = adapter.getColors();
        return textResult(`Foreground ${foreground}, background ${background}.`, { foreground, background });
      }

      case 'color_pick': {
        const x = args.x as number;
        const y = args.y as number;
        if (x < 0 || y < 0 || x >= snapshot.width || y >= snapshot.height) {
          throw new ToolError('The point must be inside the document.');
        }
        const from = args.layerId === undefined ? null : findLayer(snapshot, args.layerId as string);
        options.onCursor?.([[{ x, y }]]);
        const picked = await adapter.pickColor(ctx.docId, {
          x, y, layerId: from?.id ?? null, radius: (args.radius as number | undefined) ?? 0,
        });
        const use = args.use as 'foreground' | 'background' | undefined;
        if (use && picked.opacity > 0) adapter.setColor(use, picked.color);
        return textResult(
          picked.opacity > 0
            ? `The colour at (${x}, ${y}) is ${picked.color}${use ? `, now the ${use} colour` : ''}.`
            : `Nothing is painted at (${x}, ${y}).`,
          { ...picked }
        );
      }

      case 'palette_create': {
        const name = (args.name as string).trim();
        if (!name) throw new ToolError('The palette name cannot be blank.');
        const palette = adapter.createPalette(
          name,
          (args.colors as Array<{ color: string; name?: string }>).map((c) => ({ hex: c.color, name: c.name }))
        );
        if (!palette) throw new ToolError('The artist has the most palettes Aniframe can keep. Ask them to delete one first.');
        return textResult(`Saved palette "${palette.name}" with ${palette.colors.length} colour(s).`, {
          paletteId: palette.id,
          name: palette.name,
        });
      }

      case 'brush_list': {
        const brushes = adapter.listBrushes(args.category as McpBrushCategory | undefined);
        return textResult(JSON.stringify(brushes), { brushes });
      }

      case 'draw_strokes': {
        const { layer } = paintTarget(adapter, snapshot, args.layerId as string);
        const { strokes, tips } = await prepareStrokes(adapter, args);
        const live = await playLive({ adapter, options, ctx, parts: [{ layerId: layer.id, strokes }] });
        // Input while the ink was shown changed nothing, or the play would have stopped.
        if (live.played) inputsBefore = artistInputs();
        let res;
        try {
          res = await adapter.drawStrokes(ctx, layer.id, strokes, tips);
        } finally {
          live.end();
        }
        if (!res.modified) return finishWrite('The strokes did not change any pixels.', [], { modified: false }, false);
        return finishWrite(`Drew ${strokes.length} stroke(s) on "${layer.name}".`, [layer.id], { modified: true, layerId: layer.id });
      }

      case 'draw_path': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const anchors = args.anchors as Array<DocPoint & { handleIn?: DocPoint; handleOut?: DocPoint }>;
        options.onCursor?.([anchors.map(({ x, y }) => ({ x, y }))]);
        const res = await adapter.drawPath(ctx.docId, {
          layerId: layer.id,
          anchors: anchors.map((a) => ({
            x: a.x,
            y: a.y,
            handleIn: a.handleIn ? pair(a.handleIn) : null,
            handleOut: a.handleOut ? pair(a.handleOut) : null,
          })),
          closed: (args.closed as boolean | undefined) ?? false,
          mode: (args.mode as McpPathRequest['mode'] | undefined) ?? 'stroke',
          strokeColor: colorOf(args.strokeColor),
          fillColor: colorOf(args.fillColor),
          strokeWidth: (args.strokeWidth as number | undefined) ?? 4,
          opacity: (args.opacity as number | undefined) ?? 1,
        });
        return finishPaint(res, layer, `Drew a path on "${layer.name}".`, 'The path did not change any pixels.');
      }

      case 'draw_shape': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const start = args.start as { x: number; y: number };
        const end = args.end as { x: number; y: number };
        const mode = (args.mode as McpShapeRequest['mode'] | undefined) ?? 'stroke';
        options.onCursor?.([[start, end]]);
        const res = await adapter.drawShape(ctx.docId, {
          layerId: layer.id,
          kind: args.kind as McpShapeRequest['kind'],
          start: [start.x, start.y],
          end: [end.x, end.y],
          mode,
          strokeColor: colorOf(args.strokeColor),
          fillColor: colorOf(args.fillColor ?? args.strokeColor),
          strokeWidth: (args.strokeWidth as number | undefined) ?? 4,
          opacity: Math.max(0.01, (args.opacity as number | undefined) ?? 1),
          cornerRadius: args.cornerRadius as number | undefined,
          polygonSides: (args.polygonSides as number | undefined) ?? (args.kind === 'star' ? 5 : undefined),
          starInnerRatio: args.starInnerRatio as number | undefined,
          dashed: args.dashed as boolean | undefined,
        });
        return finishPaint(res, layer, `Drew a ${String(args.kind)} on "${layer.name}".`, 'The shape did not change any pixels.');
      }

      case 'fill_area': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const x = args.x as number;
        const y = args.y as number;
        if (x < 0 || y < 0 || x >= snapshot.width || y >= snapshot.height) {
          throw new ToolError('The fill point must be inside the document.');
        }
        const source = resolveFillBoundarySource(snapshot, args, hiddenCels(snapshot.timeline, layer.id));
        options.onCursor?.([[{ x, y }]]);
        const res = await adapter.fillArea(ctx.docId, {
          layerId: layer.id,
          x,
          y,
          color: colorOf(args.color),
          tolerance: (args.tolerance as number | undefined) ?? 32,
          opacity: (args.opacity as number | undefined) ?? 1,
          closeGap: (args.closeGap as number | undefined) ?? 0,
          expand: (args.expand as number | undefined) ?? 0,
          ...source,
        });
        return finishPaint(res, layer, `Filled an area on "${layer.name}".`, 'The fill did not change any pixels.');
      }

      case 'fill_polygon': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const points = args.points as DocPoint[];
        options.onCursor?.([points]);
        const res = await adapter.fillPolygon(ctx.docId, {
          layerId: layer.id,
          points: points.map(pair),
          color: colorOf(args.color),
          opacity: (args.opacity as number | undefined) ?? 1,
        });
        return finishPaint(res, layer, `Filled an outline on "${layer.name}".`, 'The fill did not change any pixels.');
      }

      case 'gradient_fill': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const start = args.start as DocPoint;
        const end = args.end as DocPoint;
        const region = parseRegion(args.region);
        options.onCursor?.([[start, end]]);
        const res = await adapter.fillGradient(
          ctx.docId,
          {
            layerId: layer.id,
            kind: (args.kind as McpGradientRequest['kind'] | undefined) ?? 'linear',
            start: pair(start),
            end: pair(end),
            stops: parseStops(args.stops),
            blend: (args.blend as McpGradientRequest['blend'] | undefined) ?? 'normal',
            repeat: (args.repeat as McpGradientRequest['repeat'] | undefined) ?? 'clamp',
            opacity: (args.opacity as number | undefined) ?? 1,
          },
          region
        );
        return finishPaint(res, layer, `Painted a gradient on "${layer.name}".`, 'The gradient did not change any pixels.');
      }

      case 'retouch_stroke': {
        // Staged natively by layer ID: the editor's retouch tool only paints the active layer.
        const { layer } = paintTarget(adapter, snapshot, args.layerId as string);
        const operation = preparePaint(name, { ...args, layerId: layer.id }, adapter.getColors().foreground);
        options.onCursor?.(cursorPaths(operation));
        // The receipt names the entry it added, so a failure must not be guessed from the history.
        unrecordedFrom = null;
        const res = await adapter
          .paintTransaction({ ...ctx, historyKey: historyBefore, operations: [operation], tips: [] })
          .catch((err: unknown) => {
            const reason = (err instanceof Error ? err.message : String(err)).replace(/^Step 1: /, '');
            throw new ToolError(`The retouch was refused and nothing was changed: ${reason}`);
          });
        return finishPaint(res, layer, `Retouched "${layer.name}" (${String(args.effect)}).`, 'The retouch did not change any pixels.');
      }

      case 'region_edit': {
        const kind = args.action as McpRegionAction['kind'];
        // A lifted region becomes a layer of its own and takes the selection, so its cel must be in view.
        const layer = kind === 'move_to_new_layer'
          ? requirePaintableLayer(adapter, snapshot, args.layerId as string)
          : celTarget(adapter, snapshot, args.layerId as string).layer;
        if (kind !== 'fill' && (args.color !== undefined || args.opacity !== undefined)) {
          throw new ToolError('color and opacity only apply to the fill action.');
        }
        const action: McpRegionAction =
          kind === 'fill' ? { kind, color: colorOf(args.color), opacity: (args.opacity as number | undefined) ?? 1 } : { kind };
        const { modified, newLayerId } = await adapter.editRegion(ctx.docId, layer.id, parseRegion(args.region)!, action);
        if (!modified) return finishWrite('The region edit did not change any pixels.', [], { modified, layerId: layer.id }, false);
        return finishWrite(
          newLayerId ? `Moved the region to new layer ${newLayerId}.` : `Edited a region of "${layer.name}" (${kind}).`,
          newLayerId ? [layer.id, newLayerId] : [layer.id],
          { modified, layerId: layer.id, ...(newLayerId ? { newLayerId } : {}) }
        );
      }

      case 'layer_adjust': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        const res = await adapter.adjustLayer(ctx.docId, layer.id, parseAdjustment(args), parseRegion(args.region));
        return finishPaint(res, layer, `Applied ${String(args.effect)} to "${layer.name}".`, 'The adjustment did not change any pixels.');
      }

      case 'layer_transform': {
        const layer = findLayer(snapshot, args.layerId as string);
        const layerIds = isFolderLikeLayer(layer)
          ? getFolderDescendantIds(snapshot.layers, layer.id).filter((id) => !isFolderLikeLayer(findLayer(snapshot, id)))
          : [layer.id];
        // Every layer has to be able to move, or the drawing would come apart.
        for (const id of layerIds) celTarget(adapter, snapshot, id);
        if (layerIds.length === 0) throw new ToolError(`Folder "${layer.name}" is empty.`);
        if (args.region !== undefined && isFolderLikeLayer(layer)) throw new ToolError('A region works on one layer, not on a folder.');
        const res = await adapter.transformLayer(ctx.docId, {
          layerIds,
          translateX: (args.translateX as number | undefined) ?? 0,
          translateY: (args.translateY as number | undefined) ?? 0,
          scaleX: ((args.scale as number | undefined) ?? 1) * ((args.scaleX as number | undefined) ?? 1),
          scaleY: ((args.scale as number | undefined) ?? 1) * ((args.scaleY as number | undefined) ?? 1),
          rotationRadians: (((args.rotationDegrees as number | undefined) ?? 0) * Math.PI) / 180,
          flipX: (args.flipHorizontal as boolean | undefined) ?? false,
          flipY: (args.flipVertical as boolean | undefined) ?? false,
          region: parseRegion(args.region),
        }, options.onCursor);
        if (!res.modified) return finishPaint(res, layer, '', 'The transform did not change any pixels.');
        return finishWrite(`Transformed "${layer.name}".`, layerIds, { modified: true, layerId: layer.id });
      }

      case 'layer_create': {
        const above = args.aboveLayerId as string | null;
        if (above !== null) {
          const target = findLayer(snapshot, above);
          const parent = target.parentId ? snapshot.layers.find((l) => l.id === target.parentId) : undefined;
          if (parent && isLockedWithAncestors(snapshot, parent)) {
            throw new ToolError('That folder is locked by the artist.');
          }
        }
        const name = (args.name as string).trim();
        if (!name) throw new ToolError('The layer name cannot be blank.');
        const kind = (args.kind as 'raster' | 'folder' | undefined) ?? 'raster';
        const { layerId } = await adapter.createLayer(ctx.docId, name, above, kind);
        return finishWrite(`Created ${kind === 'folder' ? 'folder' : 'layer'} "${name}".`, [], { layerId });
      }

      case 'layer_select': {
        const layer = findLayer(snapshot, args.layerId as string);
        adapter.selectLayer(ctx.docId, layer.id);
        return textResult(`Selected "${layer.name}".`, { activeLayerId: layer.id });
      }

      case 'layer_update': {
        const layer = findLayer(snapshot, args.layerId as string);
        if (isLockedWithAncestors(snapshot, layer)) throw new ToolError(`Layer "${layer.name}" is locked by the artist.`);
        if (isBackgroundLayer(layer)) throw new ToolError('The Background paper layer is reserved for the artist.');
        const patch: McpLayerPatch = {};
        if (typeof args.name === 'string') {
          const trimmed = args.name.trim();
          if (!trimmed) throw new ToolError('The layer name cannot be blank.');
          patch.name = trimmed;
        }
        if (typeof args.opacity === 'number') patch.opacity = args.opacity;
        if (typeof args.visible === 'boolean') patch.visible = args.visible;
        if (args.blendMode !== undefined) {
          if (args.blendMode === 'pass-through' && !isFolderLikeLayer(layer)) {
            throw new ToolError('Only folders can use the pass-through blend mode.');
          }
          patch.blendMode = args.blendMode as BlendMode;
        }
        if (typeof args.alphaLocked === 'boolean') patch.alphaLocked = args.alphaLocked;
        if (typeof args.clipped === 'boolean') patch.clipped = args.clipped;
        if (typeof args.isReference === 'boolean') patch.isReference = args.isReference;
        if (Object.keys(patch).length === 0) {
          throw new ToolError('Give at least one of name, opacity, visible, blendMode, alphaLocked, clipped or isReference.');
        }
        await adapter.updateLayer(ctx.docId, layer.id, patch);
        return finishWrite(`Updated "${patch.name ?? layer.name}".`, [], { layerId: layer.id });
      }

      case 'layer_duplicate': {
        const layer = requireArrangeableLayer(snapshot, args.layerId as string, 'Use cel_duplicate instead.');
        if (layer.type !== 'raster') throw new ToolError('Only raster layers can be duplicated.');
        const copy = await adapter.duplicateLayer(ctx.docId, layer.id);
        return finishWrite(`Duplicated "${layer.name}" as "${copy.name}".`, [copy.layerId], { layerId: copy.layerId });
      }

      case 'layer_move': {
        const layer = findLayer(snapshot, args.layerId as string);
        const target = findLayer(snapshot, args.targetLayerId as string);
        const position = args.position as 'above' | 'below' | 'inside';
        if (isBackgroundLayer(layer) || (isBackgroundLayer(target) && position !== 'above')) {
          throw new ToolError('The Background paper layer stays at the bottom.');
        }
        if (isLockedWithAncestors(snapshot, layer)) throw new ToolError(`Layer "${layer.name}" is locked by the artist.`);
        if (position === 'inside' && !isFolderLikeLayer(target)) throw new ToolError(`"${target.name}" is not a folder.`);
        const folder = position === 'inside' ? target : snapshot.layers.find((l) => l.id === target.parentId);
        if (folder && isLockedWithAncestors(snapshot, folder)) throw new ToolError('That folder is locked by the artist.');
        const next = computeBatchReorderLayers(snapshot.layers, [], layer.id, target.id, position);
        if (next === snapshot.layers) throw new ToolError('A layer cannot be moved next to or into itself.');
        await adapter.arrangeLayers(ctx.docId, next);
        return finishWrite(`Moved "${layer.name}" ${position} "${target.name}".`, [], { layerId: layer.id });
      }

      case 'layer_merge_down': {
        const layer = requirePaintableLayer(adapter, snapshot, args.layerId as string);
        requireArrangeableLayer(snapshot, layer.id, 'Merging it would break the timeline.');
        const below = snapshot.layers.slice(snapshot.layers.indexOf(layer) + 1).find((l) => l.type === 'raster');
        if (!below) throw new ToolError(`There is no raster layer below "${layer.name}".`);
        requirePaintableLayer(adapter, snapshot, below.id);
        if (below.parentId !== layer.parentId) {
          throw new ToolError(`"${below.name}" is in a different folder. Move the layers next to each other first.`);
        }
        await adapter.mergeLayerDown(ctx.docId, layer.id);
        return finishWrite(`Merged "${layer.name}" into "${below.name}".`, [below.id], { layerId: below.id });
      }

      case 'layer_clear': {
        const { layer } = celTarget(adapter, snapshot, args.layerId as string);
        await adapter.clearLayer(ctx.docId, layer.id);
        return finishWrite(`Cleared "${layer.name}".`, [layer.id], { layerId: layer.id });
      }

      case 'layer_delete': {
        const layer = requireArrangeableLayer(snapshot, args.layerId as string, 'Use cel_delete instead.');
        const removed = new Set([layer.id, ...getFolderDescendantIds(snapshot.layers, layer.id)]);
        for (const id of removed) requireArrangeableLayer(snapshot, id, 'Move it out of the folder first.');
        if (!snapshot.layers.some((l) => l.type === 'raster' && !isBackgroundLayer(l) && !removed.has(l.id))) {
          throw new ToolError('This would leave nothing to draw on. Use layer_clear, or create another layer first.');
        }
        await adapter.deleteLayer(ctx.docId, layer.id);
        return finishWrite(`Deleted "${layer.name}".`, [], { deletedLayerIds: [...removed] });
      }

      case 'text_add': {
        const text = args.text as string;
        if (!text.trim()) throw new ToolError('The text cannot be blank.');
        const { layerId } = await adapter.addText(ctx.docId, {
          text,
          x: args.x as number,
          y: args.y as number,
          size: (args.size as number | undefined) ?? 36,
          color: colorOf(args.color),
          fontFamily: args.fontFamily as string | undefined,
          bold: (args.bold as boolean | undefined) ?? false,
          italic: (args.italic as boolean | undefined) ?? false,
          align: (args.align as McpTextRequest['align'] | undefined) ?? 'left',
          vertical: (args.vertical as boolean | undefined) ?? false,
          maxWidth: (args.maxWidth as number | undefined) ?? null,
          outline: args.outlineColor
            ? { color: (args.outlineColor as string).toUpperCase(), width: (args.outlineWidth as number | undefined) ?? 3 }
            : null,
        });
        options.onCursor?.([[{ x: args.x as number, y: args.y as number }]]);
        return finishWrite('Added a text layer.', [layerId], { layerId });
      }

      case 'batch_edit':
        return await runBatch({
          ctx, args, adapter, options, snapshot, readSnapshot, finishWrite, artistInputs,
          historyKey: historyBefore,
          currentRevision: revisionBefore,
          runStep: (stepTool, stepArgs, stepCursor, manyCursors) => runMcpTool(ctx, stepTool, stepArgs, editor, {
            ...options,
            cursor: stepCursor,
            ...(manyCursors ? { live: false as const } : {}),
            onCursor: options.onCursorBatch
              ? (steps) => options.onCursorBatch!(stepCursor, steps, stepTool)
              : options.onCursor,
          }),
        });

      case 'agent_undo': {
        const changes = agentChanges.get(ctx.docId) ?? [];
        const last = changes[changes.length - 1];
        if (!last || last.after !== historyPosition(historyBefore).entry) {
          throw new ToolError('There is no agent change to undo, or the artist has changed something since. Only the artist can undo further.');
        }
        if (last.client !== ctx.clientId) {
          throw new ToolError('The latest change was made by another agent. Only that agent or the artist can undo it.');
        }
        const tip = { index: historyPosition(historyBefore).index, entry: last.after };
        const kept = await stepBack(adapter, ctx.docId, last.before, tip, last.entries, () => artistInputs() === inputsBefore);
        if (kept === 'too-long') throw new ToolError('That change is longer than the undo history the artist keeps.');
        if (kept === 'changed') {
          throw new ToolError('There is no agent change to undo, or the artist has changed something since. Only the artist can undo further.');
        }
        if (kept === 'artist') {
          throw new ToolError('The artist started working, so nothing was undone. Read canvas_state and try again.', { retryable: true });
        }
        if (kept === 'failed') throw new ToolError('The change could not be undone.');
        agentChanges.set(ctx.docId, changes.slice(0, -1));
        breakAgentRevisions(ctx.docId);
        return finishWrite('Undid your latest change.', [], {});
      }

      case 'frame_select': {
        const tl = requireTimeline(snapshot);
        const f = args.frame as number;
        if (f >= tl.totalFrames) throw new ToolError(`The timeline has ${tl.totalFrames} frames (0..${tl.totalFrames - 1}).`);
        const { activeLayerId } = await adapter.selectFrame(ctx.docId, f);
        readSnapshot();
        // The cel of the track the artist works in, which is the one that became active.
        const cel = trackView(tl).cels[f] ?? null;
        return textResult(`Frame ${f} is current. Cel layer: ${cel ?? 'none'}.`, {
          currentFrame: f,
          activeLayerId,
          celLayerId: cel,
        });
      }

      case 'cel_create': {
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        requireTrack(requireTimeline(snapshot), track);
        const res = await adapter.createCel(ctx.docId, args.frame as number, track);
        return finishWrite(`Created cel layer ${res.layerId} at frame ${res.startFrame} for ${res.duration} frames.`, [], { ...res });
      }

      case 'cel_assign': {
        const tl = requireTimeline(snapshot);
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        const targetTrack = requireTrack(tl, track);
        const id = args.layerId as string;
        const layer = findLayer(snapshot, id);
        if (isBackgroundLayer(layer)) {
          throw new ToolError('The Background paper layer cannot be assigned as a cel. Nothing was changed.');
        }
        if (isLockedWithAncestors(snapshot, layer)) {
          throw new ToolError(`Layer "${layer.name}" is locked by the artist. Nothing was changed.`);
        }
        const exposedTrackId = findExposedTrackOfLayer(tl, id);
        const unassigned = isUnassignedCel(tl, id);
        if (exposedTrackId && exposedTrackId !== track) {
          const owner = requireTrack(tl, exposedTrackId);
          throw new ToolError(
            `Layer "${layer.name}" belongs to track "${trackName(owner)}", not "${trackName(targetTrack)}". Pass track "${exposedTrackId}", or unassign it first. Nothing was changed.`
          );
        }
        if (!exposedTrackId && !unassigned) {
          throw new ToolError(
            `Layer "${layer.name}" is not an animation cel or unassigned drawing. Create a cel with cel_create, or reuse an existing cel layer ID from canvas_state. Nothing was changed.`
          );
        }
        const valid = new Set(snapshot.layers.map((l) => l.id));
        const res = assignExistingCelAtFrame(
          tl,
          track,
          args.frame as number,
          id,
          args.duration as number | undefined,
          valid
        );
        if (!res) {
          throw new ToolError(`Assigning "${layer.name}" at frame ${args.frame} does not fit in ${MCP_LIMITS.maxFrames} frames. Nothing was changed.`);
        }
        const next = track === getActiveTrackId(tl) ? res.timeline : { ...res.timeline, currentFrame: tl.currentFrame };
        await adapter.setTimeline(ctx.docId, next, `Agent: assign ${layer.name} at frame ${res.startFrame}`);
        const sharedNote = res.reused
          ? ' This drawing is reused across multiple frames — editing it changes every exposure.'
          : '';
        return finishWrite(
          `Assigned "${layer.name}" (${id}) to frame ${res.startFrame} for ${res.duration} frame(s).${sharedNote}`,
          [],
          {
            layerId: id,
            layerName: layer.name,
            startFrame: res.startFrame,
            duration: res.duration,
            reused: res.reused,
            wasUnassigned: res.wasUnassigned,
          }
        );
      }

      case 'cel_duplicate': {
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        const { span } = requireSpanAt(snapshot, args.frame as number, track);
        const source = findLayer(snapshot, span.layerId);
        if (isLockedWithAncestors(snapshot, source)) throw new ToolError(`Cel "${source.name}" is locked by the artist.`);
        const res = await adapter.duplicateCel(ctx.docId, args.frame as number, track);
        return finishWrite(`Duplicated the cel into frame ${res.startFrame}.`, [res.layerId], { ...res, sourceLayerId: span.layerId });
      }

      case 'cel_hold': {
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        const { tl, view, span, valid } = requireSpanAt(snapshot, args.frame as number, track);
        const duration = args.duration as number;
        const next = setCelSpanDuration(view, args.frame as number, duration, valid);
        const updated = getCelSpanAtFrame(next, span.startFrame, valid);
        if (next === view || !updated) {
          if (span.duration === duration) {
            return finishWrite('The cel already has that hold.', [], { startFrame: span.startFrame, duration }, false);
          }
          throw new ToolError(`The hold does not fit in ${MCP_LIMITS.maxFrames} frames.`);
        }
        if (updated.duration !== duration) {
          throw new ToolError(`A hold of ${duration} frames does not fit in ${MCP_LIMITS.maxFrames}: the longest that fits is ${updated.duration} frames. Nothing was changed.`);
        }
        await adapter.setTimeline(ctx.docId, agentTrackEdit(tl, track, next), `Agent: hold frame ${span.startFrame}`);
        return finishWrite(`The cel at frame ${span.startFrame} now holds for ${updated.duration} frame(s).`, [], {
          layerId: span.layerId,
          startFrame: span.startFrame,
          duration: updated.duration,
        });
      }

      case 'cel_move': {
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        const { tl, view, span, valid } = requireSpanAt(snapshot, args.frame as number, track);
        const to = args.toFrame as number;
        const toTrack = (args.toTrack as string | undefined) ?? track;
        const gap: MoveCelGapMode = (args.gap as MoveCelGapMode | undefined) ?? 'hold';
        requireTrack(tl, toTrack);
        if (toTrack === track && to === span.startFrame) return finishWrite('The cel is already there.', [], { startFrame: to, gap }, false);
        const cel = findLayer(snapshot, span.layerId);
        // Changing track moves the layer too.
        if (toTrack !== track && isLockedWithAncestors(snapshot, cel)) throw new ToolError(`Cel "${cel.name}" is locked by the artist.`);
        const spansBefore = getCelSpans(view, valid);
        const next = toTrack === track
          ? moveCelSpan(view, args.frame as number, to, valid, gap)
          : moveCelToTrack(tl, track, args.frame as number, toTrack, to, valid);
        if (!next || next === view) throw new ToolError('The cel could not be moved there.');
        // Within one track `next` is that track's view; a change of track gives the whole timeline.
        const after = toTrack === track ? next : trackView(next, toTrack);
        const spansAfter = getCelSpans(after, valid);
        const atTarget = getCelSpanAtFrame(after, to, valid);
        const moved =
          (atTarget && atTarget.layerId === span.layerId && atTarget.startFrame === to ? atTarget : null) ??
          spansAfter.find(
            (s) =>
              s.layerId === span.layerId &&
              !spansBefore.some((b) => b.layerId === s.layerId && b.startFrame === s.startFrame && b.startFrame !== span.startFrame)
          ) ??
          spansAfter.find((s) => s.layerId === span.layerId);
        if (moved && moved.startFrame !== to) {
          throw new ToolError(`Moving the cel to frame ${to} would put it on frame ${moved.startFrame} instead, because other cels shift to make room. Nothing was changed.`);
        }
        await adapter.setTimeline(
          ctx.docId,
          toTrack === track ? agentTrackEdit(tl, track, next) : next,
          `Agent: move cel to frame ${to}`
        );

        const finalStart = moved?.startFrame ?? to;
        const finalDuration = moved?.duration ?? span.duration;
        const sideEffects: string[] = [];
        if (finalDuration !== span.duration) {
          sideEffects.push(
            `${finalDuration < span.duration ? 'Shortened' : 'Extended'} moved cel from ${span.duration} to ${finalDuration} frame(s).`
          );
        }
        if (toTrack === track) {
          const prevIdx = spansBefore.findIndex((s) => s.startFrame === span.startFrame) - 1;
          const prevBefore = prevIdx >= 0 ? spansBefore[prevIdx] : null;
          const prevAfter = prevBefore
            ? spansAfter.find((s) => s.layerId === prevBefore.layerId && s.startFrame === prevBefore.startFrame)
            : null;
          if (prevBefore && prevAfter && prevAfter.duration !== prevBefore.duration) {
            sideEffects.push(
              `${prevAfter.duration > prevBefore.duration ? 'Extended' : 'Shortened'} previous cel at frame ${prevAfter.startFrame} from ${prevBefore.duration} to ${prevAfter.duration} frame(s).`
            );
          }
          const shiftedCount = spansBefore.filter((b) => {
            if (b.startFrame === span.startFrame) return false;
            return !spansAfter.some((a) => a.layerId === b.layerId && a.startFrame === b.startFrame);
          }).length;
          if (shiftedCount > 0) {
            sideEffects.push(`Shifted ${shiftedCount} other cel(s).`);
          }
          if (after.totalFrames !== tl.totalFrames) {
            sideEffects.push(`Length is now ${after.totalFrames} frames.`);
          }
        }
        const summary = [`Moved the cel to frame ${finalStart} (hold ${finalDuration} frame(s)).`, ...sideEffects].join(' ');
        return finishWrite(summary, [], {
          layerId: span.layerId,
          startFrame: finalStart,
          duration: finalDuration,
          gap,
        });
      }

      case 'cel_delete': {
        const track = (args.track as string | undefined) ?? MAIN_TRACK_ID;
        const { view, span, valid } = requireSpanAt(snapshot, args.frame as number, track);
        const cel = findLayer(snapshot, span.layerId);
        if (isLockedWithAncestors(snapshot, cel)) throw new ToolError(`Cel "${cel.name}" is locked by the artist.`);
        const keepDrawing = args.keepDrawing !== false;
        const exposureCount = getCelSpans(view, valid).filter((s) => s.layerId === span.layerId).length;
        await adapter.deleteCel(ctx.docId, span.startFrame, track, keepDrawing);
        if (keepDrawing) {
          const stillShown = exposureCount > 1;
          const note = stillShown
            ? `Drawing "${cel.name}" (${span.layerId}) stays shown on its other frame(s).`
            : `Kept drawing "${cel.name}" (${span.layerId}) unassigned; reuse it with cel_assign.`;
          return finishWrite(`Unassigned the cel at frame ${span.startFrame}. ${note}`, [], {
            layerId: span.layerId,
            layerName: cel.name,
            startFrame: span.startFrame,
            duration: span.duration,
            keptDrawing: true,
            unassigned: !stillShown,
          });
        }
        return finishWrite(`Deleted the cel at frame ${span.startFrame}.`, [], {
          layerId: span.layerId,
          startFrame: span.startFrame,
          duration: span.duration,
          keptDrawing: false,
        });
      }

      case 'timeline_set_length': {
        const tl = requireTimeline(snapshot);
        const frames = args.frames as number;
        if (frames === tl.totalFrames) return finishWrite(`Already ${frames} frames long.`, [], { frames }, false);
        const cut = findFrameAtOrAfter(tl, frames);
        if (cut !== null) {
          throw new ToolError(`Frame ${cut} still shows a cel. Shorten it with cel_hold, or move or delete it first.`);
        }
        await adapter.setTimeline(
          ctx.docId,
          { ...tl, totalFrames: frames, currentFrame: Math.min(tl.currentFrame, frames - 1), isPlaying: false },
          `Agent: ${frames} frames`
        );
        return finishWrite(`The animation is now ${frames} frames long.`, [], { frames });
      }

      case 'onion_skin_set': {
        const tl = requireTimeline(snapshot);
        const onionSkin = {
          ...tl.onionSkin,
          enabled: args.enabled as boolean,
          prevFrames: (args.previousFrames as number | undefined) ?? tl.onionSkin.prevFrames,
          nextFrames: (args.nextFrames as number | undefined) ?? tl.onionSkin.nextFrames,
          opacity: (args.opacity as number | undefined) ?? tl.onionSkin.opacity,
        };
        await adapter.setTimeline(ctx.docId, { ...tl, onionSkin }, 'Agent: onion skin');
        return finishWrite(`Onion skin is ${onionSkin.enabled ? 'on' : 'off'}.`, [], {
          enabled: onionSkin.enabled, previousFrames: onionSkin.prevFrames, nextFrames: onionSkin.nextFrames,
        });
      }

      case 'timeline_set_fps': {
        const tl = requireTimeline(snapshot);
        const fps = args.fps as number;
        if (tl.fps === fps) return finishWrite(`Already ${fps} fps.`, [], { fps }, false);
        await adapter.setTimeline(ctx.docId, { ...tl, fps, isPlaying: false }, `Agent: ${fps} fps`);
        return finishWrite(`Playback is now ${fps} fps.`, [], { fps });
      }

      default:
        return errorResult(`Unknown tool "${name}".`);
    }
  } catch (err) {
    if (unrecordedFrom !== null) {
      // The call failed after committing something: the artist must be able to save it, and agent_undo to take it back.
      try {
        const after = await adapter.getHistoryKey(ctx.docId);
        if (historyPosition(after).entry !== historyPosition(unrecordedFrom).entry) {
          adapter.afterAgentEdit(ctx.docId, []);
          options.onAgentEdit?.(ctx.docId);
          breakAgentRevisions(ctx.docId);
          // A refused commit added nothing of the agent's, and neither does input during the call.
          if (artistInputs() === inputsBefore && !String(err).includes('nothing was applied')) {
            await rememberAgentChange(adapter, ctx.docId, unrecordedFrom, after, ctx.clientId);
          }
        }
      } catch {
        // The first error is the one to report.
      }
    }
    if (err instanceof ToolError) return errorResult(err.message, err.details);
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(`The editor could not complete this call: ${message}`);
  }
}
