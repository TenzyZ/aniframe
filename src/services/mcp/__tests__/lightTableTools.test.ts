/** `light_table`: pinned drawings guide an in-between and change nothing. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentStore } from '../../../stores/useDocumentStore';
import { placeLightPin, setLightPin, useLightTableStore } from '../../../stores/useLightTableStore';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { decodePng, type Rgba } from '../../../utils/pixelPatch';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';

const layer = (id: string) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal' }) as LayerItem;

/** A clear 100 px drawing of the 200 px canvas with one black 10 px square at (x, y). */
function square(x: number, y: number): Rgba {
  const rgba = new Uint8ClampedArray(100 * 100 * 4);
  for (let row = y; row < y + 10; row++) for (let column = x; column < x + 10; column++) rgba.set([0, 0, 0, 255], (row * 100 + column) * 4);
  return { width: 100, height: 100, rgba };
}
const CELS: Record<string, Rgba> = { a: square(10, 20), b: square(40, 40), c: square(60, 60), d: square(70, 70), e: square(80, 80) };

const TIMELINE: AnimationTimeline = {
  fps: 12, totalFrames: 6, currentFrame: 2, loop: true, isPlaying: false,
  cels: { 0: 'a', 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'e' },
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000000', nextTint: '#ffffff', opacity: 0.3 },
};

/** The only things of the editor the tool may touch: none of them writes. */
const READS = new Set(['getActiveDocId', 'getSnapshot', 'getHistoryKey', 'getBusyReason', 'renderPreview', 'groups', 'isLayerEffectivelyVisible', 'getArtistInputCount', 'then']);

function setup() {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 200, height: 200, colorMode: 'color', activeLayerId: 'b',
    layers: ['a', 'b', 'c', 'd', 'e'].map(layer), timeline: TIMELINE,
  };
  const white = new Uint8ClampedArray(100 * 100 * 4).fill(255);
  const renderLayers = vi.fn(async (_doc: string, ids: string[]) => CELS[ids[0]]);
  const touched = new Set<string>();
  const adapter = new Proxy(
    {
      getActiveDocId: () => 'doc-1',
      // A new object on each read, as the editor gives.
      getSnapshot: () => ({ ...snapshot }),
      getHistoryKey: async () => '1:e1',
      getBusyReason: async () => null,
      isLayerEffectivelyVisible: () => true,
      renderPreview: async () => ({ width: 100, height: 100, rgba: white, frame: 2 }),
      groups: { storyboard: { renderLayers } },
    },
    { get: (target, key) => (touched.add(String(key)), Reflect.get(target, key)) }
  ) as unknown as McpEditorAdapter;
  const run = (name: string, args: Record<string, unknown> = {}) =>
    dispatchMcpTool({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, name, args, adapter);
  return { snapshot, white, adapter, renderLayers, touched, run };
}

type Result = Awaited<ReturnType<ReturnType<typeof setup>['run']>>;
const text = (res: Result) => res.content.map((c) => (c.type === 'text' ? c.text : '')).join(' ');
const pins = (res: Result) => (res.structuredContent as { pins: Array<Record<string, unknown>> }).pins;
/** The grey of the picture at a pixel of the 100 px preview. */
const grey = (res: Result, x: number, y: number) => {
  const image = res.content.find((c) => c.type === 'image') as { data: string };
  const png = decodePng(Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0)));
  return png.rgba[(y * png.width + x) * 4];
};

beforeEach(() => {
  useDocumentStore.setState({ activeDocumentId: 'doc-1', documents: [{ id: 'doc-1', name: 'Doc' } as never], animationTimeline: null });
  useLightTableStore.reset();
});

describe('light_table', () => {
  it('sets and clears guides by the dedicated tool names without editing artwork', async () => {
    const { run, touched } = setup();
    const result = await run('light_table_set', { frame: 0, offsetX: 9 });
    expect(pins(result)).toMatchObject([{ layerId: 'a', offsetX: 9 }]);
    expect((await run('light_table_clear', { layerId: 'a' })).isError).toBeFalsy();
    expect(pins(await run('light_table', { action: 'get' }))).toEqual([]);
    expect([...touched].filter((key) => !READS.has(key))).toEqual([]);
  });

  it('shows another frame translucent and changes no pixel, timing or history', async () => {
    const { run, snapshot, white, adapter, touched } = setup();
    const before = JSON.stringify(snapshot);
    const revision = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    const res = await run('light_table', { action: 'set', frame: 0, opacity: 0.5 });

    expect(res.isError, text(res)).toBeFalsy();
    expect(pins(res)).toEqual([{ layerId: 'a', name: 'a', offsetX: 0, offsetY: 0, rotation: 0, opacity: 0.5 }]);
    expect(grey(res, 15, 25)).toBeGreaterThan(120);
    expect(grey(res, 15, 25)).toBeLessThan(135);
    expect(grey(res, 50, 50)).toBe(255);
    expect(white.every((value) => value === 255)).toBe(true);
    expect([...touched].filter((key) => !READS.has(key))).toEqual([]);
    expect(JSON.stringify(snapshot)).toBe(before);
    expect(computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'))).toBe(revision);
  });

  it('moves and turns a pin in document pixels, keeping what is not given', async () => {
    const { run } = setup();
    await run('light_table', { action: 'set', layerId: 'a', opacity: 1 });
    const moved = await run('light_table', { action: 'set', offsetX: 40 });
    // 40 document pixels are 20 of the preview's.
    expect([grey(moved, 35, 25), grey(moved, 15, 25)]).toEqual([0, 255]);
    const turned = await run('light_table', { action: 'set', layerId: 'a', offsetX: 0, rotation: 180 });
    expect(pins(turned)).toMatchObject([{ rotation: 180, opacity: 1, offsetX: 0 }]);
    // Half a turn about the middle of the canvas.
    expect([grey(turned, 85, 75), grey(turned, 15, 25)]).toEqual([0, 255]);
  });

  it('turns clockwise', () => {
    const place = placeLightPin({ layerId: 'a', offsetX: 0, offsetY: 0, rotation: 90, opacity: 1 }, 200, 100);
    const right = place.at(150, 50);
    expect([Math.round(right.x), Math.round(right.y)]).toEqual([100, 100]);
    const back = place.from(right.x, right.y);
    expect([Math.round(back.x), Math.round(back.y)]).toEqual([150, 50]);
  });

  it('keeps up to four pins, lists them and takes off one or all', async () => {
    const { run } = setup();
    for (const id of ['a', 'b', 'c', 'd', 'e']) await run('light_table', { action: 'set', layerId: id });
    expect(pins(await run('light_table', { action: 'get' })).map((p) => p.layerId)).toEqual(['b', 'c', 'd', 'e']);
    await run('light_table', { action: 'clear', layerId: 'c' });
    expect(pins(await run('light_table', { action: 'get' })).map((p) => p.layerId)).toEqual(['b', 'd', 'e']);
    expect((await run('light_table', { action: 'clear', layerId: 'c' })).isError).toBe(true);
    await run('light_table', { action: 'clear' });
    expect(useLightTableStore.getState().pins).toEqual({});
  });

  it('asks which drawing when it cannot tell', async () => {
    const { run } = setup();
    expect(text(await run('light_table', { action: 'set', rotation: 5 }))).toContain('layerId or frame');
    expect(text(await run('light_table', { action: 'set', layerId: 'a', frame: 0 }))).toContain('not both');
    expect((await run('light_table', { action: 'set', layerId: 'nope' })).isError).toBe(true);
  });

  it('shows pins in canvas_preview of the current frame only, and says they are not artwork', async () => {
    const { run } = setup();
    setLightPin('doc-1', 'a', { opacity: 1 });
    const current = await run('canvas_preview');
    expect(grey(current, 15, 25)).toBe(0);
    expect(text(current)).toContain('not artwork');
    const other = await run('canvas_preview', { frame: 4 });
    expect(grey(other, 15, 25)).toBe(255);
    expect(text(other)).not.toContain('light table');
  });

  /** What happens to the document while the tool waits for the editor to be idle. */
  const whileWaiting = (adapter: McpEditorAdapter, change: () => void) => {
    // The dispatcher's check passes two arguments; the next one with one is the tool's own wait.
    let started = false;
    adapter.getBusyReason = async (...asked) => {
      if (asked.length === 2) started = true;
      else if (started && asked.length === 1) change();
      return null;
    };
  };
  const removeA = (snapshot: McpEditorSnapshot) => () => {
    snapshot.layers = snapshot.layers.filter((l) => l.id !== 'a');
  };
  const reassignFrame0 = (snapshot: McpEditorSnapshot) => () => {
    snapshot.timeline = { ...snapshot.timeline!, cels: { ...snapshot.timeline!.cels, 0: 'c' } };
  };

  it.each([
    ['a removed layer', { layerId: 'a' }, removeA],
    ['a removed frame drawing', { frame: 0 }, removeA],
    ['a reassigned frame', { frame: 0 }, reassignFrame0],
    ['the only pin removed', { rotation: 5 }, removeA],
  ])('refuses %s that changed while it waited, leaving the pins as they were', async (_what, args, change) => {
    const { run, snapshot, adapter, renderLayers } = setup();
    if (!('layerId' in args) && !('frame' in args)) setLightPin('doc-1', 'a');
    else setLightPin('doc-1', 'b');
    const before = structuredClone(useLightTableStore.getState().pins);
    renderLayers.mockClear();
    whileWaiting(adapter, change(snapshot));

    const res = await run('light_table', { action: 'set', ...args });

    expect(res.isError, text(res)).toBe(true);
    expect(text(res)).toContain('Nothing was changed');
    expect(useLightTableStore.getState().pins).toEqual(before);
    expect(renderLayers).not.toHaveBeenCalled();
  });

  it('replies from the document as it is after the wait', async () => {
    const { run, snapshot, adapter } = setup();
    whileWaiting(adapter, () => {
      snapshot.layers = snapshot.layers.map((l) => (l.id === 'a' ? { ...l, name: 'renamed' } : l));
    });
    const res = await run('light_table', { action: 'set', layerId: 'a' });
    expect(text(res)).toContain('Pinned "renamed"');
    expect(pins(res)).toMatchObject([{ layerId: 'a', name: 'renamed' }]);
  });

  it('is dropped when its tab closes', () => {
    setLightPin('doc-1', 'a');
    useDocumentStore.setState({ activeDocumentId: null, documents: [] });
    expect(useLightTableStore.getState().pins).toEqual({});
  });
});
