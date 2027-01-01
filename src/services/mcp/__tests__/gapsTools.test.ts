import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';

const native = vi.hoisted(() => {
  const listeners: ((ev: unknown) => void)[] = [];
  return {
    listeners,
    subscribeNativeHistory: vi.fn((cb: (ev: unknown) => void) => (listeners.push(cb), () => {})),
    subscribeNativeStrokeCommitted: vi.fn((cb: (ev: unknown) => void) => (listeners.push(cb), () => {})),
    getNativeDocumentState: vi.fn(),
    readNativeLayerBoundsRgba: vi.fn(),
  };
});
vi.mock('../../../utils/nativeEngineBridge', async (original) => ({ ...(await original<object>()), ...native }));

import { findGapsOnActiveLayer, useGapStore } from '../../../stores/useGapStore';
import { useDocumentStore } from '../../../stores/useDocumentStore';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { clearRegionCache } from '../tools/regions';

const W = 120;
const H = 100;

/** A box with a divider at y = 50 that leaves `gap` pixels open. */
function sketch(gap: number) {
  const rgba = new Uint8ClampedArray(W * H * 4);
  const put = (x: number, y: number) => rgba.set([0, 0, 0, 255], (y * W + x) * 4);
  for (let x = 10; x <= 110; x++) {
    for (const y of [10, 11, 89, 90]) put(x, y);
    if (x < 60 || x >= 60 + gap) for (const y of [49, 50, 51]) put(x, y);
  }
  for (let y = 10; y <= 90; y++) for (const x of [10, 11, 109, 110]) put(x, y);
  return { x: 0, y: 0, width: W, height: H, rgba };
}

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal', ...extra }) as LayerItem;

const history = (index: number) => ({ index, entries: Array.from({ length: index + 1 }, (_, i) => ({ id: `e${i}` })) });

function setup(gap = 3) {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: W, height: H, colorMode: 'color', activeLayerId: 'lines',
    layers: [layer('lines'), layer('words', { type: 'text' })], timeline: null,
  };
  const pixels = sketch(gap);
  const writeRect = vi.fn();
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => '1:e1:2',
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    afterAgentEdit: vi.fn(),
    groups: { raster: { readLayer: vi.fn(async () => pixels), writeRect } },
  } as unknown as McpEditorAdapter;
  const call = async (args: Record<string, unknown> = {}, tool = 'gaps_find') => {
    const res = await dispatchMcpTool({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, tool, { layerId: 'lines', ...args }, adapter);
    const text = res.content.map((c) => ('text' in c ? c.text : '')).join(' ');
    return { res, text, data: res.structuredContent as Record<string, any>, images: res.content.filter((c) => c.type === 'image').length };
  };
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  return { snapshot, pixels, writeRect, call, revision };
}

const marks = () => useGapStore.getState().marks['doc-1'];

beforeEach(() => {
  clearRegionCache();
  useGapStore.getState().clear('doc-1');
});

describe('gaps_find', () => {
  it('lists the openings on a marked picture with a close-up, and changes nothing', async () => {
    const t = setup();
    const before = t.pixels.rgba.slice();
    const { res, text, data, images } = await t.call();
    expect(res.isError, text).toBeFalsy();
    expect(images).toBe(2);
    expect(text).toContain('1 opening(s) up to 8 px in "lines", 1 probably unintended.');
    expect(text).toMatch(/Areas: 2 with the lines as they are, 3 with openings closed\./);
    expect(text).toMatch(/1\. leak \(narrow\), 3 px at \(\d+,50\), ends \(59,50\) and \(63,50\), joins A and B\./);
    expect(data.gaps[0]).toMatchObject({ number: 1, width: 3, kind: 'leak' });
    expect(t.writeRect).not.toHaveBeenCalled();
    expect(t.pixels.rgba).toEqual(before);
    expect(marks()).toMatchObject({ layerId: 'lines', index: -1, historyKey: '1:e1:2' });
    expect(marks().gaps).toHaveLength(1);
  });

  it('marks nothing on the screen when told not to, and lists only the asked area', async () => {
    const t = setup();
    expect((await t.call({ show: false })).data.gaps).toHaveLength(1);
    expect(marks()).toBeUndefined();
    const elsewhere = await t.call({ area: { x: 0, y: 0, width: 30, height: 30 } });
    expect(elsewhere.data.gaps).toEqual([]);
    expect(elsewhere.text).toContain('No opening up to 8 px');
    expect(elsewhere.images).toBe(1);
  });

  it('refuses a layer without lines to check', async () => {
    expect((await setup().call({ layerId: 'words' })).text).toMatch(/text layer/);
  });

  it('takes the marks away when the drawing changes, not on a late report of the same history', async () => {
    const t = setup();
    await t.call();
    const report = (index: number) => native.listeners.forEach((cb) => cb({ docId: 'doc-1', history: history(index) }));
    report(1);
    expect(marks()).toBeDefined();
    report(2);
    expect(marks()).toBeUndefined();
  });

  it('is said by regions_find, which closes such openings by itself', async () => {
    const open = setup(3);
    const found = await open.call({ expectedRevision: await open.revision() }, 'regions_find');
    expect(found.text).toMatch(/1 opening\(s\) up to 4 px were bridged at \(\d+,50\); gaps_find shows them\./);
    expect(found.data.bridged).toHaveLength(1);
    expect(found.data.areas).toHaveLength(3);
    clearRegionCache();

    const closed = setup(0);
    const none = await closed.call({ expectedRevision: await closed.revision() }, 'regions_find');
    expect(none.text).not.toMatch(/bridged/);
    expect(none.data.bridged).toBeUndefined();
  });
});

describe('findGapsOnActiveLayer', () => {
  it('marks the openings of the active layer without an agent', async () => {
    useDocumentStore.setState({ activeDocumentId: 'doc-1' });
    native.getNativeDocumentState.mockResolvedValue({ activeLayerId: 'lines', dimensions: { width: W, height: H }, history: history(1) });
    native.readNativeLayerBoundsRgba.mockResolvedValue(sketch(3));
    await findGapsOnActiveLayer();
    expect(native.readNativeLayerBoundsRgba).toHaveBeenCalledWith('lines', 'doc-1');
    expect(marks()).toMatchObject({ layerId: 'lines', historyKey: '1:e1:2' });
    expect(marks().gaps).toHaveLength(1);
    const store = useGapStore.getState();
    expect(store.step('doc-1', -1)).toBe(marks().gaps[0]);
    expect(marks().index).toBe(0);
    store.clear('doc-1');
    expect(marks()).toBeUndefined();
  });
});
