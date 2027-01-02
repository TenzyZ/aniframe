import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { useSubViewStore, type SubViewImageItem } from '../../../stores/useSubViewStore';
import { parseTestXml } from '../../../utils/__tests__/svgTestXml';
import { sanitizeClearedFields, sanitizeWireLayer, sanitizeWireLayerPatch, serializeLayerForWire } from '../../../utils/collabSyncUtils';
import { fromNativeLayerNodeMeta, toNativeLayerNodeMeta } from '../../../utils/nativeEngineBridge';
import { decodePng } from '../../../utils/pixelPatch';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import {
  computeMcpRevision,
  dispatchMcpTool,
  type McpEditorAdapter,
  type McpEditorSnapshot,
} from '../mcpDispatcher';
import type { DispatchOptions } from '../mcpToolKit';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import type { RasterAdapter } from '../tools/raster';

vi.mock('../../../stores/useSubViewStore', async (original) => ({
  ...(await original<typeof import('../../../stores/useSubViewStore')>()),
  hydrateSubViewImages: vi.fn(async () => {}),
}));
vi.mock('../../../utils/lineTraceAsync', async () => {
  const { traceLines } = await import('../../../utils/lineTrace');
  return { traceLinesAsync: traceLines };
});

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

const layer = (id: string, extra: Partial<LayerItem> = {}) =>
  ({
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 1,
    parentId: null,
    blendMode: 'normal',
    ...extra,
  }) as LayerItem;

function barRgba(width: number, height: number) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 8; y < 12 && y < height; y++) {
    for (let x = 2; x < width - 2; x++) {
      rgba.set([20, 20, 20, 255], (y * width + x) * 4);
    }
  }
  return rgba;
}

const PNG_1X1 = bytesToBase64(encodeRgbaPng(1, 1, new Uint8ClampedArray([255, 0, 0, 255])));
const PNG_BAR = encodeRgbaPng(40, 20, barRgba(40, 20));
const SVG_DATA = '<svg width="20" height="10"><line x1="0" y1="0" x2="10" y2="5" stroke="#000000"/></svg>';

function makeFixture({
  animated = false,
  visiblePicture = true,
  width = 800,
  height = 600,
}: {
  animated?: boolean;
  visiblePicture?: boolean;
  width?: number;
  height?: number;
} = {}) {
  let history = 1;
  const layers: LayerItem[] = [
    layer('drawn-above-pic'),
    layer('vec-between', { type: 'vector', vectorStrokes: [] }),
    layer('pic', { isPicture: true, visible: visiblePicture }),
    layer('pic-above-drawn', { isPicture: true, visible: visiblePicture }),
    layer('ink'),
    layer('color'),
    layer('vec', { type: 'vector', vectorStrokes: [] }),
    layer('pic-folder', { type: 'folder' }),
    layer('pic-in-folder', { parentId: 'pic-folder', isPicture: true, visible: visiblePicture }),
    layer('outer-folder', { type: 'folder' }),
    layer('inner-folder', { type: 'folder', parentId: 'outer-folder' }),
    layer('nested-pic', { parentId: 'inner-folder', isPicture: true, visible: visiblePicture }),
    layer('drawn-folder', { type: 'folder' }),
    layer('drawn-in-folder', { parentId: 'drawn-folder' }),
    layer('cel-drawn'),
    layer('cel-pic', { isPicture: true, visible: visiblePicture }),
    layer('cel-folder-pic', { type: 'frame-folder' }),
    layer('cel-folder-pic-child', { parentId: 'cel-folder-pic', isPicture: true, visible: visiblePicture }),
    layer('cel-mouth-pic', { isPicture: true, visible: visiblePicture }),
    layer('layer-bg'),
  ];
  const timeline: AnimationTimeline | null = animated
    ? {
        fps: 12,
        totalFrames: 24,
        currentFrame: 0,
        cels: { 0: 'cel-drawn', 4: 'cel-pic', 5: 'cel-pic', 6: 'cel-pic', 8: 'cel-folder-pic' },
        tracks: [{ id: 'mouth', name: 'Mouth', cels: { 0: 'cel-mouth-pic' } }],
        onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
        isPlaying: false,
        loop: true,
      }
    : null;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1',
    name: 'Doc',
    width,
    height,
    colorMode: 'color',
    layers,
    activeLayerId: 'ink',
    timeline,
  };
  let historyLayers: LayerItem[][] = [layers.map((l) => ({ ...l }))];
  const record = () => {
    history++;
    historyLayers.push(snapshot.layers.map((l) => ({ ...l })));
  };

  const mocks = {
    importImage: vi.fn(async () => {
      record();
      return { layerId: 'imported-1', x: 0, y: 0, width: 10, height: 10 };
    }),
    readImage: vi.fn(async (path: string) =>
      path.endsWith('.svg') ? new TextEncoder().encode(SVG_DATA) : PNG_BAR
    ),
    readLayer: vi.fn<RasterAdapter['readLayer']>(async () => ({
      x: 0,
      y: 0,
      width: 40,
      height: 20,
      rgba: barRgba(40, 20),
    })),
    writeRect: vi.fn<RasterAdapter['writeRect']>(async () => {
      record();
    }),
    decodePicture: vi.fn<RasterAdapter['decodePicture']>(async (bytes) => decodePng(bytes)),
    render: vi.fn<RasterAdapter['render']>(async (_doc, opts) => {
      const area = opts.crop ?? { width: snapshot.width, height: snapshot.height };
      const longest = Math.max(area.width, area.height);
      const scale = longest > opts.maxSize ? opts.maxSize / longest : 1;
      const w = Math.max(1, Math.round(area.width * scale));
      const h = Math.max(1, Math.round(area.height * scale));
      return { width: w, height: h, rgba: new Uint8ClampedArray(w * h * 4) };
    }),
    vectorCommit: vi.fn(async () => {
      record();
      return { modified: true, addedIds: ['s1'] };
    }),
    vectorAddLayer: vi.fn(async () => {
      record();
      return { layerId: 'vec-new', addedIds: ['s1'] };
    }),
    copyPixels: vi.fn(async (_doc: string, _req: unknown, stillAllowed: () => Promise<void>) => {
      await stillAllowed();
      record();
      return { modified: true, dirtyRect: { x: 0, y: 0, width: 10, height: 10 } };
    }),
    duplicateLayer: vi.fn(async (_doc: string, id: string) => {
      record();
      return { layerId: `${id}-copy`, name: `${id} copy` };
    }),
    mergeLayerDown: vi.fn(async () => {
      record();
    }),
    mergeFolder: vi.fn(async () => {
      record();
      return { layerId: 'merged-folder' };
    }),
    mergeVisible: vi.fn(async () => {
      record();
      return { layerId: 'merged-visible' };
    }),
    editRegion: vi.fn(async (_doc: string, _id: string, _reg: unknown, action: { kind: string }) => {
      record();
      return action.kind === 'move_to_new_layer' ? { modified: true, newLayerId: 'lifted-1' } : { modified: true };
    }),
    duplicateCel: vi.fn(async () => {
      record();
      return { layerId: 'cel-copy', startFrame: 7, duration: 1 };
    }),
    createLayer: vi.fn(async (_doc: string, name: string) => {
      const id = `created-${history}`;
      snapshot.layers.unshift(layer(id, { name }));
      record();
      return { layerId: id };
    }),
    arrangeLayers: vi.fn(async (_doc: string, next: LayerItem[]) => {
      snapshot.layers = next;
      record();
    }),
    drawStrokes: vi.fn(async () => {
      record();
      return { modified: true };
    }),
    paintTransaction: vi.fn(async () => {
      record();
      return { modified: true, entryId: `e${history}`, changedLayerIds: ['ink'] };
    }),
  };

  const isVisible = (id: string) => {
    let cur = snapshot.layers.find((l) => l.id === id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      if (!cur.visible) return false;
      seen.add(cur.id);
      cur = cur.parentId ? snapshot.layers.find((l) => l.id === cur!.parentId) : undefined;
    }
    return true;
  };

  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_doc: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: isVisible,
    getColors: () => ({ foreground: '#112233', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    undoTo: vi.fn(async (_doc: string, index: number) => {
      history = index;
      snapshot.layers = (historyLayers[index - 1] ?? historyLayers[0]).map((l) => ({ ...l }));
    }),
    drawStrokes: mocks.drawStrokes,
    paintTransaction: mocks.paintTransaction,
    duplicateLayer: mocks.duplicateLayer,
    mergeLayerDown: mocks.mergeLayerDown,
    editRegion: mocks.editRegion,
    duplicateCel: mocks.duplicateCel,
    createLayer: mocks.createLayer,
    arrangeLayers: mocks.arrangeLayers,
    renderPreview: vi.fn(async () => null),
    groups: {
      files: { importImage: mocks.importImage, readImage: mocks.readImage },
      raster: {
        readLayer: mocks.readLayer,
        writeRect: mocks.writeRect,
        decodePicture: mocks.decodePicture,
        render: mocks.render,
      },
      vector: { commit: mocks.vectorCommit, addLayer: mocks.vectorAddLayer },
      copyRegion: { copyPixels: mocks.copyPixels },
      layerShapes: { mergeFolder: mocks.mergeFolder, mergeVisible: mocks.mergeVisible },
    },
  } as unknown as McpEditorAdapter;

  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (tool: string, args: Record<string, unknown>, options: DispatchOptions = {}) =>
    dispatchMcpTool(ctx, tool, { expectedRevision: await revision(), ...args }, adapter, {
      link: true,
      references: true,
      ...options,
    });
  const totalMutations = () =>
    [
      mocks.importImage,
      mocks.writeRect,
      mocks.vectorCommit,
      mocks.vectorAddLayer,
      mocks.copyPixels,
      mocks.duplicateLayer,
      mocks.mergeLayerDown,
      mocks.mergeFolder,
      mocks.mergeVisible,
      mocks.editRegion,
      mocks.duplicateCel,
      mocks.createLayer,
      mocks.arrangeLayers,
      mocks.drawStrokes,
      mocks.paintTransaction,
    ].reduce((sum, fn) => sum + fn.mock.calls.length, 0);

  return { snapshot, adapter, mocks, revision, call, totalMutations };
}

beforeEach(() => {
  useReferenceOverlayStore.getState().clear('doc-1');
  useSubViewStore.setState({
    items: [
      {
        id: 'sheet',
        name: 'sheet.png',
        src: `data:image/png;base64,${bytesToBase64(PNG_BAR)}`,
        width: 40,
        height: 20,
        zoom: 1,
      } as SubViewImageItem,
    ],
    activeId: 'sheet',
  });
  vi.stubGlobal(
    'DOMParser',
    class {
      parseFromString(xml: string) {
        return { documentElement: parseTestXml(xml), getElementsByTagName: () => [] };
      }
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const REFUSAL_PATTERN =
  /not allowed.*nothing was changed.*reference_view.*reference_place.*guide.*draw_strokes.*robot button/is;

interface RuleCase {
  label: string;
  tool: string;
  args: Record<string, unknown>;
  animated?: boolean;
  visiblePicture?: boolean;
}

const REFUSED_CASES: RuleCase[] = [
  { label: 'image_import with data', tool: 'image_import', args: { data: PNG_1X1 } },
  { label: 'image_import with path', tool: 'image_import', args: { path: 'C:\\refs\\pic.png' } },
  { label: 'cel_import with data', tool: 'cel_import', args: { frame: 0, data: PNG_1X1 }, animated: true },
  { label: 'cel_import with path', tool: 'cel_import', args: { frame: 0, path: 'C:\\refs\\pic.png' }, animated: true },
  { label: 'reference_place as layer', tool: 'reference_place', args: { id: 'sheet', as: 'layer' } },
  { label: 'reference_place as cel', tool: 'reference_place', args: { id: 'sheet', as: 'cel', frame: 0 }, animated: true },
  { label: 'raster_write with data', tool: 'raster_write', args: { layerId: 'ink', x: 0, y: 0, data: PNG_1X1 } },
  { label: 'svg_import with path', tool: 'svg_import', args: { layerId: 'vec', path: 'C:\\refs\\art.svg' } },
  { label: 'line_trace from reference', tool: 'line_trace', args: { reference: 'sheet', targetLayerId: 'vec' } },
  { label: 'line_trace from picture layer', tool: 'line_trace', args: { layerId: 'pic', targetLayerId: 'vec' } },
  { label: 'ink_extract on picture layer', tool: 'ink_extract', args: { layerId: 'pic' } },
  { label: 'ink_over on picture layer', tool: 'ink_over', args: { layerId: 'pic', targetLayerId: 'vec', sketchOpacity: 1, lines: [{ points: [[2, 10], [38, 10]] }] } },
  { label: 'layer_copy_region from picture layer', tool: 'layer_copy_region', args: { layerId: 'pic', targetLayerId: 'ink' } },
  { label: 'layer_duplicate on picture layer', tool: 'layer_duplicate', args: { layerId: 'pic' } },
  { label: 'layer_merge_down source is picture', tool: 'layer_merge_down', args: { layerId: 'pic-above-drawn' } },
  { label: 'layer_merge_down below is picture (skipping vector)', tool: 'layer_merge_down', args: { layerId: 'drawn-above-pic' } },
  { label: 'layer_merge folder with direct picture child', tool: 'layer_merge', args: { folderId: 'pic-folder' } },
  { label: 'layer_merge folder with nested picture', tool: 'layer_merge', args: { folderId: 'outer-folder' } },
  { label: 'layer_merge visible with visible picture', tool: 'layer_merge', args: { visible: true } },
  {
    label: 'region_edit move_to_new_layer on picture',
    tool: 'region_edit',
    args: { layerId: 'pic', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 }, action: 'move_to_new_layer' },
  },
  { label: 'cel_duplicate on picture cel (start frame)', tool: 'cel_duplicate', args: { frame: 4 }, animated: true },
  { label: 'cel_duplicate on picture cel (held frame)', tool: 'cel_duplicate', args: { frame: 6 }, animated: true },
  { label: 'cel_duplicate on picture frame-folder cel', tool: 'cel_duplicate', args: { frame: 8 }, animated: true },
  { label: 'cel_duplicate on picture cel (extra track)', tool: 'cel_duplicate', args: { frame: 0, track: 'mouth' }, animated: true },
];

const ALLOWED_CASES: RuleCase[] = [
  { label: 'reference_place as guide', tool: 'reference_place', args: { id: 'sheet', as: 'guide' } },
  { label: 'raster_write clear', tool: 'raster_write', args: { layerId: 'ink', x: 0, y: 0, clear: { width: 4, height: 4 } } },
  { label: 'svg_import inline data', tool: 'svg_import', args: { layerId: 'vec', data: SVG_DATA } },
  { label: 'line_trace from drawn layer', tool: 'line_trace', args: { layerId: 'ink', targetLayerId: 'vec' } },
  { label: 'ink_extract on drawn layer', tool: 'ink_extract', args: { layerId: 'ink' } },
  { label: 'ink_over on drawn layer', tool: 'ink_over', args: { layerId: 'ink', targetLayerId: 'vec', sketchOpacity: 1, lines: [{ points: [[2, 10], [38, 10]] }] } },
  { label: 'layer_copy_region drawn to drawn', tool: 'layer_copy_region', args: { layerId: 'ink', targetLayerId: 'color' } },
  { label: 'layer_copy_region drawn to picture', tool: 'layer_copy_region', args: { layerId: 'ink', targetLayerId: 'pic' } },
  { label: 'layer_duplicate on drawn layer', tool: 'layer_duplicate', args: { layerId: 'ink' } },
  { label: 'layer_merge_down drawn onto drawn', tool: 'layer_merge_down', args: { layerId: 'ink' } },
  { label: 'layer_merge folder with only drawn layers', tool: 'layer_merge', args: { folderId: 'drawn-folder' } },
  { label: 'layer_merge visible when all picture layers are hidden', tool: 'layer_merge', args: { visible: true }, visiblePicture: false },
  {
    label: 'region_edit move_to_new_layer on drawn layer',
    tool: 'region_edit',
    args: { layerId: 'ink', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 }, action: 'move_to_new_layer' },
  },
  {
    label: 'region_edit clear on picture layer',
    tool: 'region_edit',
    args: { layerId: 'pic', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 }, action: 'clear' },
  },
  {
    label: 'region_edit fill on picture layer',
    tool: 'region_edit',
    args: { layerId: 'pic', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 }, action: 'fill', color: '#FF0000' },
  },
  { label: 'cel_duplicate on drawn cel', tool: 'cel_duplicate', args: { frame: 0 }, animated: true },
];

describe('picture copy rule (single calls)', () => {
  it.each(REFUSED_CASES)('refuses $label when pictures switch is off and allows it when on', async (tc) => {
    const off = makeFixture({ animated: tc.animated, visiblePicture: tc.visiblePicture });
    const refused = await off.call(tc.tool, tc.args, { pictures: false });
    expect(refused.isError, tc.label).toBe(true);
    expect(String(refused.structuredContent?.error ?? '')).toMatch(REFUSAL_PATTERN);
    expect(off.totalMutations()).toBe(0);

    const on = makeFixture({ animated: tc.animated, visiblePicture: tc.visiblePicture });
    const allowed = await on.call(tc.tool, tc.args, { pictures: true });
    expect(allowed.isError, `${tc.label}: ${JSON.stringify(allowed.structuredContent)}`).toBeFalsy();
  });

  it.each(ALLOWED_CASES)('allows $label even when pictures switch is off', async (tc) => {
    const off = makeFixture({ animated: tc.animated, visiblePicture: tc.visiblePicture });
    const res = await off.call(tc.tool, tc.args, { pictures: false });
    expect(res.isError, `${tc.label}: ${JSON.stringify(res.structuredContent)}`).toBeFalsy();
  });
});

describe('picture copy rule (batch_edit: atomic paint and mixed)', () => {
  const strokeStep = (layerId = 'ink') => ({
    tool: 'draw_strokes',
    arguments: { layerId, strokes: [{ tool: 'pen', size: 4, points: [[10, 10], [20, 20]] }] },
  });
  const polyStep = (layerId = 'ink') => ({
    tool: 'fill_polygon',
    arguments: { layerId, points: [[0, 0], [10, 0], [10, 10]], color: '#112233' },
  });

  it('allows atomic paint batches on drawn and picture layers with switch off and on', async () => {
    for (const pictures of [false, true]) {
      for (const target of ['ink', 'pic']) {
        const fx = makeFixture();
        const res = await fx.call('batch_edit', { steps: [strokeStep(target), polyStep(target)] }, { pictures });
        expect(res.isError, `pictures=${pictures} target=${target}`).toBeFalsy();
        expect(fx.mocks.paintTransaction).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each(REFUSED_CASES)('blocks mixed batch with $label in preflight when switch is off, and runs when on', async (tc) => {
    const off = makeFixture({ animated: tc.animated, visiblePicture: tc.visiblePicture });
    const refused = await off.call(
      'batch_edit',
      { steps: [strokeStep('ink'), { tool: tc.tool, arguments: tc.args }] },
      { pictures: false }
    );
    expect(refused.isError, tc.label).toBe(true);
    expect(String(refused.structuredContent?.error ?? '')).toMatch(REFUSAL_PATTERN);
    expect(refused.structuredContent).toMatchObject({ applied: 0 });
    expect(off.totalMutations()).toBe(0);

    const on = makeFixture({ animated: tc.animated, visiblePicture: tc.visiblePicture });
    const allowed = await on.call(
      'batch_edit',
      { steps: [strokeStep('ink'), { tool: tc.tool, arguments: tc.args }] },
      { pictures: true }
    );
    expect(allowed.isError, `${tc.label}: ${JSON.stringify(allowed.structuredContent)}`).toBeFalsy();
  });

  it('ignores $name layer IDs in preflight and allows copying a layer made earlier in the batch', async () => {
    const fx = makeFixture();
    const res = await fx.call(
      'batch_edit',
      {
        steps: [
          { tool: 'layer_create', arguments: { name: 'Fresh', aboveLayerId: null }, as: 'fresh' },
          { tool: 'layer_copy_region', arguments: { layerId: '$fresh', targetLayerId: 'ink' } },
        ],
      },
      { pictures: false }
    );
    expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
    expect(fx.mocks.copyPixels).toHaveBeenCalledTimes(1);
  });

  it('catches a picture moved into a folder by an earlier batch step and rolls back atomically', async () => {
    const fx = makeFixture();
    const res = await fx.call(
      'batch_edit',
      {
        steps: [
          { tool: 'layer_move', arguments: { layerId: 'pic', targetLayerId: 'drawn-folder', position: 'inside' } },
          { tool: 'layer_merge', arguments: { folderId: 'drawn-folder' } },
        ],
      },
      { pictures: false }
    );
    expect(res.isError).toBe(true);
    expect(String(res.structuredContent?.error ?? '')).toMatch(REFUSAL_PATTERN);
    expect(fx.mocks.mergeFolder).not.toHaveBeenCalled();
    expect(fx.adapter.undoTo).toHaveBeenCalledTimes(1);
  });
});

describe('isPicture metadata, revision stability and sync', () => {
  it('does not change MCP revision for documents without isPicture', () => {
    const base: McpEditorSnapshot = {
      docId: 'doc-1',
      name: 'Doc',
      width: 100,
      height: 100,
      colorMode: 'color',
      layers: [layer('ink'), layer('layer-bg')],
      activeLayerId: 'ink',
      timeline: null,
    };
    const withUndefined: McpEditorSnapshot = {
      ...base,
      layers: [layer('ink', { isPicture: undefined }), layer('layer-bg', { isPicture: undefined })],
    };
    expect(computeMcpRevision(withUndefined, '1:e1')).toBe(computeMcpRevision(base, '1:e1'));
  });

  it('round-trips isPicture through native bridge converters and collab sanitization', () => {
    const pic = layer('pic', { isPicture: true });
    const drawn = layer('ink');
    expect(fromNativeLayerNodeMeta(toNativeLayerNodeMeta(pic)).isPicture).toBe(true);
    expect(fromNativeLayerNodeMeta(toNativeLayerNodeMeta(drawn)).isPicture).toBeUndefined();
    expect(sanitizeWireLayer(serializeLayerForWire(pic))?.isPicture).toBe(true);
    expect(sanitizeWireLayer(serializeLayerForWire(drawn))?.isPicture).toBeUndefined();
    expect(sanitizeWireLayerPatch({ isPicture: true }).isPicture).toBe(true);
    expect(sanitizeClearedFields(['isPicture'])).toEqual(['isPicture']);
  });
});

describe('tool descriptions and full_preview default size', () => {
  const OWNED_REFUSED = [
    'image_import',
    'cel_import',
    'reference_place',
    'raster_write',
    'svg_import',
    'line_trace',
    'ink_extract',
    'layer_copy_region',
  ];

  it('shortens refused tool descriptions and states the picture permission requirement', () => {
    const defs = buildMcpToolDefinitions('link');
    for (const name of OWNED_REFUSED) {
      const def = defs.find((d) => d.name === name);
      expect(def, name).toBeDefined();
      expect(def!.description, name).toContain("Needs the artist's permission to copy pictures.");
      expect(def!.description.length, name).toBeLessThan(200);
    }
  });

  it('defaults full_preview to 1568 px, allows explicit maxSize up to 4096, and keeps document coordinates right', async () => {
    const large = makeFixture({ width: 3000, height: 2000 });
    const defPreview = await dispatchMcpTool(ctx, 'full_preview', {}, large.adapter);
    expect(defPreview.isError).toBeFalsy();
    expect(large.mocks.render.mock.calls[0][1].maxSize).toBe(1568);
    expect(defPreview.structuredContent).toMatchObject({
      width: 1568,
      height: 1045,
      area: { x: 0, y: 0, width: 3000, height: 2000 },
    });
    expect(defPreview.content.find((c) => c.type === 'text')?.text).toContain('3000x2000');

    const explicit = await dispatchMcpTool(ctx, 'full_preview', { maxSize: 4096 }, large.adapter);
    expect(explicit.isError).toBeFalsy();
    expect(large.mocks.render.mock.calls[1][1].maxSize).toBe(4096);
    expect(explicit.structuredContent).toMatchObject({
      width: 3000,
      height: 2000,
      area: { x: 0, y: 0, width: 3000, height: 2000 },
    });

    const cropped = await dispatchMcpTool(
      ctx,
      'full_preview',
      { crop: { x: 100, y: 200, width: 2000, height: 1000 } },
      large.adapter
    );
    expect(cropped.isError).toBeFalsy();
    expect(large.mocks.render.mock.calls[2][1].maxSize).toBe(1568);
    expect(cropped.structuredContent).toMatchObject({
      width: 1568,
      height: 784,
      area: { x: 100, y: 200, width: 2000, height: 1000 },
    });
    expect(cropped.content.find((c) => c.type === 'text')?.text).toContain('(100, 200)');

    const small = makeFixture({ width: 400, height: 300 });
    await dispatchMcpTool(ctx, 'full_preview', {}, small.adapter);
    expect(small.mocks.render.mock.calls[0][1].maxSize).toBe(400);
  });
});
