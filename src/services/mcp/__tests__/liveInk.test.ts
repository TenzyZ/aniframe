import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { isLiveRequest, liveDrafts, playLive, subscribeNib, type LiveInkDeps, type LiveNib } from '../liveInk';

let requests = 0;
const context = () => ({ sessionId: 's1', requestId: `q${++requests}`, docId: 'doc-1' });

const layer = (id: string): LayerItem =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null }) as LayerItem;

/** A stage with a fake clock: each frame is 16 ms, and `onFrame` may do what the artist does. */
function stage(options: { enabled?: boolean; instant?: boolean; timeline?: AnimationTimeline | null } = {}) {
  let time = 0;
  let history = 1;
  let takeOver: () => void = () => {};
  const events: string[] = [];
  const chunks: { id: string; points: { x: number; y: number; width?: number }[] }[] = [];
  const hooks = { onFrame: (_frame: number) => {} };
  let frames = 0;
  const ink: LiveInkDeps = {
    start: (params) => void events.push(`start ${params.strokeId} ${params.peerId}`),
    chunk: (_peer, id, points) => void chunks.push({ id, points }),
    dispose: (_peer, id) => void events.push(`dispose ${id}`),
    now: () => time,
    frame: async () => {
      time += 16;
      hooks.onFrame(++frames);
    },
    enabled: () => options.enabled ?? true,
    instant: () => options.instant ?? false,
    watchArtist: (stop) => {
      takeOver = stop;
      events.push('watch');
      return () => void events.push('unwatch');
    },
  };
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width: 800, height: 600, colorMode: 'color',
    layers: [layer('ink'), layer('other')], activeLayerId: 'ink', timeline: options.timeline ?? null,
  };
  const commit = (name: string) => {
    events.push(`commit ${name} ${liveDrafts(`q${requests}`).length}`);
    history++;
  };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}:${history}`,
    getHistoryPosition: async () => null,
    getBusyReason: async () => null,
    getArtistInputCount: () => 0,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#aa3311', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: async () => null,
    renderPreview: async () => null,
    afterAgentEdit: vi.fn(),
    drawStrokes: vi.fn(async () => (commit('strokes'), { modified: true })),
    paintTransaction: vi.fn(async () => (commit('batch'), { modified: true, entryId: `e${history}`, changedLayerIds: ['ink'] })),
    groups: { live: { ink } },
  } as unknown as McpEditorAdapter;
  return {
    adapter, events, chunks, hooks,
    time: () => time,
    takeOver: () => takeOver(),
    edit: () => void history++,
  };
}

const long = { tool: 'ink', size: 4, points: [[0, 10], [700, 10]] };

async function draw(at: ReturnType<typeof stage>, strokes: unknown[] = [long], extra: Record<string, unknown> = {}, options = {}) {
  const ctx = context();
  const expectedRevision = computeMcpRevision(at.adapter.getSnapshot()!, await at.adapter.getHistoryKey('doc-1'));
  const result = await dispatchMcpTool(ctx, 'draw_strokes', { expectedRevision, layerId: 'ink', strokes, look: 'none', ...extra }, at.adapter, options);
  return { result, ctx, error: result.isError ? String(result.structuredContent?.error) : null };
}

describe('live ink', () => {
  it('grows a draft along the path under one nib, commits, then takes the draft away', async () => {
    const at = stage();
    const nibs: LiveNib[] = [];
    const off = subscribeNib((nib) => nibs.push(nib));
    const onCursor = vi.fn(() => expect(isLiveRequest(`q${requests}`)).toBe(true));
    const { error, ctx } = await draw(at, [long], {}, { onCursor });
    off();
    expect(error).toBeNull();
    const id = at.events[1].split(' ')[1];
    expect(at.events).toEqual(['watch', `start ${id} agent-live`, 'unwatch', 'commit strokes 1', `dispose ${id}`]);
    expect(onCursor).toHaveBeenCalledTimes(1);
    const xs = nibs.map((n) => n.point.x);
    expect(xs.length).toBeGreaterThan(10);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(xs[0]).toBeLessThan(50);
    expect(xs[xs.length - 1]).toBe(700);
    // The chunks in turn are the whole path, without going back.
    const sent = at.chunks.flatMap((c) => c.points.map((p) => p.x));
    expect(sent).toEqual([...sent].sort((a, b) => a - b));
    expect(sent[sent.length - 1]).toBe(700);
    // The taper is in the widths.
    expect(at.chunks[0].points[0].width).toBeLessThan(1);
    expect(Math.max(...at.chunks.flatMap((c) => c.points.map((p) => p.width ?? 0)))).toBeCloseTo(4, 5);
    expect(isLiveRequest(ctx.requestId)).toBe(false);
  });

  it('takes at most 400 ms a stroke and 1500 ms a call', async () => {
    const one = stage();
    await draw(one);
    expect(one.time()).toBeGreaterThanOrEqual(380);
    expect(one.time()).toBeLessThanOrEqual(432);
    const many = stage();
    await draw(many, Array.from({ length: 30 }, () => long));
    expect(many.time()).toBeGreaterThanOrEqual(1480);
    expect(many.time()).toBeLessThanOrEqual(1532);
  });

  it.each([
    ['the switch is off', stage({ enabled: false }), [long]],
    ['motion is reduced or the window hidden', stage({ instant: true }), [long]],
    ['the stroke erases', stage(), [{ ...long, tool: 'eraser' }]],
    ['the animation plays', stage({ timeline: { fps: 12, totalFrames: 4, currentFrame: 0, cels: {}, isPlaying: true } as unknown as AnimationTimeline }), [long]],
    ['the cel is not on the frame shown', stage({ timeline: { fps: 12, totalFrames: 4, currentFrame: 0, cels: { 0: 'other', 2: 'ink' }, isPlaying: false } as unknown as AnimationTimeline }), [long]],
  ])('commits straight away when %s', async (_why, at, strokes) => {
    await draw(at, strokes);
    expect(at.events).toEqual(['commit strokes 0']);
    expect(at.time()).toBe(0);
  });

  it.each([
    ['the artist takes over', (at: ReturnType<typeof stage>) => at.takeOver(), /artist took over\. Nothing was changed/],
    ['the drawing changes', (at: ReturnType<typeof stage>) => at.edit(), /changed while the stroke was shown/],
  ])('commits nothing and leaves no draft when %s', async (_why, act, message) => {
    const at = stage();
    at.hooks.onFrame = (frame) => frame === 3 && act(at);
    const { error, result } = await draw(at);
    expect(error).toMatch(message);
    expect(result.structuredContent?.retryable).toBe(true);
    expect(at.adapter.drawStrokes).not.toHaveBeenCalled();
    expect(at.events.filter((e) => e.startsWith('dispose'))).toHaveLength(1);
    expect(at.events).toContain('unwatch');
  });

  it('stops at once when access is turned off', async () => {
    const at = stage();
    let revoked = false;
    at.hooks.onFrame = (frame) => {
      if (frame === 3) revoked = true;
    };
    const { error } = await draw(at, [long], {}, { isRevoked: () => revoked });
    expect(error).toMatch(/turned off/);
    expect(at.time()).toBe(48);
    expect(at.adapter.drawStrokes).not.toHaveBeenCalled();
    expect(at.events.some((e) => e.startsWith('dispose'))).toBe(true);
  });

  it('takes the drafts away when the commit fails', async () => {
    const at = stage();
    vi.mocked(at.adapter.drawStrokes).mockRejectedValueOnce(new Error('native refused'));
    const { error } = await draw(at);
    expect(error).toMatch(/native refused/);
    expect(at.events.some((e) => e.startsWith('dispose'))).toBe(true);
  });

  it('shows a paint batch of one cursor, and not one of several', async () => {
    for (const [cursor, shown] of [[1, true], [2, false]] as const) {
      const at = stage();
      const expectedRevision = computeMcpRevision(at.adapter.getSnapshot()!, await at.adapter.getHistoryKey('doc-1'));
      const step = (n: number, layerId: string) => ({ tool: 'draw_strokes', arguments: { layerId, strokes: [long] }, cursor: n });
      const result = await dispatchMcpTool(context(), 'batch_edit', {
        expectedRevision, look: 'none', steps: [step(1, 'ink'), step(cursor, 'ink')],
      }, at.adapter);
      expect(result.isError).toBeFalsy();
      expect(at.events.some((e) => e.startsWith('start'))).toBe(shown);
      expect(at.events.some((e) => e === `commit batch ${shown ? 2 : 0}`)).toBe(true);
    }
  });

  it('says once that a batch changed nothing when the artist takes over', async () => {
    const at = stage();
    at.hooks.onFrame = (frame) => frame === 2 && at.takeOver();
    const expectedRevision = computeMcpRevision(at.adapter.getSnapshot()!, await at.adapter.getHistoryKey('doc-1'));
    const result = await dispatchMcpTool(context(), 'batch_edit', {
      expectedRevision, look: 'none', steps: [{ tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [long] } }],
    }, at.adapter);
    expect(String(result.structuredContent?.error)).toMatch(/^The artist took over\. Nothing was changed\. Revision /);
    expect(at.adapter.paintTransaction).not.toHaveBeenCalled();
  });

  it('can add to ink that is already there', async () => {
    const at = stage();
    const live = await playLive({
      adapter: at.adapter,
      options: {},
      ctx: context(),
      from: 600,
      parts: [{ layerId: 'ink', strokes: [{ color: '#000000', size: 4, opacity: 1, ink: true, points: [{ x: 0, y: 0, pressure: 1 }, { x: 700, y: 0, pressure: 1 }] }] }],
    });
    // Only the last 100 px grows; the 600 px before is drafted at the end, to cover the redraw.
    const [growing, before] = [at.chunks.slice(0, -1).flatMap((c) => c.points), at.chunks[at.chunks.length - 1].points];
    expect(Math.min(...growing.map((p) => p.x))).toBeCloseTo(600, 5);
    expect([before[0].x, before[before.length - 1].x]).toEqual([0, 600]);
    expect(at.time()).toBeLessThan(120);
    live.end();
  });
});
