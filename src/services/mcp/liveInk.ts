/**
 * Shows an agent's strokes as they are drawn: a draft of the ink grows along each path with one
 * nib at its tip, and the commit then takes its place.
 *
 * The drafts are the engine's previews of a collaborator's stroke, under a peer of their own.
 * They are in no layer, file, export, thumbnail or undo step.
 */
import { recoveryService } from '../recoveryService';
import { buildCelVisibilityOverrides } from '../../utils/animationEngine';
import {
  nativeCollabRemoteStrokeChunk,
  nativeCollabRemoteStrokeDispose,
  nativeCollabRemoteStrokeStart,
  subscribeNativeCamera,
  subscribeNativeStrokeCommitted,
  type NativeRemoteStrokePoint,
  type NativeRemoteStrokeStartParams,
} from '../../utils/nativeEngineBridge';
import type { CursorId } from './batchTransaction';
import type { McpStroke } from './mcpIpc';
import {
  computeMcpRevision,
  ToolError,
  type DispatchOptions,
  type McpCallContext,
  type McpEditorAdapter,
} from './mcpToolKit';
import { flattenStroke } from './strokeShape';

export const LIVE_PEER = 'agent-live';
const STROKE_MS = 400;
const CALL_MS = 1500;
const SHORTEST_MS = 80;
/** Document pixels the nib covers in a millisecond, within the limits above. */
const NIB_SPEED = 1.5;

export interface LiveInkDeps {
  start(params: NativeRemoteStrokeStartParams): Promise<void> | void;
  chunk(peerId: string, strokeId: string, points: NativeRemoteStrokePoint[]): Promise<void> | void;
  dispose(peerId: string, strokeId: string): Promise<void> | void;
  now(): number;
  /** The next frame of the screen. */
  frame(): Promise<void>;
  /** "Show strokes as they are drawn". */
  enabled(): boolean;
  /** Motion is reduced or the window is hidden: draw without showing. */
  instant(): boolean;
  /** Calls `stop` when the artist takes over: their pen, a pan or zoom, or Esc. */
  watchArtist(stop: () => void): () => void;
}

declare module './mcpToolKit' {
  interface McpAdapterGroups {
    live?: { ink: LiveInkDeps };
  }
}

export interface LiveNib {
  requestId: string;
  cursor: CursorId;
  point: { x: number; y: number };
}

const nibListeners = new Set<(nib: LiveNib) => void>();
/** The draft strokes of each call being shown, as the commit hands them over. */
const drafts = new Map<string, Array<[string, string]>>();
/** How long each recent call has been shown, so that its steps share one allowance. */
const spent = new Map<string, number>();
let serial = 0;

export function subscribeNib(listener: (nib: LiveNib) => void): () => void {
  nibListeners.add(listener);
  return () => nibListeners.delete(listener);
}

/** Whether the nib of this call is moved live, so its path must not be replayed as well. */
export const isLiveRequest = (requestId: string): boolean => drafts.has(requestId);

/** The drafts the commit of this call replaces, in the same frame. */
export const liveDrafts = (requestId: string): Array<[string, string]> => drafts.get(requestId) ?? [];

export interface LiveCall {
  adapter: McpEditorAdapter;
  options: DispatchOptions;
  ctx: McpCallContext;
  /** What is about to be committed, by layer. */
  parts: ReadonlyArray<{ layerId: string; strokes: McpStroke[] }>;
  /**
   * How far along each stroke, in document pixels, the ink is on the canvas already. Only the rest
   * is shown growing; the part before is drafted last, to cover a commit that redraws it.
   */
  from?: number;
  /** Tells the pointer and "Follow agent" where the ink goes. Defaults to `onCursor`. */
  announce?: () => void;
}

export interface LivePlay {
  played: boolean;
  /** Takes the drafts away. Call once the commit is done, or has failed. */
  end(): void;
}

interface Track {
  params: NativeRemoteStrokeStartParams;
  points: NativeRemoteStrokePoint[];
  /** Length of the line up to each point. */
  at: number[];
  from: number;
  starts: number;
  lasts: number;
}

const NOT_PLAYED: LivePlay = { played: false, end: () => {} };

/** The points of one stroke with the width the engine will give it at each. */
function track(stroke: McpStroke, layerId: string, strokeId: string, from: number): Track {
  const brush = stroke.brush as { hardness?: number; opacity?: number; flow?: number; minSizeFactor?: number } | undefined;
  const thinnest = stroke.ink ? 0 : (brush?.minSizeFactor ?? 0.05);
  const points = flattenStroke(stroke.points, Boolean(stroke.ink)).map((p) => ({
    x: p.x,
    y: p.y,
    pressure: p.pressure,
    width: stroke.size * (thinnest + (1 - thinnest) * Math.max(0.05, p.pressure)),
  }));
  const at = [0];
  for (let i = 1; i < points.length; i++) {
    at.push(at[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  const length = at[at.length - 1];
  return {
    params: {
      peerId: LIVE_PEER,
      strokeId,
      layerId,
      color: stroke.color,
      size: stroke.size,
      opacity: stroke.opacity * (brush?.opacity ?? 1),
      hardness: brush?.hardness ?? stroke.hardness ?? 1,
      isEraser: false,
      usePressureSize: true,
      flow: brush?.flow ?? stroke.flow ?? 1,
      spacing: 0.05,
      roundness: 1,
      angleDeg: 0,
      usePressureOpacity: false,
      minSizeFactor: thinnest,
      tipHash: null,
      symmetry: null,
    },
    points,
    at,
    from: Math.min(from, length),
    starts: 0,
    lasts: from >= length ? 0 : Math.min(STROKE_MS, Math.max(SHORTEST_MS, (length - from) / NIB_SPEED)),
  };
}

/** The point `length` along a track, and how many whole points come before it. */
function tipAt({ points, at }: Track, length: number): { tip: NativeRemoteStrokePoint; whole: number } {
  let next = 1;
  while (next < points.length && at[next] <= length) next++;
  if (next >= points.length) return { tip: points[points.length - 1], whole: points.length };
  const a = points[next - 1];
  const b = points[next];
  const t = (length - at[next - 1]) / (at[next] - at[next - 1]);
  const mix = (from: number, to: number) => from + (to - from) * t;
  return {
    tip: { x: mix(a.x, b.x), y: mix(a.y, b.y), pressure: mix(a.pressure, b.pressure), width: mix(a.width ?? 0, b.width ?? 0) },
    whole: next,
  };
}

/** Whether the artist can see the layer on the frame shown. */
function onScreen(adapter: McpEditorAdapter, layerId: string): boolean {
  const snapshot = adapter.getSnapshot();
  if (!snapshot || !adapter.isLayerEffectivelyVisible(layerId)) return false;
  const { timeline, layers } = snapshot;
  if (!timeline) return true;
  const hidden = buildCelVisibilityOverrides(timeline, timeline.currentFrame, new Set(layers.map((l) => l.id)));
  return hidden[layerId] !== false;
}

/**
 * Shows `parts` being drawn, then answers so that the caller commits them. Returns at once when
 * there is nothing to show. Throws, with nothing drawn, when the artist takes over, access ends
 * or the document changes meanwhile.
 */
export async function playLive(call: LiveCall): Promise<LivePlay> {
  const { adapter, options, ctx, parts, from = 0 } = call;
  const announce = call.announce ?? (() => options.onCursor?.(parts.flatMap((p) => p.strokes.map((s) => s.points))));
  const deps = adapter.groups?.live?.ink;
  const budget = CALL_MS - (spent.get(ctx.requestId) ?? 0);
  const shows =
    deps &&
    options.live !== false &&
    deps.enabled() &&
    !deps.instant() &&
    budget > 0 &&
    parts.some((part) => part.strokes.length > 0) &&
    // An eraser or wet paint changes what is there, which a draft cannot show.
    parts.every((part) => part.strokes.every((s) => !s.eraser && !s.brush?.isEraser && !s.brush?.colorMixing)) &&
    adapter.getActiveDocId() === ctx.docId &&
    !adapter.getSnapshot()?.timeline?.isPlaying &&
    parts.every((part) => onScreen(adapter, part.layerId));
  if (!shows) {
    announce();
    return NOT_PLAYED;
  }

  const revisionNow = async () => {
    const historyKey = await adapter.getHistoryKey(ctx.docId);
    const snapshot = adapter.getSnapshot();
    return adapter.getActiveDocId() === ctx.docId && snapshot ? computeMcpRevision(snapshot, historyKey) : '';
  };
  const revision = await revisionNow();

  const tracks = parts.flatMap((part) =>
    part.strokes.map((s) => track(s, part.layerId, `${ctx.requestId}:${serial++}`, from))
  );
  const total = tracks.reduce((ms, t) => ms + t.lasts, 0);
  const scale = Math.min(1, budget / total);
  let clock = 0;
  for (const t of tracks) {
    t.starts = clock;
    t.lasts *= scale;
    clock += t.lasts;
  }

  let taken = false;
  const check = () => {
    if (options.isRevoked?.()) throw new ToolError('Agent access was turned off. Nothing was changed.');
    if (taken) throw new ToolError('The artist took over. Nothing was changed.', { retryable: true });
    if (adapter.getActiveDocId() !== ctx.docId) {
      throw new ToolError('The artist switched to another tab. Nothing was changed.', { retryable: true });
    }
  };
  const stopWatching = deps.watchArtist(() => {
    taken = true;
  });
  const ids: Array<[string, string]> = [];
  drafts.set(ctx.requestId, ids);
  const end = () => {
    for (const [peerId, strokeId] of ids) void deps.dispose(peerId, strokeId);
    ids.length = 0;
    drafts.delete(ctx.requestId);
  };
  const began = deps.now();
  const startDraft = async (params: NativeRemoteStrokeStartParams) => {
    ids.push([LIVE_PEER, params.strokeId]);
    await deps.start(params);
  };
  try {
    announce();
    let current = 0;
    /** Whole points of the current track already sent. */
    let sent = 0;
    while (current < tracks.length) {
      check();
      const elapsed = deps.now() - began;
      while (current < tracks.length) {
        const t = tracks[current];
        const progress = t.lasts ? Math.min(1, Math.max(0, (elapsed - t.starts) / t.lasts)) : 1;
        const length = t.from + (t.at[t.at.length - 1] - t.from) * progress;
        const { tip, whole } = tipAt(t, length);
        const { strokeId } = t.params;
        if (!ids.some(([, id]) => id === strokeId)) {
          await startDraft(t.params);
          sent = 0;
          if (t.from > 0) {
            const there = tipAt(t, t.from);
            sent = there.whole;
            await deps.chunk(LIVE_PEER, strokeId, [there.tip]);
          }
        }
        const points = t.points.slice(sent, whole);
        sent = Math.max(sent, whole);
        if (whole < t.points.length) points.push(tip);
        if (points.length) await deps.chunk(LIVE_PEER, strokeId, points);
        for (const listener of nibListeners) {
          listener({ requestId: ctx.requestId, cursor: options.cursor ?? 1, point: { x: tip.x, y: tip.y } });
        }
        if (progress < 1) break;
        current++;
      }
      if (current < tracks.length) await deps.frame();
    }
    for (const t of tracks) {
      if (t.from <= 0) continue;
      const there = tipAt(t, t.from);
      const before = { ...t.params, strokeId: `${t.params.strokeId}-before` };
      await startDraft(before);
      await deps.chunk(LIVE_PEER, before.strokeId, [...t.points.slice(0, there.whole), there.tip]);
    }
    // The last of the ink gets a frame on screen before the commit.
    await deps.frame();
    check();
    const busy = await adapter.getBusyReason();
    check();
    if (busy) throw new ToolError(`${busy} Nothing was changed.`, { retryable: true });
    if ((await revisionNow()) !== revision) {
      throw new ToolError('The document changed while the stroke was shown. Nothing was changed.', { retryable: true });
    }
    check();
    return { played: true, end };
  } catch (err) {
    end();
    throw err;
  } finally {
    stopWatching();
    spent.set(ctx.requestId, (spent.get(ctx.requestId) ?? 0) + (deps.now() - began));
    if (spent.size > 64) spent.delete(spent.keys().next().value!);
  }
}

/** The app's own drafts, clock and ears. `viewport` is the canvas on screen. */
export function createLiveInkDeps(viewport: () => Element | null, enabled: () => boolean): LiveInkDeps {
  return {
    start: (params) => nativeCollabRemoteStrokeStart(params),
    chunk: (peerId, strokeId, points) => nativeCollabRemoteStrokeChunk(peerId, strokeId, points),
    dispose: (peerId, strokeId) => nativeCollabRemoteStrokeDispose(peerId, strokeId),
    now: () => performance.now(),
    // The timer keeps a stalled screen from holding the call.
    frame: () =>
      new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          cancelAnimationFrame(frame);
          resolve();
        };
        const timer = setTimeout(done, 50);
        const frame = requestAnimationFrame(done);
      }),
    enabled,
    instant: () => document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    watchArtist(stop) {
      const onCanvas = (event: Event) => {
        if (viewport()?.contains(event.target as Node)) stop();
      };
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') stop();
      };
      const capture = { capture: true, passive: true };
      window.addEventListener('pointerdown', onCanvas, capture);
      window.addEventListener('wheel', onCanvas, capture);
      window.addEventListener('keydown', onKey, capture);
      // A pen or touch can draw and move the canvas without an event in the page.
      const offs = [
        recoveryService.subscribeStrokeInProgress((active) => {
          if (active) stop();
        }),
        subscribeNativeStrokeCommitted(() => stop()),
        subscribeNativeCamera(() => stop()),
      ];
      return () => {
        window.removeEventListener('pointerdown', onCanvas, capture);
        window.removeEventListener('wheel', onCanvas, capture);
        window.removeEventListener('keydown', onKey, capture);
        for (const off of offs) off();
      };
    },
  };
}
