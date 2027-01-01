import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { clearSketchLocks, isSketchLocked } from '../sketchLock';
import { clearRegionCache } from '../tools/regions';

function makeCanvas(w: number, h: number) {
  return new Uint8ClampedArray(w * h * 4);
}

function drawBox(rgba: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, bw: number, bh: number) {
  const put = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    rgba.set([0, 0, 0, 255], (y * w + x) * 4);
  };
  for (let x = x0; x < x0 + bw; x++) {
    put(x, y0);
    put(x, y0 + 1);
    put(x, y0 + bh - 1);
    put(x, y0 + bh - 2);
  }
  for (let y = y0; y < y0 + bh; y++) {
    put(x0, y);
    put(x0 + 1, y);
    put(x0 + bw - 1, y);
    put(x0 + bw - 2, y);
  }
}

function makeLayer(partial: Partial<LayerItem> & { id: string; name: string }): LayerItem {
  return {
    type: 'raster',
    parentId: null,
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: 'normal',
    ...partial,
  };
}

interface Harness {
  snapshot: McpEditorSnapshot;
  pixels: Map<string, Uint8ClampedArray>;
  historyKey: string;
  writeRect: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
  adapter: McpEditorAdapter;
  revision: () => string;
}

function createHarness(opts: { docId?: string; width?: number; height?: number; layers?: LayerItem[] } = {}): Harness {
  const docId = opts.docId ?? 'doc-1';
  const width = opts.width ?? 100;
  const height = opts.height ?? 100;
  const layers = opts.layers ?? [
    makeLayer({ id: 'above', name: 'Above' }),
    makeLayer({ id: 'sketch', name: 'Sketch' }),
    makeLayer({ id: 'flats', name: 'Flats' }),
    makeLayer({ id: 'bg', name: 'Background' }),
  ];
  const snapshot: McpEditorSnapshot = {
    docId,
    name: 'Test',
    width,
    height,
    colorMode: 'color',
    activeLayerId: 'flats',
    layers,
    timeline: null,
  };
  const pixels = new Map<string, Uint8ClampedArray>();
  let historyCount = 0;

  const writeRect = vi.fn(
    async (_docId: string, layerId: string, rect: { x: number; y: number; width: number; height: number }, rgba: Uint8ClampedArray) => {
      let buf = pixels.get(layerId);
      if (!buf) {
        buf = makeCanvas(width, height);
        pixels.set(layerId, buf);
      }
      for (let y = 0; y < rect.height; y++) {
        const src = y * rect.width * 4;
        const dst = ((rect.y + y) * width + rect.x) * 4;
        buf.set(rgba.subarray(src, src + rect.width * 4), dst);
      }
      historyCount++;
    }
  );

  const render = vi.fn(async (_docId: string, view: { visibility: Record<string, boolean> }) => {
    const out = makeCanvas(width, height);
    for (let i = snapshot.layers.length - 1; i >= 0; i--) {
      const l = snapshot.layers[i];
      if (!view.visibility[l.id]) continue;
      const src = pixels.get(l.id);
      if (!src) continue;
      for (let p = 0; p < out.length; p += 4) {
        if (src[p + 3] > 0) out.set(src.subarray(p, p + 4), p);
      }
    }
    return { width, height, rgba: out };
  });

  const readLayer = vi.fn(async (_docId: string, layerId: string) => {
    const layer = snapshot.layers.find((l) => l.id === layerId);
    if (layer?.type === 'vector') return null;
    const buf = pixels.get(layerId);
    if (!buf) return null;
    return { x: 0, y: 0, width, height, rgba: new Uint8ClampedArray(buf) };
  });

  const renderPreview = vi.fn(async (_docId: string, opts: { maxSize?: number } = {}) => {
    const out = makeCanvas(width, height);
    out.fill(255);
    for (let i = snapshot.layers.length - 1; i >= 0; i--) {
      const l = snapshot.layers[i];
      if (!l.visible) continue;
      const src = pixels.get(l.id);
      if (!src) continue;
      for (let p = 0; p < out.length; p += 4) {
        if (src[p + 3] > 0) out.set(src.subarray(p, p + 4), p);
      }
    }
    void opts;
    return { width, height, rgba: out };
  });

  const adapter = {
    getActiveDocId: () => snapshot.docId,
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `h${historyCount}`,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    getColors: () => ({ foreground: '#112233', background: '#FFFFFF' }),
    getPalettes: () => [],
    getBrushes: () => [],
    afterAgentEdit: vi.fn(),
    applyStrokes: vi.fn().mockResolvedValue(undefined),
    renderPreview,
    groups: {
      raster: { readLayer, writeRect, render },
    },
  } as unknown as McpEditorAdapter;

  return {
    snapshot,
    pixels,
    get historyKey() {
      return `h${historyCount}`;
    },
    writeRect,
    render,
    adapter,
    revision: () => computeMcpRevision(snapshot, `h${historyCount}`),
  };
}

function twoBoxSketch(w = 100, h = 100) {
  const rgba = makeCanvas(w, h);
  drawBox(rgba, w, h, 8, 8, 36, 84);
  drawBox(rgba, w, h, 50, 8, 42, 84);
  return rgba;
}

beforeEach(() => {
  clearSketchLocks();
  clearRegionCache();
});

describe('regions_find, regions_fill, and sketch_lock', () => {
  it('finds closed areas, samples flat colour below, returns a PNG map, and locks the sketch', async () => {
    const h = createHarness();
    h.pixels.set('sketch', twoBoxSketch());

    // Pre-paint the right box on the flat layer below with green #22AA44.
    const flats = makeCanvas(100, 100);
    for (let y = 12; y < 88; y++) {
      for (let x = 54; x < 88; x++) flats.set([0x22, 0xaa, 0x44, 255], (y * 100 + x) * 4);
    }
    h.pixels.set('flats', flats);

    const res = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
      h.adapter
    );

    expect(res.isError).toBeUndefined();
    expect(res.content.some((c) => c.type === 'image')).toBe(true);
    const data = res.structuredContent as {
      regionSet: string;
      areas: Array<{ id: number; x: number; y: number; width: number; height: number; share: number; color: string | null; background?: boolean }>;
      omitted: number;
    };
    expect(data.regionSet).toBeTruthy();
    expect(data.areas).toHaveLength(3);
    expect(data.omitted).toBe(0);
    // Largest interior is the right box (width 42 vs 36), which already has #22AA44 on flats.
    expect(data.areas[0].color).toBe('#22AA44');
    // Second interior is the left box, still transparent -> null.
    expect(data.areas[1].color).toBeNull();
    // Background is last.
    expect(data.areas[2].background).toBe(true);
    // Sketch layer is now locked against agent edits.
    expect(isSketchLocked('doc-1', 'sketch')).toBe(true);
  });

  it('reads a vector sketch layer via isolated raster.render when readLayer returns null', async () => {
    const h = createHarness({
      layers: [
        makeLayer({ id: 'vec', name: 'Vector Lines', type: 'vector' }),
        makeLayer({ id: 'flats', name: 'Flats' }),
        makeLayer({ id: 'bg', name: 'Background' }),
      ],
    });
    h.pixels.set('vec', twoBoxSketch());

    const res = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'vec', closeGap: 2, minArea: 20 },
      h.adapter
    );

    expect(res.isError).toBeUndefined();
    expect(h.render).toHaveBeenCalledTimes(1);
    const vis = h.render.mock.calls[0][1].visibility;
    expect(vis.vec).toBe(true);
    expect(vis.flats).toBe(false);
    expect(vis.bg).toBe(false);
    expect((res.structuredContent as { areas: unknown[] }).areas).toHaveLength(3);
  });

  it('keeps only the last 4 region sets', async () => {
    const h = createHarness();
    h.pixels.set('sketch', twoBoxSketch());

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await dispatchMcpTool(
        { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
        'regions_find',
        { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
        h.adapter
      );
      ids.push((r.structuredContent as { regionSet: string }).regionSet);
    }

    // Oldest (ids[0]) was evicted; newest (ids[4]) still works.
    const expired = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet: ids[0],
        layerId: 'flats',
        fills: [{ area: 1, color: '#FF0000' }],
      },
      h.adapter
    );
    expect(expired.isError).toBe(true);
    expect(expired.content[0].type === 'text' && expired.content[0].text).toContain('Nothing was changed');
    expect(expired.content[0].type === 'text' && expired.content[0].text).toContain('regions_find');

    const ok = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet: ids[4],
        layerId: 'flats',
        fills: [{ area: 1, color: '#FF0000' }],
      },
      h.adapter
    );
    expect(ok.isError).toBeUndefined();
  });

  it('fills areas in one writeRect commit, keeps outside pixels, and reports remaining uncoloured areas', async () => {
    const h = createHarness();
    h.pixels.set('sketch', twoBoxSketch());
    const existing = makeCanvas(100, 100);
    // Pixel outside the filled box that must stay untouched.
    existing.set([9, 8, 7, 255], (2 * 100 + 2) * 4);
    h.pixels.set('flats', existing);

    const found = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
      h.adapter
    );
    const regionSet = (found.structuredContent as { regionSet: string }).regionSet;

    const filled = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'flats',
        fills: [{ area: 1, color: '#E03030' }],
        expand: 2,
      },
      h.adapter
    );

    expect(filled.isError).toBeUndefined();
    expect(h.writeRect).toHaveBeenCalledTimes(1);
    const flats = h.pixels.get('flats')!;
    // Outside pixel preserved.
    expect([...flats.subarray((2 * 100 + 2) * 4, (2 * 100 + 2) * 4 + 4)]).toEqual([9, 8, 7, 255]);
    // Area 1 (right box) painted red.
    expect([...flats.subarray((50 * 100 + 70) * 4, (50 * 100 + 70) * 4 + 4)]).toEqual([0xe0, 0x30, 0x30, 255]);
    // Area 2 is left. Area 3 is the background, which may stay as paper.
    const structured = filled.structuredContent as { remaining: number[] };
    expect(structured.remaining).toEqual([2]);
  });

  it('refuses stale fingerprint, wrong document, unknown/doubled area, and filling the sketch layer itself', async () => {
    const h = createHarness();
    h.pixels.set('sketch', twoBoxSketch());

    const found = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
      h.adapter
    );
    const regionSet = (found.structuredContent as { regionSet: string }).regionSet;

    // Duplicate area ID.
    const dup = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'flats',
        fills: [
          { area: 1, color: '#FF0000' },
          { area: 1, color: '#00FF00' },
        ],
      },
      h.adapter
    );
    expect(dup.isError).toBe(true);
    expect(dup.content[0].type === 'text' && dup.content[0].text).toContain('Nothing was changed');

    // Unknown area ID.
    const unknown = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'flats',
        fills: [{ area: 99, color: '#FF0000' }],
      },
      h.adapter
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].type === 'text' && unknown.content[0].text).toContain('Nothing was changed');

    // Wrong document.
    const other = createHarness({ docId: 'doc-2' });
    const wrongDoc = await dispatchMcpTool(
      { docId: 'doc-2', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: other.revision(),
        regionSet,
        layerId: 'flats',
        fills: [{ area: 1, color: '#FF0000' }],
      },
      other.adapter
    );
    expect(wrongDoc.isError).toBe(true);
    expect(wrongDoc.content[0].type === 'text' && wrongDoc.content[0].text).toContain('Nothing was changed');

    // Filling the sketch layer itself is refused even after releasing sketch_lock.
    await dispatchMcpTool({ docId: 'doc-1', sessionId: 's1', requestId: 'r1' }, 'sketch_lock', { layerId: 'sketch', locked: false }, h.adapter);
    expect(isSketchLocked('doc-1', 'sketch')).toBe(false);
    const onSketch = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'sketch',
        fills: [{ area: 1, color: '#FF0000' }],
      },
      h.adapter
    );
    expect(onSketch.isError).toBe(true);
    expect(onSketch.content[0].type === 'text' && onSketch.content[0].text).toContain('Nothing was changed');

    // Mutate one pixel of the sketch -> fingerprint changes -> refused!
    const mutated = new Uint8ClampedArray(h.pixels.get('sketch')!);
    mutated.set([0, 0, 0, 255], (1 * 100 + 1) * 4);
    h.pixels.set('sketch', mutated);
    const stale = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'flats',
        fills: [{ area: 1, color: '#FF0000' }],
      },
      h.adapter
    );
    expect(stale.isError).toBe(true);
    expect(stale.content[0].type === 'text' && stale.content[0].text).toContain('Nothing was changed');
    expect(stale.content[0].type === 'text' && stale.content[0].text).toContain('regions_find');
    expect(h.writeRect).not.toHaveBeenCalled();
  });

  it('fills when target layer is above the sketch but warns to move it below, and enforces requireWritableLayer rules', async () => {
    const h = createHarness({
      layers: [
        makeLayer({ id: 'above', name: 'Above' }),
        makeLayer({ id: 'sketch', name: 'Sketch' }),
        makeLayer({ id: 'hidden', name: 'Hidden', visible: false }),
        makeLayer({ id: 'alpha', name: 'AlphaLocked', alphaLocked: true }),
        makeLayer({ id: 'locked', name: 'Locked', locked: true }),
        makeLayer({ id: 'layer-bg', name: 'Background' }),
      ],
    });
    h.pixels.set('sketch', twoBoxSketch());

    const found = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
      h.adapter
    );
    const regionSet = (found.structuredContent as { regionSet: string }).regionSet;

    // Writable layer checks: hidden, alphaLocked, locked, Background all refused.
    for (const badId of ['hidden', 'alpha', 'locked', 'layer-bg']) {
      const bad = await dispatchMcpTool(
        { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
        'regions_fill',
        {
          expectedRevision: h.revision(),
          regionSet,
          layerId: badId,
          fills: [{ area: 1, color: '#3366FF' }],
        },
        h.adapter
      );
      expect(bad.isError, badId).toBe(true);
    }

    // Target above sketch: still fills and prints the exact warning!
    const above = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet,
        layerId: 'above',
        fills: [{ area: 1, color: '#3366FF' }],
      },
      h.adapter
    );
    expect(above.isError).toBeUndefined();
    expect(h.writeRect).toHaveBeenCalledTimes(1);
    const text = above.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
    expect(text).toContain('This layer is above the sketch; move it below.');
  });

  it('works on a hidden sketch layer, rejects stale revision, and rejects blank sketch layers without locking', async () => {
    const h = createHarness({
      layers: [
        makeLayer({ id: 'sketch', name: 'Hidden Sketch', visible: false }),
        makeLayer({ id: 'empty', name: 'Empty' }),
        makeLayer({ id: 'flats', name: 'Flats' }),
        makeLayer({ id: 'layer-bg', name: 'Background' }),
      ],
    });
    h.pixels.set('sketch', twoBoxSketch());

    // Stale expectedRevision rejected.
    const stale = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: 'stale-rev', layerId: 'sketch' },
      h.adapter
    );
    expect(stale.isError).toBe(true);
    expect(isSketchLocked('doc-1', 'sketch')).toBe(false);

    // Blank layer rejected without locking.
    const blank = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'empty' },
      h.adapter
    );
    expect(blank.isError).toBe(true);
    expect(isSketchLocked('doc-1', 'empty')).toBe(false);

    // Hidden sketch layer succeeds and locks.
    const hiddenOk = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 20 },
      h.adapter
    );
    expect(hiddenOk.isError).toBeUndefined();
    expect(isSketchLocked('doc-1', 'sketch')).toBe(true);
  });

  it('attaches pixel liveView with leak advice on large regions_fill, and keeps sketch_lock text-only', async () => {
    const h = createHarness();
    // Small box in center so filling background covers >50% of canvas and triggers leak advice.
    const sketch = makeCanvas(100, 100);
    drawBox(sketch, 100, 100, 40, 40, 20, 20);
    h.pixels.set('sketch', sketch);

    const found = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_find',
      { expectedRevision: h.revision(), layerId: 'sketch', closeGap: 2, minArea: 10 },
      h.adapter
    );
    const data = found.structuredContent as { regionSet: string; areas: Array<{ id: number; background?: boolean }> };
    const bgArea = data.areas.find((a) => a.background)!;

    const filled = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'regions_fill',
      {
        expectedRevision: h.revision(),
        regionSet: data.regionSet,
        layerId: 'flats',
        fills: [{ area: bgArea.id, color: '#2266CC' }],
      },
      h.adapter
    );
    expect(filled.isError).toBeUndefined();
    expect(filled.content.some((c) => c.type === 'image')).toBe(true);
    const text = filled.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ');
    expect(text).toContain('larger closeGap');

    const unlocked = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'sketch_lock',
      { layerId: 'sketch', locked: false },
      h.adapter
    );
    expect(unlocked.isError).toBeUndefined();
    expect(unlocked.content.some((c) => c.type === 'image')).toBe(false);
  });
});
