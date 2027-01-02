import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem, VectorStroke } from '../../../types/editor';
import { buildCelVisibilityOverrides, getInkedSketchId, listAnimationTracks } from '../../../utils/animationEngine';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { clearSketchLocks, setSketchLock } from '../sketchLock';
import type { McpLayerPatch } from '../mcpToolKit';
import type { RasterAdapter } from '../tools/raster';
import type { VectorExtras } from '../tools/vector';

const ctx = { sessionId: 's', requestId: 'r', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

/** Two solid horizontal pencil bars, 3 px thick, at y = 49.5 and y = 149.5. */
function sketchPixels() {
  const rgba = new Uint8ClampedArray(200 * 120 * 4);
  for (const top of [8, 108]) {
    for (let y = top; y < top + 3; y++) {
      for (let x = 10; x < 190; x++) rgba.set([90, 120, 170, 166], (y * 200 + x) * 4);
    }
  }
  return { x: 100, y: 40, width: 200, height: 120, rgba };
}

const upper = { points: [[112, 52], [200, 52], [288, 52]] };
const lower = { points: [[112, 146], [288, 146]] };
const nowhere = { points: [[112, 100], [288, 100]] };

interface Setup {
  sketch?: Partial<LayerItem>;
  cel?: boolean;
  /** Timing fields that replace the one-frame default; any of them makes the document animated. */
  timeline?: Partial<AnimationTimeline>;
  layers?: LayerItem[];
}

const onion = { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 };

function setup({ sketch = {}, cel = false, timeline, layers }: Setup = {}) {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1',
    name: 'Doc',
    width: 400,
    height: 200,
    colorMode: 'color',
    activeLayerId: 'sketch',
    layers: layers ?? [
      layer('lines', { type: 'vector', vectorStrokes: [] }),
      layer('words', { type: 'text' }),
      layer('folder', { type: 'folder' }),
      layer('sketch', { name: 'Rough', ...sketch }),
    ],
    timeline: cel || timeline
      ? { fps: 12, totalFrames: 24, currentFrame: 0, cels: { 0: 'sketch' }, onionSkin: onion, isPlaying: false, loop: true, ...timeline }
      : null,
  };
  // The layers and timing after each entry, so that undo really takes changes back.
  const entries = [{ layers: snapshot.layers, timeline: snapshot.timeline }];
  let at = 0;
  const record = (layers: LayerItem[], timing = snapshot.timeline) => {
    snapshot.layers = layers;
    snapshot.timeline = timing;
    entries.splice(++at, entries.length, { layers, timeline: timing });
  };
  const faded = (list: LayerItem[], extras?: VectorExtras) =>
    list.map((l) => (extras?.opacities && l.id in extras.opacities ? { ...l, opacity: extras.opacities[l.id] } : l));
  type Change = { add?: VectorStroke[] };
  let strokes = 0;
  const withIds = (change: Change) => (change.add ?? []).map((s) => ({ ...s, id: `s${++strokes}` }));
  const vector = {
    commit: vi.fn(async (_doc: string, id: string, change: Change, _label: string, extras?: VectorExtras) => {
      const added = withIds(change);
      const next = snapshot.layers.map((l) => (l.id === id ? { ...l, vectorStrokes: [...(l.vectorStrokes ?? []), ...added] } : l));
      record(faded(next, extras), extras?.timeline ?? snapshot.timeline);
      return { addedIds: added.map((s) => s.id) };
    }),
    addLayer: vi.fn(async (
      _doc: string, request: { name: string; aboveLayerId: string | null; id?: string }, change: Change, _label: string,
      extras?: VectorExtras
    ) => {
      const added = withIds(change);
      const index = snapshot.layers.findIndex((l) => l.id === request.aboveLayerId);
      const layerId = request.id ?? 'ink';
      const fresh = layer(layerId, {
        name: request.name, type: 'vector', vectorStrokes: added, parentId: snapshot.layers[index].parentId,
      });
      const next = [...snapshot.layers.slice(0, index), fresh, ...snapshot.layers.slice(index)];
      record(faded(next, extras), extras?.timeline ?? snapshot.timeline);
      return { layerId, addedIds: added.map((s) => s.id) };
    }),
  };
  const readLayer = vi.fn<RasterAdapter['readLayer']>(async () => sketchPixels());
  const updateLayer = vi.fn(async (_doc: string, id: string, patch: McpLayerPatch) => {
    record(snapshot.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  });
  const afterAgentEdit = vi.fn();
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${at}:e${at}`,
    getHistoryPosition: async (_doc: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    getColors: () => ({ foreground: '#ff0000', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit,
    updateLayer,
    renderPreview: vi.fn(async () => null),
    undoTo: vi.fn(async (_doc: string, index: number) => {
      at = index;
      ({ layers: snapshot.layers, timeline: snapshot.timeline } = entries[index]);
    }),
    groups: { raster: { readLayer }, vector },
  } as unknown as McpEditorAdapter;
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (args: Record<string, unknown>, tool = 'ink_over', options = {}) =>
    dispatchMcpTool(ctx, tool, { expectedRevision: await revision(), layerId: 'sketch', ...args }, adapter, options);
  const ok = async (args: Record<string, unknown>, options = {}) => {
    const res = await call(args, 'ink_over', options);
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    const text = res.content.map((c) => ('text' in c ? c.text : '')).join(' ');
    return { ...res.structuredContent, text } as Record<string, any>;
  };
  const untouched = () => {
    expect(vector.commit).not.toHaveBeenCalled();
    expect(vector.addLayer).not.toHaveBeenCalled();
    expect(updateLayer).not.toHaveBeenCalled();
    expect(at).toBe(0);
  };
  const refused = async (args: Record<string, unknown>) => {
    const res = await call(args);
    expect(res.isError, JSON.stringify(res.content)).toBe(true);
    untouched();
    return String(res.structuredContent?.error);
  };
  const find = (id: string) => snapshot.layers.find((l) => l.id === id)!;
  return { snapshot, vector, adapter, readLayer, updateLayer, afterAgentEdit, call, ok, refused, find, revision };
}

beforeEach(() => clearSketchLocks());

describe('ink_over', () => {
  it('draws solid black tapered pen lines on a new layer above the sketch and fades it', async () => {
    const t = setup();
    const onCursor = vi.fn();
    const res = await t.ok({ lines: [upper, lower] }, { onCursor });
    expect(t.vector.addLayer.mock.calls[0][1]).toEqual({ name: 'Ink', aboveLayerId: 'sketch' });
    expect(t.snapshot.layers.map((l) => l.id)).toEqual(['lines', 'words', 'folder', 'ink', 'sketch']);
    const [first, second] = t.find('ink').vectorStrokes!;
    for (const stroke of [first, second]) {
      // The foreground colour is red; a pen line over a sketch is black unless asked otherwise.
      expect(stroke).toMatchObject({ tool: 'pen', color: '#000000', opacity: 1, baseWidth: 4, closed: false });
      expect(stroke.hardness).toBeUndefined();
      expect(stroke.knots.length).toBeLessThanOrEqual(8);
      expect(stroke.knots[0].width).toBeLessThan(2);
      expect(Math.max(...stroke.knots.map((k) => k.width))).toBe(4);
    }
    for (const k of first.knots) expect(k.y).toBeCloseTo(49.5, 0);
    for (const k of second.knots) expect(k.y).toBeCloseTo(149.5, 0);
    expect(t.find('sketch').opacity).toBe(0.3);
    expect(res).toMatchObject({
      layerId: 'ink', ids: ['s1', 's2'], sketchOpacity: 0.3,
      lines: [
        { index: 1, drawn: true, ids: ['s1'], skipped: [] },
        { index: 2, drawn: true, ids: ['s2'], skipped: [] },
      ],
    });
    expect(res.lines[0].moved).toBeGreaterThan(2);
    expect(res.lines[0].moved).toBeLessThan(3);
    const { focus } = res;
    expect(focus.x).toBeGreaterThanOrEqual(105);
    expect(focus.x).toBeLessThanOrEqual(112);
    expect(focus.y).toBeGreaterThanOrEqual(45);
    expect(focus.y).toBeLessThanOrEqual(49);
    expect(focus.x + focus.width).toBeGreaterThanOrEqual(288);
    expect(focus.y + focus.height).toBeGreaterThanOrEqual(150);
    expect(Object.values(focus).every(Number.isInteger)).toBe(true);
    expect(res.text).toContain('Drew 2 of 2 line(s)');
    expect(res.text).toContain('30%');
    expect(onCursor.mock.calls[0][0]).toEqual([first.knots.map((k) => ({ ...k })), second.knots]);
    expect(t.afterAgentEdit).toHaveBeenCalledWith('doc-1', ['ink', 'sketch']);
  });

  it('takes the lines and the fade back together with agent_undo', async () => {
    const t = setup();
    await t.ok({ lines: [upper] });
    const undone = await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await t.revision() }, t.adapter);
    expect(undone.isError, JSON.stringify(undone.content)).toBeFalsy();
    expect(t.snapshot.layers.map((l) => l.id)).toEqual(['lines', 'words', 'folder', 'sketch']);
    expect(t.find('sketch').opacity).toBe(1);
  });

  it('adds to a vector layer, or a new one where asked, but not both', async () => {
    const into = setup();
    const res = await into.ok({ lines: [{ ...upper, width: 6, color: '#aa0000', closed: false }], targetLayerId: 'lines' });
    expect(res.layerId).toBe('lines');
    expect(into.vector.addLayer).not.toHaveBeenCalled();
    expect(into.find('lines').vectorStrokes![0]).toMatchObject({ color: '#AA0000', baseWidth: 6, layerId: 'lines' });

    const named = setup();
    await named.ok({ lines: [upper], newLayer: { name: 'Line art', aboveLayerId: 'lines' } });
    expect(named.vector.addLayer.mock.calls[0][1]).toEqual({ name: 'Line art', aboveLayerId: 'lines' });

    const t = setup();
    expect(await t.refused({ lines: [upper], targetLayerId: 'lines', newLayer: { name: 'x' } })).toMatch(/not both/);
    expect(await t.refused({ lines: [upper], targetLayerId: 'words' })).toMatch(/text layer/);
    expect(t.readLayer).not.toHaveBeenCalled();
  });

  it('only inks over a drawn raster layer, in plain words', async () => {
    const t = setup();
    for (const [id, type] of [['lines', 'vector'], ['words', 'text'], ['folder', 'folder']]) {
      expect(await t.refused({ layerId: id, lines: [upper] })).toContain(`is a ${type} layer`);
    }
    t.readLayer.mockResolvedValueOnce(null);
    expect(await t.refused({ lines: [upper] })).toMatch(/nothing drawn/);
    expect(await t.refused({ lines: [{ points: [[0, 0], [1e9, 0]] }] })).toMatch(/out of range/);
  });

  it('refuses an imported picture as line_trace does, unless the artist allows pictures', async () => {
    const t = setup({ sketch: { isPicture: true } });
    const traced = await t.call({ targetLayerId: 'lines' }, 'line_trace');
    expect(await t.refused({ lines: [upper] })).toBe(traced.structuredContent?.error);
    expect(t.readLayer).not.toHaveBeenCalled();
    await t.ok({ lines: [upper] }, { pictures: true });
  });

  it('reads a sketch it may not change, and leaves it as it is, saying why', async () => {
    const locked = setup({ sketch: { locked: true } });
    const res = await locked.ok({ lines: [upper] });
    expect(locked.vector.addLayer.mock.calls[0][4]).toBeUndefined();
    expect(res.sketchOpacity).toBe(1);
    expect(res.text).toMatch(/locked.*stays at 100%/);

    const guarded = setup();
    setSketchLock('doc-1', 'sketch', true);
    const protectedSketch = await guarded.ok({ lines: [upper] });
    expect(guarded.vector.addLayer.mock.calls[0][4]).toBeUndefined();
    expect(protectedSketch.text).toMatch(/sketch_lock.*stays at 100%/);
    // Its pen lines never go into it.
    const into = await guarded.call({ layerId: 'lines', targetLayerId: 'sketch', lines: [upper] });
    expect(into.isError).toBe(true);
  });

  it('never makes a sketch stronger', async () => {
    const faint = setup({ sketch: { opacity: 0.2 } });
    const res = await faint.ok({ lines: [upper] });
    expect(faint.vector.addLayer.mock.calls[0][4]).toBeUndefined();
    expect(res.sketchOpacity).toBe(0.2);

    const kept = setup();
    await kept.ok({ lines: [upper], sketchOpacity: 1 });
    expect(kept.vector.addLayer.mock.calls[0][4]).toBeUndefined();
  });

  it('writes the lines and the fade as one history step', async () => {
    const t = setup();
    await t.ok({ lines: [upper] });
    expect(t.updateLayer).not.toHaveBeenCalled();
    expect(t.vector.addLayer.mock.calls[0][4]).toEqual({ opacities: { sketch: 0.3 } });
    expect(await t.adapter.getHistoryKey('doc-1')).toBe('1:e1');
  });

  it('reports the lines it could not draw by number', async () => {
    const t = setup();
    const res = await t.ok({ lines: [upper, nowhere, lower] });
    expect(res.ids).toEqual(['s1', 's2']);
    expect(res.lines[1]).toMatchObject({ index: 2, drawn: false, ids: [] });
    expect(res.lines[1].skipped[0]).toMatchObject({ from: [112, 100], to: [288, 100] });
    expect(res.lines[2].ids).toEqual(['s2']);
    expect(res.text).toContain('Drew 2 of 3 line(s)');
    // The lower bar is 49.5 px from the unsketched path: too far to be worth telling.
    expect(res.text).toContain('Line 2 was not drawn: no pencil within 12 px.');

    const near = setup();
    const narrow = await near.ok({ lines: [upper, { points: [[112, 70], [288, 70]] }] });
    expect(narrow.text).toMatch(/Line 2 was not drawn: no pencil within 12 px \(nearest (19|20|21) px\)\./);
  });

  it('changes nothing when no line can be drawn', async () => {
    const t = setup();
    // The second lies on pencil but is only 2 px long.
    const error = await t.refused({ lines: [nowhere, { points: [[150, 49.5], [152, 49.5]] }] });
    expect(error).toMatch(/nothing was changed/i);
    expect(error).toContain('Line 1 was not drawn');
    expect(error).toContain('Line 2 was not drawn: it is too short.');
  });

  it('writes nothing against a stale revision or a document that changed meanwhile', async () => {
    const stale = setup();
    const res = await dispatchMcpTool(ctx, 'ink_over', { expectedRevision: 'r0', layerId: 'sketch', lines: [upper] }, stale.adapter);
    expect(res.isError).toBe(true);
    expect(stale.vector.addLayer).not.toHaveBeenCalled();

    const changed = setup();
    changed.readLayer.mockImplementationOnce(async () => {
      await changed.updateLayer('doc-1', 'words', { opacity: 0.5 });
      return sketchPixels();
    });
    const late = await changed.call({ lines: [upper] });
    expect(String(late.structuredContent?.error)).toMatch(/changed meanwhile/);
    expect(changed.vector.addLayer).not.toHaveBeenCalled();
    expect(changed.find('sketch').opacity).toBe(1);
  });

});

/** The frames on which a layer is seen: what `animation_export` renders, and the folders around it. */
function seenOn(snapshot: McpEditorSnapshot, id: string): number[] {
  const timeline = snapshot.timeline!;
  return Array.from({ length: timeline.totalFrames }, (_, frame) => frame).filter((frame) => {
    const overrides = buildCelVisibilityOverrides(timeline, frame, new Set(snapshot.layers.map((l) => l.id)));
    const hiddenTracks = listAnimationTracks(timeline).filter((t) => t.hidden).flatMap((t) => Object.values(t.cels));
    for (let at: string | null = id; at; at = snapshot.layers.find((l) => l.id === at)!.parentId) {
      if (overrides[at] === false || hiddenTracks.includes(at)) return false;
    }
    return true;
  });
}

/** A sketch held on frames 1-2 and used again on 5, between other drawings, under an upper track. */
function animated(extra: Partial<Setup> = {}) {
  return setup({
    layers: [layer('mouth'), layer('lines', { type: 'vector', vectorStrokes: [] }), layer('before'), layer('sketch', { name: 'Rough' }), layer('after')],
    timeline: {
      totalFrames: 8,
      cels: { 0: 'before', 1: 'sketch', 2: 'sketch', 3: 'after', 5: 'sketch' },
      tracks: [{ id: 'track-2', name: 'Mouth', cels: { 0: 'mouth', 1: 'mouth', 4: 'mouth' } }],
    },
    ...extra,
  });
}

const inkOf = (t: ReturnType<typeof setup>) => t.snapshot.layers.filter((l) => getInkedSketchId(l.id) === 'sketch');
const retime = (t: ReturnType<typeof setup>, cels: Record<number, string>) => {
  t.snapshot.timeline = { ...t.snapshot.timeline!, cels };
};

describe('ink_over on an animation', () => {
  it('holds a new ink cel on exactly the frames of the sketch, on an Ink track right above its own', async () => {
    const t = animated();
    const res = await t.ok({ lines: [upper] });
    const [ink] = inkOf(t);
    expect(ink).toMatchObject({ type: 'vector', name: 'Ink', id: res.layerId });
    expect(ink.id.startsWith('layer-cel-')).toBe(true);
    expect(t.snapshot.layers.map((l) => l.id)).toEqual(['mouth', 'lines', 'before', ink.id, 'sketch', 'after']);
    expect(seenOn(t.snapshot, ink.id)).toEqual([1, 2, 5]);
    expect(seenOn(t.snapshot, ink.id)).toEqual(seenOn(t.snapshot, 'sketch'));
    expect(listAnimationTracks(t.snapshot.timeline!).map((track) => track.name)).toEqual([undefined, 'Ink', 'Mouth']);
    expect(res.inkCel).toEqual({ layerId: ink.id, trackId: 'track-3', track: 'Ink', frames: [1, 2, 5] });
    expect(res.text).toContain('track "Ink" (track-3), on the sketch\'s frames 1-2, 5.');
    expect(res.text).not.toMatch(/every frame/);
    expect(await t.adapter.getHistoryKey('doc-1')).toBe('1:e1');

    const before = t.snapshot.timeline!;
    await dispatchMcpTool(ctx, 'agent_undo', { expectedRevision: await t.revision() }, t.adapter);
    expect(inkOf(t)).toEqual([]);
    expect(t.snapshot.timeline).not.toBe(before);
    expect(t.snapshot.timeline!.tracks!.map((track) => track.name)).toEqual(['Mouth']);
    expect(t.find('sketch').opacity).toBe(1);
  });

  it('adds later lines to the same cel without touching the timing', async () => {
    const t = animated();
    const first = await t.ok({ lines: [upper] });
    const second = await t.ok({ lines: [lower] });
    expect(second.layerId).toBe(first.layerId);
    expect(inkOf(t)).toHaveLength(1);
    expect(inkOf(t)[0].vectorStrokes).toHaveLength(2);
    expect(t.vector.commit.mock.calls[0][4]).toBeUndefined();
  });

  it('brings the cel back in line with a retimed sketch', async () => {
    const t = animated();
    const { layerId } = await t.ok({ lines: [upper] });
    retime(t, { 0: 'before', 3: 'after', 6: 'sketch', 7: 'sketch' });
    expect(seenOn(t.snapshot, layerId)).toEqual([1, 2, 5]);
    const res = await t.ok({ lines: [lower] });
    expect(res.layerId).toBe(layerId);
    expect(seenOn(t.snapshot, layerId)).toEqual([6, 7]);
    expect(res.text).toMatch(/moved to match the sketch/);
    expect(listAnimationTracks(t.snapshot.timeline!)).toHaveLength(3);
  });

  it('uses the Ink track again for the next sketch, and leaves every other drawing where it is', async () => {
    const t = animated();
    await t.ok({ lines: [upper] });
    const next = await t.ok({ layerId: 'after', lines: [upper] });
    expect(next.inkCel).toMatchObject({ trackId: 'track-3', frames: [3] });
    expect(listAnimationTracks(t.snapshot.timeline!)).toHaveLength(3);
    expect(seenOn(t.snapshot, next.layerId)).toEqual([3]);
    expect(seenOn(t.snapshot, inkOf(t)[0].id)).toEqual([1, 2, 5]);

    // The first ink was left behind on frames the sketch no longer has: another sketch there gets
    // its own track instead of taking those frames.
    retime(t, { 0: 'before', 1: 'after', 6: 'sketch' });
    const stale = inkOf(t)[0].id;
    const again = await t.ok({ layerId: 'before', lines: [upper] });
    expect(seenOn(t.snapshot, again.layerId)).toEqual([0]);
    expect(seenOn(t.snapshot, stale)).toEqual([1, 2, 5]);
  });

  it('works for a sketch that is not on screen, and inside a folder that is a drawing', async () => {
    const off = animated();
    off.snapshot.timeline = { ...off.snapshot.timeline!, currentFrame: 7 };
    const res = await off.ok({ lines: [upper] });
    expect(seenOn(off.snapshot, res.layerId)).toEqual([1, 2, 5]);
    const more = await off.ok({ lines: [lower] });
    expect(more.layerId).toBe(res.layerId);

    const folder = setup({
      layers: [layer('pose', { type: 'folder' }), layer('sketch', { parentId: 'pose' }), layer('after')],
      timeline: { totalFrames: 6, cels: { 1: 'pose', 2: 'pose', 3: 'after' } },
    });
    const inside = await folder.ok({ lines: [upper] });
    expect(folder.find(inside.layerId).parentId).toBe('pose');
    expect(seenOn(folder.snapshot, inside.layerId)).toEqual([1, 2]);
    expect(folder.vector.addLayer.mock.calls[0][4]).toEqual({ opacities: { sketch: 0.3 } });
    expect(inside.text).toMatch(/cel folder/);
    const outside = await folder.call({ lines: [upper], newLayer: { name: 'x', aboveLayerId: 'after' } });
    expect(String(outside.structuredContent?.error)).toMatch(/same frames/);
  });

  it('refuses a sketch that is on no frame or on a hidden track', async () => {
    const unassigned = animated({ timeline: { totalFrames: 4, cels: {}, unassignedCels: ['sketch'] } });
    expect(await unassigned.refused({ lines: [upper] })).toMatch(/on no frame/);

    const hidden = animated();
    hidden.snapshot.timeline = { ...hidden.snapshot.timeline!, mainTrackHidden: true };
    expect(await hidden.refused({ lines: [upper] })).toMatch(/hidden animation track/);
  });

  it('takes a target only when it shows on the same frames as the sketch', async () => {
    const t = animated();
    expect(await t.refused({ lines: [upper], targetLayerId: 'lines' })).toMatch(/every frame.*frames 1-2, 5/);
    expect(await t.refused({ lines: [upper], targetLayerId: 'mouth' })).toMatch(/is a raster layer/);
    expect(await t.refused({ lines: [upper], newLayer: { name: 'x' }, targetLayerId: 'lines' })).toMatch(/not both/);

    const other = animated();
    other.snapshot.layers = other.snapshot.layers.map((l) => (l.id === 'mouth' ? { ...l, type: 'vector', vectorStrokes: [] } : l));
    expect(await other.refused({ lines: [upper], targetLayerId: 'mouth' })).toMatch(/frames 0-1, 4.*frames 1-2, 5/);
    other.snapshot.timeline!.tracks![0].cels = { 1: 'mouth', 2: 'mouth', 5: 'mouth' };
    expect((await other.ok({ lines: [upper], targetLayerId: 'mouth' })).layerId).toBe('mouth');
  });

  it('makes another ink cel where asked, and says so when the earlier one is locked', async () => {
    const t = animated();
    const first = await t.ok({ lines: [upper] });
    t.snapshot.layers = t.snapshot.layers.map((l) => (l.id === first.layerId ? { ...l, locked: true } : l));
    const res = await t.call({ lines: [lower] });
    expect(String(res.structuredContent?.error)).toMatch(/locked.*newLayer/);
    const second = await t.ok({ lines: [lower], newLayer: { name: 'Detail' } });
    expect(second.layerId).not.toBe(first.layerId);
    expect(seenOn(t.snapshot, second.layerId)).toEqual([1, 2, 5]);
    expect(seenOn(t.snapshot, first.layerId)).toEqual([1, 2, 5]);
  });

  it('keeps a layer that is on every frame as it was', async () => {
    const t = animated();
    t.snapshot.layers = [...t.snapshot.layers, layer('paper')];
    const res = await t.ok({ layerId: 'paper', lines: [upper] });
    expect(res.layerId).toBe('ink');
    expect(res.inkCel).toBeUndefined();
    expect(seenOn(t.snapshot, 'ink')).toHaveLength(8);
  });

  describe('lines shown as they are drawn', () => {
    /** The app's drafts with a clock of their own; `stopAt` is the frame the artist takes over at. */
    const live = (at: ReturnType<typeof setup>, stopAt = Infinity) => {
      let time = 0;
      let frames = 0;
      let stop = () => {};
      const drafts = new Map<string, { layerId: string; size: number; color: string }>();
      Object.assign(at.adapter.groups, {
        live: {
          ink: {
            start: (d: { strokeId: string; layerId: string; size: number; color: string }) => void drafts.set(d.strokeId, d),
            chunk: () => {},
            dispose: (_peer: string, id: string) => void drafts.delete(id),
            now: () => time,
            frame: async () => {
              time += 16;
              if (++frames >= stopAt) stop();
            },
            enabled: () => true,
            instant: () => false,
            watchArtist: (taken: () => void) => ((stop = taken), () => {}),
          },
        },
      });
      return { drafts, frames: () => frames };
    };

    it('grows on the sketch before the save, and leaves no draft behind', async () => {
      const at = setup();
      const { drafts, frames } = live(at);
      let shown: unknown[] = [];
      const save = at.vector.addLayer.getMockImplementation()!;
      at.vector.addLayer.mockImplementation(async (...args) => ((shown = [...drafts.values()]), save(...args)));
      await at.ok({ lines: [{ ...upper, width: 6 }] });
      expect(shown).toMatchObject([{ layerId: 'sketch', size: 6, color: '#000000' }]);
      expect(frames()).toBeGreaterThan(3);
      expect(drafts.size).toBe(0);
    });

    it('saves nothing when the artist takes over', async () => {
      const at = setup();
      const { drafts } = live(at, 2);
      const res = await at.call({ lines: [upper] });
      expect(res.isError).toBe(true);
      expect(at.vector.addLayer).not.toHaveBeenCalled();
      expect(at.updateLayer).not.toHaveBeenCalled();
      expect(drafts.size).toBe(0);
    });

    it('is not shown on a faded sketch, where the ink would look faint', async () => {
      const at = setup({ sketch: { opacity: 0.3 } });
      const { frames } = live(at);
      await at.ok({ lines: [upper] });
      expect(frames()).toBe(0);
    });
  });
});
