import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { alignment, pictureMatrix, proportions, useCompareGuideStore, type CompareGuide } from '../../../stores/useCompareGuideStore';
import { useDocumentStore } from '../../../stores/useDocumentStore';
import {
  addMarkPoint,
  clearMotionPlan,
  emptyPlan,
  finishMotionMarks,
  markShapes,
  startMotionMarks,
  useMotionPlanStore,
} from '../../../stores/useMotionPlanStore';
import { useSubViewStore, type SubViewImageItem } from '../../../stores/useSubViewStore';
import { usePlaybackStore } from '../../../utils/animationPlayback';
import { canvasToScreen } from '../../../utils/canvasUtils';
import { decodePng, type Rgba } from '../../../utils/pixelPatch';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';

const ctx = { sessionId: 's', requestId: 'r', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

/** A transparent picture with one opaque black square. */
function square(size: number, x: number, y: number, side: number): Rgba {
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let row = y; row < y + side; row++) {
    for (let column = x; column < x + side; column++) rgba.set([0, 0, 0, 255], (row * size + column) * 4);
  }
  return { width: size, height: size, rgba };
}
const white = (size: number) => ({ width: size, height: size, rgba: new Uint8ClampedArray(size * size * 4).fill(255) });

/** Cels by ID; what each shows alone, on a 100 px picture of a 200 px canvas. */
const CELS: Record<string, Rgba> = {
  a: square(100, 10, 10, 10),
  b: square(100, 30, 10, 10),
  c: square(100, 70, 10, 10),
  face: square(100, 20, 20, 40),
};

const BASE_TIMELINE = (): AnimationTimeline => ({
  fps: 12, totalFrames: 12, currentFrame: 2, loop: true, isPlaying: false,
  cels: { 0: 'a', 1: 'a', 2: 'b', 3: 'b', 4: 'b', 5: 'b', 7: 'c', 8: 'a' },
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
});

/** The only things of the editor these tools may touch: none of them writes. */
const READS = new Set([
  'getActiveDocId', 'getSnapshot', 'getHistoryKey', 'getBusyReason', 'renderPreview', 'groups', 'isLayerEffectivelyVisible',
  'getArtistInputCount', 'then',
]);

function setup(timeline: AnimationTimeline | null = BASE_TIMELINE()) {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 200, height: 200, colorMode: 'color', activeLayerId: 'a',
    layers: [layer('a'), layer('b'), layer('c'), layer('face', { visible: false })],
    timeline,
  };
  const preview = white(100);
  const renderPreview = vi.fn(async (_doc: string, _size: number, view?: { frame?: number }) => ({
    ...preview,
    frame: view?.frame ?? snapshot.timeline?.currentFrame ?? null,
  }));
  const renderLayers = vi.fn(async (_doc: string, ids: string[]) => CELS[ids[0]]);
  const decodePicture = vi.fn(async (bytes: Uint8Array) => decodePng(bytes));
  const editor = { references: true };
  const touched = new Set<string>();
  const adapter = new Proxy(
    {
      getActiveDocId: () => 'doc-1',
      getSnapshot: () => snapshot,
      getHistoryKey: async () => '1:e1',
      getBusyReason: async () => null,
      isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
      renderPreview,
      groups: { storyboard: { renderLayers }, raster: { decodePicture } },
    },
    { get: (target, key) => (touched.add(String(key)), Reflect.get(target, key)) }
  ) as unknown as McpEditorAdapter;
  const options = { get references() { return editor.references; } };
  const run = (name: string, args: Record<string, unknown> = {}) => dispatchMcpTool(ctx, name, args, adapter, options);
  return { snapshot, preview, renderPreview, renderLayers, decodePicture, adapter, editor, run, touched };
}

type Result = { content: Array<{ type: string; text?: string; data?: string }>; structuredContent?: unknown; isError?: boolean };
const data = (res: Result) => res.structuredContent as Record<string, any>;
const text = (res: Result) => res.content.map((c) => c.text ?? '').join(' ');
const picture = (res: Result): Rgba =>
  decodePng(Uint8Array.from(atob(res.content.find((c) => c.type === 'image')!.data!), (c) => c.charCodeAt(0)));

beforeEach(() => {
  useDocumentStore.setState({ activeDocumentId: 'doc-1', documents: [{ id: 'doc-1', name: 'Doc' } as never], animationTimeline: null });
  useMotionPlanStore.reset();
  useCompareGuideStore.reset();
  usePlaybackStore.reset();
  const src = `data:image/png;base64,${bytesToBase64(encodeRgbaPng(100, 100, square(100, 20, 20, 40).rgba))}`;
  useSubViewStore.setState({ items: [{ id: 'sheet', name: 'sheet.png', src, width: 100, height: 100 } as SubViewImageItem] });
});

describe('motion_plan', () => {
  const arcs = [{ points: [[20, 100], [100, 40], [180, 100]], label: 'hand' }];
  const spacing = [{ points: [[20, 150], [40, 150], [80, 150]] }];

  it('keeps marks out of the artwork: nothing is written and the document, revision and preview stay as they were', async () => {
    const { run, snapshot, preview, touched, adapter } = setup();
    const document = JSON.stringify(useDocumentStore.getState().documents);
    const revision = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    const before = JSON.stringify(snapshot);
    const res = await run('motion_plan', { arcs, spacing, poses: [{ x: 40, y: 40, number: 1, frame: 2 }] });

    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain('not artwork');
    expect(text(res)).toContain('20, 40 px between neighbours');
    expect(text(res)).toContain('hand');
    // The reply's picture has the marks; the render it was copied from does not.
    expect(picture(res).rgba.some((value, i) => i % 4 === 0 && value < 200)).toBe(true);
    expect(preview.rgba.every((value) => value === 255)).toBe(true);
    expect([...touched].filter((key) => !READS.has(key))).toEqual([]);
    expect(JSON.stringify(snapshot)).toBe(before);
    expect(JSON.stringify(useDocumentStore.getState().documents)).toBe(document);
    expect(computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'))).toBe(revision);
  });

  it('replaces the kind given, keeps the others, and switches and clears them', async () => {
    const { run } = setup();
    await run('motion_plan', { arcs, spacing });
    await run('motion_plan', { arcs: [{ points: [[0, 0], [10, 10]] }], show: { spacing: false } });
    const plan = () => useMotionPlanStore.getState().plans['doc-1'];
    expect(plan().arcs).toHaveLength(1);
    expect(plan().arcs[0].points).toEqual([[0, 0], [10, 10]]);
    expect(plan().spacing).toHaveLength(1);
    expect(plan().show).toMatchObject({ arcs: true, spacing: false });
    await run('motion_plan', { clear: true });
    expect(plan()).toBeUndefined();
  });

  it('is dropped when its tab closes', async () => {
    await setup().run('motion_plan', { arcs });
    useDocumentStore.setState({ activeDocumentId: null, documents: [] });
    expect(useMotionPlanStore.getState().plans).toEqual({});
  });

  it('keeps sizes and upright text at any zoom and flip, and lets the poses of this frame stand out', () => {
    const plan = {
      ...emptyPlan(),
      spacing: [{ points: [[20, 150], [40, 150]] as [number, number][] }],
      poses: [{ x: 10, y: 10, number: 1, frame: 2 }, { x: 60, y: 10, number: 2, frame: 5 }],
    };
    const view = (zoom: number, flipX = false) =>
      markShapes(plan, 2, (x, y) => canvasToScreen(x, y, { x: 0, y: 0 }, zoom, 0, { width: 200, height: 200 }, flipX));
    const [near, far] = [view(8, true), view(1)];
    expect(near.map((s) => (s.type === 'circle' ? s.radius : s.type === 'line' ? s.width : s.text)))
      .toEqual(far.map((s) => (s.type === 'circle' ? s.radius : s.type === 'line' ? s.width : s.text)));
    const circles = far.flatMap((s) => (s.type === 'circle' ? [s] : []));
    expect(circles.map((c) => [c.radius, c.filled])).toEqual([[13, true], [10, false]]);
    // Flipped, the marks move to the other side; a label is only a position and words, never mirrored.
    expect(near.flatMap((s) => (s.type === 'circle' ? [s.at.x] : []))[0]).toBeGreaterThan(0);
    expect(circles[0].at.x).toBeLessThan(0);
  });

  it('lets the artist add marks with clicks, without an agent', () => {
    useDocumentStore.setState({ animationTimeline: BASE_TIMELINE() });
    startMotionMarks('arcs');
    addMarkPoint(1.4, 2.6);
    addMarkPoint(30, 40);
    startMotionMarks('poses');
    addMarkPoint(5, 5);
    addMarkPoint(9, 9);
    finishMotionMarks();
    const plan = useMotionPlanStore.getState().plans['doc-1'];
    expect(plan.arcs).toEqual([{ points: [[1, 3], [30, 40]] }]);
    expect(plan.poses).toEqual([{ x: 5, y: 5, number: 1, frame: 2 }, { x: 9, y: 9, number: 2, frame: 2 }]);
    expect(useMotionPlanStore.getState().adding).toBeNull();
    clearMotionPlan();
    expect(useMotionPlanStore.getState().plans).toEqual({});
  });

  it('keeps nothing of a path with one point', () => {
    startMotionMarks('ground');
    addMarkPoint(1, 1);
    finishMotionMarks();
    expect(useMotionPlanStore.getState().plans['doc-1'].ground).toEqual([]);
  });
});

describe('compare_guide', () => {
  // The reference head is 40 px tall with its eyes half way down; the drawing's is twice as tall, eyes lower.
  const source = { top: [40, 20], chin: [40, 60], eyes: [40, 40], jawLeft: [30, 50], jawRight: [50, 50] };
  const target = { top: [100, 40], chin: [100, 120], eyes: [100, 82], jawLeft: [78, 100], jawRight: [122, 100] };
  const guide = (): CompareGuide => useCompareGuideStore.getState().guides['doc-1'];

  it('gives the differences in percent of the head, with a picture, and changes nothing', async () => {
    const { run, snapshot, preview, touched } = setup();
    const before = JSON.stringify(snapshot);
    const document = JSON.stringify(useDocumentStore.getState().documents);
    const res = await run('compare_guide', { referenceId: 'sheet', source, target });

    expect(res.isError).toBeFalsy();
    expect(data(res).source).toEqual({ eyeHeight: 50, jawWidth: 50 });
    expect(data(res).target).toEqual({ eyeHeight: 52.5, jawWidth: 55 });
    expect(data(res).difference).toEqual({ eyeHeight: 2.5, jawWidth: 5 });
    expect(data(res).scale).toBe(2);
    expect(text(res)).toContain('eyes sit 2.5 % lower and the jaw is 5 % wider');
    expect(guide()).toMatchObject({ opacity: 0.35, lines: true, visible: true, fromReferences: true });
    expect(picture(res).rgba.some((value, i) => i % 4 === 0 && value < 255)).toBe(true);
    expect(preview.rgba.every((value) => value === 255)).toBe(true);
    expect([...touched].filter((key) => !READS.has(key))).toEqual([]);
    expect(JSON.stringify(snapshot)).toBe(before);
    expect(JSON.stringify(useDocumentStore.getState().documents)).toBe(document);
  });

  it('changes how it is shown later without the rest, and keeps the marks', async () => {
    const { run, decodePicture } = setup();
    await run('compare_guide', { referenceId: 'sheet', source, target });
    await run('compare_guide', { opacity: 0.6, lines: false, visible: false, offset: { x: 5, y: -5 } });
    expect(guide()).toMatchObject({ opacity: 0.6, lines: false, visible: false, offset: { x: 5, y: -5 }, source, target });
    expect(decodePicture).toHaveBeenCalledTimes(1);
    await run('compare_guide', { clear: true });
    expect(guide()).toBeUndefined();
  });

  it('guesses nothing: without both sets of marks it asks for them', async () => {
    const { run } = setup();
    for (const args of [{ referenceId: 'sheet', source }, { referenceId: 'sheet', target }, { opacity: 0.5 }]) {
      const res = await run('compare_guide', args);
      expect(res.isError).toBe(true);
      expect(text(res)).toContain('top and chin');
    }
    const same = await run('compare_guide', { referenceId: 'sheet', source: { top: [1, 1], chin: [1, 1] }, target });
    expect(text(same)).toContain('same point');
    expect(useCompareGuideStore.getState().guides).toEqual({});
  });

  it('uses a reference only while it is shared, asking again after the slow steps', async () => {
    const off = setup();
    off.editor.references = false;
    expect(text(await off.run('compare_guide', { referenceId: 'sheet', source, target }))).toContain('has not shared');

    const midway = setup();
    midway.decodePicture.mockImplementationOnce(async (bytes) => {
      midway.editor.references = false;
      return decodePng(bytes);
    });
    expect((await midway.run('compare_guide', { referenceId: 'sheet', source, target })).isError).toBe(true);
    expect(useCompareGuideStore.getState().guides).toEqual({});

    const later = setup();
    await later.run('compare_guide', { referenceId: 'sheet', source, target });
    later.editor.references = false;
    const refused = await later.run('compare_guide', { opacity: 1 });
    expect(refused.isError).toBe(true);
    expect(refused.content.some((c) => c.type === 'image')).toBe(false);
    expect(guide().opacity).toBe(0.35);
    expect((await later.run('compare_guide', { clear: true })).isError).toBeFalsy();
  });

  it('compares with a hidden drawing or the drawing at a frame, in document pixels', async () => {
    const { run, renderLayers, editor } = setup();
    editor.references = false;
    const marks = { top: [100, 40], chin: [100, 120] };
    expect((await run('compare_guide', { layerId: 'face', source: marks, target: marks })).isError).toBeFalsy();
    expect(guide()).toMatchObject({ pixelsPerUnit: 0.5, fromReferences: false });
    expect((await run('compare_guide', { frame: 7, source: marks, target: marks })).isError).toBeFalsy();
    expect(renderLayers.mock.calls.map((call) => call[1])).toEqual([['face'], ['c']]);
    expect(text(await run('compare_guide', { frame: 6, source: marks, target: marks }))).toContain('no drawing');
  });

  it('moves, scales and turns without stretching', () => {
    // Head upright in the source, lying to the right in the drawing, at twice the size.
    const at = { source: { top: [10, 10] as [number, number], chin: [10, 20] as [number, number] },
      target: { top: [50, 50] as [number, number], chin: [70, 50] as [number, number] }, offset: { x: 0, y: 3 } };
    const { scale, degrees, toDocument, toSource } = alignment(at);
    expect(scale).toBeCloseTo(2);
    expect(degrees).toBeCloseTo(-90);
    expect(toDocument(10, 20).x).toBeCloseTo(70);
    expect(toDocument(10, 20).y).toBeCloseTo(53);
    expect(toDocument(15, 10).x).toBeCloseTo(50);
    expect(toDocument(15, 10).y).toBeCloseTo(43);
    const back = toSource(toDocument(3, 17).x, toDocument(3, 17).y);
    expect([back.x, back.y]).toEqual([expect.closeTo(3), expect.closeTo(17)]);
  });

  it('measures eyes along the head, whichever way it leans', () => {
    expect(proportions({ top: [0, 0], chin: [100, 0], eyes: [40, 30], jawLeft: [70, -20], jawRight: [70, 20] }))
      .toEqual({ eyeHeight: 40, jawWidth: 40 });
    expect(proportions({ top: [0, 0], chin: [0, 100] })).toEqual({});
  });

  it('follows a flipped canvas view', () => {
    const marks = { top: [0, 0] as [number, number], chin: [0, 10] as [number, number] };
    const flat = { source: marks, target: marks, offset: { x: 0, y: 0 }, pixelsPerUnit: 1 } as CompareGuide;
    const view = (flipX: boolean) =>
      pictureMatrix(flat, (x, y) => canvasToScreen(x, y, { x: 0, y: 0 }, 2, 0, { width: 200, height: 200 }, flipX));
    expect(view(false)).toEqual([2, 0, 0, 2, -200, -200].map((v) => expect.closeTo(v)));
    expect(view(true)).toEqual([-2, 0, 0, 2, 200, -200].map((v) => expect.closeTo(v)));
  });
});

describe('animation_preview mode timing', () => {
  it('shows each drawing with its time and how far it moved, holds and empty frames included', async () => {
    const { run, renderLayers } = setup();
    const res = await run('animation_preview', { mode: 'timing' });
    expect(res.isError).toBeFalsy();
    expect(data(res).drawings).toEqual([
      { frame: 0, hold: 2, ms: 167, empty: false },
      { frame: 2, hold: 4, ms: 333, empty: false },
      { frame: 6, hold: 1, ms: 83, empty: true },
      { frame: 7, hold: 1, ms: 83, empty: false },
      { frame: 8, hold: 1, ms: 83, empty: false, sameAsFrame: 0 },
      { frame: 9, hold: 3, ms: 250, empty: true },
    ]);
    // The pictures are half the canvas, so 20 px in them are 40 document px. Nothing is measured across a gap.
    expect(data(res).changes).toEqual([
      { from: 0, to: 2, moved: 40, dx: 40, dy: 0, differentPercent: 100 },
      { from: 7, to: 8, moved: 120, dx: -120, dy: 0, differentPercent: 100 },
    ]);
    // Drawings a, b and c, each rendered once.
    expect(renderLayers).toHaveBeenCalledTimes(3);
    expect(picture(res).width).toBeGreaterThan(0);
  });

  it('measures what moved, whatever stands still on another track', async () => {
    const still = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, 'c']));
    const timeline = { ...BASE_TIMELINE(), cels: { 0: 'a', 1: 'b' }, tracks: [{ id: 't2', name: 'Background', cels: still }] };
    const res = await setup(timeline).run('animation_preview', { mode: 'timing', from: 0, to: 1 });
    expect(data(res).changes).toEqual([{ from: 0, to: 1, moved: 40, dx: 40, dy: 0, differentPercent: 100 }]);
  });

  it('counts only the frames of the range, and every track in what is shown', async () => {
    const timeline = { ...BASE_TIMELINE(), tracks: [{ id: 't2', name: 'B', cels: { 2: 'a' } }] };
    const res = await setup(timeline).run('animation_preview', { mode: 'timing', from: 3, to: 4 });
    expect(data(res).drawings).toEqual([{ frame: 3, hold: 2, ms: 167, empty: false }]);
    expect(data(res).changes).toEqual([]);
  });

  it('shows at most 24 drawings and says where to go on', async () => {
    const cels = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i, i % 2 ? 'a' : 'b']));
    const res = await setup({ ...BASE_TIMELINE(), totalFrames: 30, cels }).run('animation_preview', { mode: 'timing' });
    expect(data(res).drawings).toHaveLength(24);
    expect(text(res)).toContain('call again from frame 24');
  });

  it('refuses a range outside the timeline and fields of the other modes', async () => {
    const { run } = setup();
    for (const args of [{ mode: 'timing', from: 5, to: 2 }, { mode: 'timing', to: 12 }, { mode: 'timing', frames: [1] }, { from: 1 }]) {
      expect((await run('animation_preview', args)).isError).toBe(true);
    }
  });
});

describe('animation_play', () => {
  beforeEach(() => usePlaybackStore.setState({ host: 'doc-1' }));

  it('asks the timeline to play a range and says where the playhead goes back to', async () => {
    const { run, touched, snapshot } = setup();
    const before = JSON.stringify(snapshot);
    const res = await run('animation_play', { action: 'play', from: 2, to: 7, speed: 0.25, loop: true });
    expect(res.isError).toBeFalsy();
    expect(usePlaybackStore.getState().play).toMatchObject({ docId: 'doc-1', from: 2, to: 7, speed: 0.25, loop: true, back: 2 });
    expect(data(res)).toMatchObject({ playing: true, seconds: 2, fps: 12 });
    expect([...touched].filter((key) => !READS.has(key))).toEqual([]);
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it('plays the whole length once at normal speed by default', async () => {
    await setup().run('animation_play', { action: 'play' });
    expect(usePlaybackStore.getState().play).toMatchObject({ from: 0, to: 11, speed: 1, loop: false });
  });

  it('refuses a bad range, a drawing without a timeline and a timeline that is not on screen', async () => {
    expect((await setup().run('animation_play', { action: 'play', from: 9, to: 3 })).isError).toBe(true);
    expect((await setup().run('animation_play', { action: 'play', to: 12 })).isError).toBe(true);
    expect((await setup(null).run('animation_play', { action: 'play' })).isError).toBe(true);
    usePlaybackStore.setState({ host: null });
    expect(text(await setup().run('animation_play', { action: 'play' }))).toContain('not on screen');
    expect(usePlaybackStore.getState().play).toBeNull();
  });

  it("stops its own play, and leaves the artist's running", async () => {
    const own = setup();
    await own.run('animation_play', { action: 'play' });
    expect(data(await own.run('animation_play', { action: 'stop' }))).toEqual({ playing: false });
    expect(usePlaybackStore.getState().play).toBeNull();
    const artists = setup({ ...BASE_TIMELINE(), isPlaying: true });
    expect(text(await artists.run('animation_play', { action: 'stop' }))).toContain('artist is playing');
  });
});
