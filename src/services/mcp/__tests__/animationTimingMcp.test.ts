import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import {
  createDefaultAnimationTimeline,
  getCelSpans,
  getTrackLayerChange,
  getUnassignedCelIds,
  MAIN_TRACK_ID,
  removeDrawingFromTimeline,
  unassignCelSpan,
} from '../../../utils/animationEngine';
import { actions as cursorActions } from '../../../components/canvasArea/AgentCursorOverlay';
import { LIVE_VIEWS } from '../liveView/registry';
import { timelineView } from '../liveView/timeline';
import type { LiveViewCall } from '../liveView/types';
import { buildMcpToolDefinitions, MCP_BATCH_TOOLS } from '../mcpCatalog';
import { computeMcpRevision, describeTimeline, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { describeState } from '../stateView';
import { celTarget } from '../celTargeting';
import { textResult } from '../mcpToolKit';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}): LayerItem => ({
  id, name: extra.name ?? id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal',
  locked: false, collapsed: false, parentId: null, ...extra,
});

const hold = (id: string, start: number, count: number): Record<number, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [start + i, id]));

const solid = (w: number, h: number, rgbaPixel: [number, number, number, number]) => {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set(rgbaPixel, i);
  return { width: w, height: h, rgba };
};

function setup(timeline: AnimationTimeline, layers: LayerItem[]) {
  let history = 1;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Shot', width: 160, height: 120, colorMode: 'color',
    layers: [...layers], activeLayerId: layers[0]?.id ?? 'layer-bg', timeline,
  };
  const renderLayers = vi.fn(async (_doc: string, ids: string[], _size: number) =>
    solid(16, 12, [ids[0].charCodeAt(0) % 200, 50, 50, 255])
  );
  const renderPreview = vi.fn(async (_doc: string, _size: number, view?: { frame?: number }) => ({
    ...solid(16, 12, [255, 255, 255, 255]), frame: view?.frame ?? 0,
  }));
  const apply = (next: AnimationTimeline, nextLayers = snapshot.layers) => {
    snapshot.timeline = next;
    snapshot.layers = nextLayers;
    history++;
  };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `h${history}`,
    getHistoryPosition: async () => null,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    renderPreview,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: vi.fn(async () => null),
    drawStrokes: vi.fn(async () => ({ modified: true })),
    afterAgentEdit: vi.fn(),
    selectFrame: vi.fn(async (_doc: string, f: number) => {
      if (snapshot.timeline) snapshot.timeline = { ...snapshot.timeline, currentFrame: f };
      return { activeLayerId: snapshot.activeLayerId };
    }),
    setTimeline: vi.fn(async (_doc: string, next: AnimationTimeline) => {
      apply(next, getTrackLayerChange(snapshot.timeline!, next, snapshot.layers) ?? snapshot.layers);
    }),
    deleteCel: vi.fn(async (_doc: string, at: number, track: string, keepDrawing = true) => {
      const valid = new Set(snapshot.layers.map((l) => l.id));
      const res = unassignCelSpan(snapshot.timeline!, track, at, valid);
      if (!res) return;
      if (keepDrawing) {
        apply(res.timeline);
      } else {
        const deleted = removeDrawingFromTimeline(snapshot.timeline!, res.layerId);
        apply(deleted, snapshot.layers.filter((l) => l.id !== res.layerId));
      }
    }),
    groups: { storyboard: { renderLayers } },
  } as unknown as McpEditorAdapter;

  const call = async (name: string, args: Record<string, unknown> = {}, write = true) => {
    const expectedRevision = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    return dispatchMcpTool(ctx, name, write ? { expectedRevision, ...args } : args, adapter);
  };
  return { adapter, snapshot, call, renderLayers, renderPreview };
}

const textOf = (res: { content: unknown[] }) =>
  (res.content as Array<{ text?: string }>).map((c) => c.text ?? '').join(' ');

describe('M4 MCP item 1: cel_delete keeps the drawing by default', () => {
  it('defaults keepDrawing to true, names the kept drawing, hides it, and exposes it in canvas_state', async () => {
    const tl: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { ...hold('p1', 0, 2), ...hold('p2', 2, 2) },
    };
    const { adapter, snapshot, call } = setup(tl, [
      layer('p2', { name: 'Pose 2' }),
      layer('p1', { name: 'Pose 1' }),
      layer('layer-bg', { name: 'Background' }),
    ]);

    const revBefore = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    const res = await call('cel_delete', { frame: 2 });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(adapter.deleteCel).toHaveBeenCalledWith('doc-1', 2, MAIN_TRACK_ID, true);
    expect(textOf(res)).toContain('Pose 2');
    expect(textOf(res)).toContain('p2');
    expect(res.structuredContent).toMatchObject({ layerId: 'p2', keptDrawing: true, unassigned: true });
    expect(getUnassignedCelIds(snapshot.timeline!)).toEqual(['p2']);

    // Revision changes when unassigned drawings change
    const revAfter = computeMcpRevision(snapshot, 'h1');
    expect(revAfter).not.toBe(revBefore);

    // canvas_state reports unassignedDrawings and marks the layer unassigned & not visible
    const state = describeState(adapter, snapshot, revAfter, null, 0, 'full');
    expect(describeTimeline(snapshot)).toMatchObject({ unassignedDrawings: ['p2'] });
    const p2State = state.layers.find((l) => l.id === 'p2');
    expect(p2State).toMatchObject({ isCel: true, unassigned: true, visible: false });

    // Painting an unassigned drawing refuses with guidance to use cel_assign
    const paint = await call('draw_strokes', { layerId: 'p2', strokes: [{ size: 4, points: [{ x: 1, y: 1 }] }] });
    expect(paint.isError).toBe(true);
    expect(textOf(paint)).toMatch(/unassigned.*cel_assign/i);
  });

  it('deletes the drawing when keepDrawing is false', async () => {
    const tl: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { ...hold('p1', 0, 2), ...hold('p2', 2, 2) },
    };
    const { adapter, snapshot, call } = setup(tl, [
      layer('p2', { name: 'Pose 2' }),
      layer('p1', { name: 'Pose 1' }),
      layer('layer-bg', { name: 'Background' }),
    ]);
    const res = await call('cel_delete', { frame: 2, keepDrawing: false });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(adapter.deleteCel).toHaveBeenCalledWith('doc-1', 2, MAIN_TRACK_ID, false);
    expect(res.structuredContent).toMatchObject({ layerId: 'p2', keptDrawing: false });
    expect(snapshot.layers.some((l) => l.id === 'p2')).toBe(false);
  });
});

describe('M4 MCP item 2: cel_assign and multi-exposure safety', () => {
  it('registers cel_assign in catalog, batch tools, live views, and cursor labels', () => {
    const tools = buildMcpToolDefinitions('link');
    expect(tools.some((t) => t.name === 'cel_assign')).toBe(true);
    expect(MCP_BATCH_TOOLS).toContain('cel_assign');
    expect(LIVE_VIEWS.cel_assign).toBeDefined();
    expect(cursorActions.cel_assign).toBeTruthy();
  });

  it('reuses a drawing on the same track, explains shared edits, and refuses other-track or non-cel layers', async () => {
    const tl: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { ...hold('p1', 0, 2), ...hold('p2', 2, 2) },
      tracks: [{ id: 'track-2', name: 'Mouth', cels: { ...hold('m1', 0, 2) } }],
    };
    const { adapter, snapshot, call } = setup(tl, [
      layer('m1', { name: 'Mouth A' }),
      layer('p2', { name: 'Pose 2' }),
      layer('p1', { name: 'Pose 1' }),
      layer('scenery', { name: 'Scenery' }),
      layer('layer-bg', { name: 'Background' }),
    ]);

    // Reuse p1 at frame 6 for 2 frames
    const reused = await call('cel_assign', { frame: 6, layerId: 'p1', duration: 2 });
    expect(reused.isError, textOf(reused)).toBeFalsy();
    expect(textOf(reused)).toMatch(/editing it changes every exposure/i);
    expect(reused.structuredContent).toMatchObject({ layerId: 'p1', startFrame: 6, duration: 2, reused: true });
    expect(describeState(adapter, snapshot, 'r', null, 0, 'short').layers.find((l) => l.id === 'p1')).toMatchObject({
      isCel: true,
      exposures: 2,
    });

    // Moving the 2nd exposure of reused p1 moves frame 6 -> 8 cleanly (does not confuse it with frame 0)
    const moved = await call('cel_move', { frame: 6, toFrame: 8, gap: 'leave' });
    expect(moved.isError, textOf(moved)).toBeFalsy();
    expect(moved.structuredContent).toMatchObject({ layerId: 'p1', startFrame: 8, duration: 2 });

    // celTarget uses currentFrame when currentFrame is one of the reused layer's exposures
    snapshot.timeline = { ...snapshot.timeline!, currentFrame: 8 };
    expect(celTarget(adapter, snapshot, 'p1').frame).toBe(8);

    // Refuses a layer belonging to another track
    const wrongTrack = await call('cel_assign', { frame: 4, layerId: 'm1', track: 'main' });
    expect(wrongTrack.isError).toBe(true);
    expect(textOf(wrongTrack)).toMatch(/Mouth.*Nothing was changed/);

    // Refuses a non-cel raster layer
    const nonCel = await call('cel_assign', { frame: 4, layerId: 'scenery' });
    expect(nonCel.isError).toBe(true);
    expect(textOf(nonCel)).toMatch(/not an animation cel.*Nothing was changed/);

    // Allows assigning an unassigned drawing even onto another track
    await call('cel_delete', { frame: 0, track: 'track-2' });
    const cross = await call('cel_assign', { frame: 4, layerId: 'm1', duration: 2, track: 'main' });
    expect(cross.isError, textOf(cross)).toBeFalsy();
    expect(cross.structuredContent).toMatchObject({ layerId: 'm1', startFrame: 4, duration: 2, wasUnassigned: true });
  });

  it('tracks a newly assigned 2nd exposure in liveView timelineView', async () => {
    const before: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { ...hold('p1', 0, 2), ...hold('p2', 2, 2) },
    };
    const { adapter, snapshot } = setup(before, [layer('p2'), layer('p1'), layer('layer-bg')]);
    const call: LiveViewCall = {
      ctx,
      tool: 'cel_assign',
      args: { frame: 6, layerId: 'p1', duration: 2 },
      adapter,
      options: {},
      before: { ...snapshot },
      look: 'auto',
    };
    const finish = await timelineView(call);
    snapshot.timeline = { ...before, cels: { ...before.cels, ...hold('p1', 6, 2) } };
    const view = await finish(textResult('ok', { layerId: 'p1', startFrame: 6, duration: 2, reused: true }));
    expect(view?.text).toMatch(/frame 6.*hold 2/i);
  });
});

describe('M4 MCP item 3: cel_move gap hold (default) vs leave', () => {
  it('defaults to gap hold on the audit 6-cel example and reports what else changed', async () => {
    const cels: Record<number, string> = { 0: 'c1', 1: 'c2', 2: 'c3', 3: 'c4', 4: 'c5', ...hold('c6', 5, 19) };
    const tl: AnimationTimeline = { ...createDefaultAnimationTimeline(), totalFrames: 24, currentFrame: 5, cels };
    const layers = ['c6', 'c5', 'c4', 'c3', 'c2', 'c1'].map((id) => layer(id)).concat(layer('layer-bg'));
    const { snapshot, call } = setup(tl, layers);

    const res = await call('cel_move', { frame: 5, toFrame: 9 });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(snapshot.timeline!.totalFrames).toBe(24);
    expect(getCelSpans(snapshot.timeline!).slice(-2).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c5', 4, 5],
      ['c6', 9, 15],
    ]);
    expect(res.structuredContent).toMatchObject({ layerId: 'c6', startFrame: 9, duration: 15, gap: 'hold' });
    // Agent answer states what else changed (previous cel extended & moved cel shortened)
    expect(textOf(res)).toMatch(/frame 4.*5 frame/i);
    expect(textOf(res)).toMatch(/15 frame/i);

    // gap: 'leave' keeps old behavior
    const { snapshot: s2, call: call2 } = setup(tl, layers);
    const left = await call2('cel_move', { frame: 5, toFrame: 9, gap: 'leave' });
    expect(left.isError, textOf(left)).toBeFalsy();
    expect(s2.timeline!.totalFrames).toBe(28);
    expect(s2.timeline!.cels[5]).toBeUndefined();
    expect(left.structuredContent).toMatchObject({ startFrame: 9, duration: 19, gap: 'leave' });
  });
});

describe('M4 MCP item 4: animation_preview onion follows document settings up to 5 per side', () => {
  it('follows document onion settings (count, tints, opacity), overrides with previousFrames/nextFrames, and names every shown frame', async () => {
    const tl: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 24,
      currentFrame: 10,
      cels: {
        ...hold('d0', 0, 2),
        ...hold('d1', 2, 2),
        ...hold('d2', 4, 2),
        ...hold('d3', 6, 2),
        ...hold('d4', 8, 2),
        ...hold('d5', 10, 2),
        ...hold('d6', 12, 2),
        ...hold('d7', 14, 2),
        ...hold('d8', 16, 2),
      },
      onionSkin: {
        enabled: true,
        prevFrames: 3,
        nextFrames: 2,
        prevTint: '#11aa22',
        nextTint: '#aa2211',
        opacity: 0.45,
      },
    };
    const layers = Array.from({ length: 9 }, (_, i) => layer(`d${i}`)).concat(layer('layer-bg'));
    const { call, renderLayers } = setup(tl, layers);

    // Uses document settings: 3 previous (d2@4, d3@6, d4@8) and 2 next (d6@12, d7@14)
    const res = await call('animation_preview', { mode: 'onion' }, false);
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      frame: 10,
      before: 8,
      after: 12,
      previousFrames: [4, 6, 8],
      nextFrames: [12, 14],
      prevTint: '#11aa22',
      nextTint: '#aa2211',
      opacity: 0.45,
    });
    // Painter's order matches desktop getOnionSkinFrames: prev farthest->nearest, next farthest->nearest.
    expect(renderLayers.mock.calls.map((c) => c[1])).toEqual([['d2'], ['d3'], ['d4'], ['d7'], ['d6']]);
    for (const f of ['4', '6', '8', '12', '14']) {
      expect(textOf(res)).toContain(f);
    }

    // Overrides previousFrames=5, nextFrames=0
    renderLayers.mockClear();
    const override = await call('animation_preview', { mode: 'onion', previousFrames: 5, nextFrames: 0 }, false);
    expect(override.isError, textOf(override)).toBeFalsy();
    expect(override.structuredContent).toMatchObject({
      frame: 10,
      previousFrames: [0, 2, 4, 6, 8],
      nextFrames: [],
    });
    expect(renderLayers.mock.calls.map((c) => c[1])).toEqual([['d0'], ['d1'], ['d2'], ['d3'], ['d4']]);

    // Refuses previousFrames/nextFrames on contact sheet mode
    const bad = await call('animation_preview', { mode: 'sheet', previousFrames: 2 }, false);
    expect(bad.isError).toBe(true);
  });
});
