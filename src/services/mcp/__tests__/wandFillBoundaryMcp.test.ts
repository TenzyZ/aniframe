import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { getToolSchema, validateAgainstSchema } from '../mcpCatalog';
import { dispatchMcpTool } from '../mcpDispatcher';
import {
  computeMcpRevision,
  parseRegion,
  resolveFillBoundarySource,
  type McpEditorAdapter,
  type McpEditorSnapshot,
} from '../mcpToolKit';
import { paintLayerScope } from '../agentRevisions';
import { clearSketchLocks, refuseSketchEdit, setSketchLock } from '../sketchLock';
import { refusePictureCopy } from '../pictureRule';

const bridgeMocks = vi.hoisted(() => ({
  nativeSelectMagicWand: vi.fn(),
  nativeDeselect: vi.fn(),
  nativeEncloseFillDoc: vi.fn(),
  nativePaintUnfilledDoc: vi.fn(),
}));

vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/nativeEngineBridge')>();
  return {
    ...actual,
    nativeSelectMagicWand: bridgeMocks.nativeSelectMagicWand,
    nativeDeselect: bridgeMocks.nativeDeselect,
    nativeEncloseFillDoc: bridgeMocks.nativeEncloseFillDoc,
    nativePaintUnfilledDoc: bridgeMocks.nativePaintUnfilledDoc,
  };
});

import { createAdapterKit } from '../../../hooks/mcp/adapterKit';
import { createLayerShapesAdapter } from '../../../hooks/mcp/layerShapesAdapter';
import { useDocumentStore } from '../../../stores';

function makeLayer(id: string, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
    alphaLocked: false,
    clipped: false,
    hasMask: false,
    maskEnabled: true,
    ...extra,
  };
}

function makeSnapshot(layers: LayerItem[], timeline: McpEditorSnapshot['timeline'] = null): McpEditorSnapshot {
  return {
    docId: 'doc-1',
    name: 'Test',
    width: 400,
    height: 400,
    colorMode: 'color',
    activeLayerId: layers[0]?.id ?? 'flats',
    layers,
    timeline,
  };
}

function makeEditor(layers: LayerItem[], timeline: McpEditorSnapshot['timeline'] = null) {
  const snapshot = makeSnapshot(layers, timeline);
  const encloseFill = vi.fn(async () => ({ modified: true }));
  const editRegion = vi.fn(async () => ({ modified: true }));
  const adapter = {
    getActiveDocId: () => snapshot.docId,
    getSnapshot: () => snapshot,
    getHistoryKey: async () => 'h0',
    getHistoryPosition: async () => 0,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => {
      let cur = snapshot.layers.find((l) => l.id === id);
      while (cur) {
        if (!cur.visible) return false;
        cur = cur.parentId ? snapshot.layers.find((l) => l.id === cur!.parentId) : undefined;
      }
      return true;
    },
    renderPreview: async () => null,
    getColors: () => ({ foreground: '#112233', background: '#FFFFFF', recent: [], palettes: [] }),
    getPalettes: () => [],
    getBrushes: () => [],
    afterAgentEdit: vi.fn(),
    editRegion,
    groups: {
      layerShapes: {
        encloseFill,
      },
    },
  } as unknown as McpEditorAdapter;

  const call = async (tool: string, args: Record<string, unknown>) =>
    dispatchMcpTool(
      { sessionId: 's1', requestId: 'q1', docId: 'doc-1', clientId: 'test-agent' },
      tool,
      { expectedRevision: computeMcpRevision(snapshot, 'h0'), ...args },
      adapter
    );

  return { snapshot, adapter, encloseFill, editRegion, call };
}

describe('M2 Item 4: MCP magic_wand, fill_enclosed, fill_area schema/helpers/revisions, sketch-lock & picture-rule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSketchLocks();
    useDocumentStore.setState({ activeDocumentId: 'doc-1', documents: [], animationTimeline: null } as any);
    bridgeMocks.nativeSelectMagicWand.mockResolvedValue({
      active: true,
      bounds: { x: 10, y: 10, width: 40, height: 40 },
      version: 1,
    });
    bridgeMocks.nativeDeselect.mockResolvedValue({
      active: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      version: 2,
    });
    bridgeMocks.nativeEncloseFillDoc.mockResolvedValue({
      modified: true,
      layerId: 'flats',
      dirtyRect: { x: 0, y: 0, width: 20, height: 20 },
    });
    bridgeMocks.nativePaintUnfilledDoc.mockResolvedValue({
      modified: true,
      layerId: 'flats',
      dirtyRect: { x: 0, y: 0, width: 20, height: 20 },
    });
  });

  it('supports closeGap, boundaryLayerId, and reference on magic_wand regions and rejects conflicting sources', () => {
    const schema = getToolSchema('region_edit')!;
    expect(
      validateAgainstSchema(
        {
          expectedRevision: 'rev',
          layerId: 'flats',
          action: 'fill',
          region: { shape: 'magic_wand', x: 10, y: 10, closeGap: 6, boundaryLayerId: 'ink-folder' },
        },
        schema
      )
    ).toBeNull();
    expect(
      validateAgainstSchema(
        {
          expectedRevision: 'rev',
          layerId: 'flats',
          action: 'fill',
          region: { shape: 'magic_wand', x: 10, y: 10, closeGap: 4, reference: true },
        },
        schema
      )
    ).toBeNull();

    expect(
      parseRegion({ shape: 'magic_wand', x: 12, y: 18, closeGap: 5, boundaryLayerId: 'ink-folder' })
    ).toEqual(
      expect.objectContaining({
        shape: 'magic_wand',
        x: 12,
        y: 18,
        closeGap: 5,
        boundaryLayerId: 'ink-folder',
        reference: false,
        allLayers: false,
      })
    );
    expect(parseRegion({ shape: 'magic_wand', x: 12, y: 18, reference: true })).toEqual(
      expect.objectContaining({
        shape: 'magic_wand',
        closeGap: 0,
        boundaryLayerId: null,
        reference: true,
        allLayers: false,
      })
    );

    // Conflicts must error and say nothing was changed.
    expect(() =>
      parseRegion({ shape: 'magic_wand', x: 10, y: 10, allLayers: true, boundaryLayerId: 'ink' })
    ).toThrow(/Nothing was changed/i);
    expect(() =>
      parseRegion({ shape: 'magic_wand', x: 10, y: 10, allLayers: true, reference: true })
    ).toThrow(/Nothing was changed/i);
    expect(() =>
      parseRegion({ shape: 'magic_wand', x: 10, y: 10, boundaryLayerId: 'ink', reference: true })
    ).toThrow(/Nothing was changed/i);
  });

  it('forwards magic_wand closeGap, folder boundaryLayerId, and reference through adapterKit.withRegion and wraps no-reference errors', async () => {
    const layers = [
      makeLayer('ink-folder', { type: 'folder', isReference: true }),
      makeLayer('ink', { parentId: 'ink-folder' }),
      makeLayer('flats'),
      makeLayer('adj', { type: 'adjustment' }),
    ];
    const propsRef = {
      current: {
        layersRef: { current: layers },
        layersSessionId: 'doc-1',
        activeLayerId: 'flats',
        selection: null,
      },
    } as any;
    const kit = createAdapterKit(propsRef);

    // Folder boundary + closeGap
    await kit.withRegion(
      'doc-1',
      'flats',
      parseRegion({ shape: 'magic_wand', x: 25, y: 30, closeGap: 7, boundaryLayerId: 'ink-folder' }),
      async () => 'ok'
    );
    expect(bridgeMocks.nativeSelectMagicWand).toHaveBeenCalledWith(
      expect.objectContaining({
        x: 25,
        y: 30,
        closeGap: 7,
        boundaryLayerId: 'ink-folder',
        referMode: 'active',
      })
    );

    // Reference mode
    bridgeMocks.nativeSelectMagicWand.mockClear();
    await kit.withRegion(
      'doc-1',
      'flats',
      parseRegion({ shape: 'magic_wand', x: 25, y: 30, reference: true }),
      async () => 'ok'
    );
    expect(bridgeMocks.nativeSelectMagicWand).toHaveBeenCalledWith(
      expect.objectContaining({
        referMode: 'reference',
        boundaryLayerId: null,
      })
    );

    // Invalid boundary layer type rejected
    await expect(
      kit.withRegion(
        'doc-1',
        'flats',
        parseRegion({ shape: 'magic_wand', x: 25, y: 30, boundaryLayerId: 'adj' }),
        async () => 'ok'
      )
    ).rejects.toThrow(/Nothing was changed/i);

    // No Reference layer error from native engine wrapped into actionable agent error
    bridgeMocks.nativeSelectMagicWand.mockRejectedValueOnce(
      new Error('No Reference layer is visible. Mark your line layer as Reference, or choose All layers.')
    );
    await expect(
      kit.withRegion(
        'doc-1',
        'flats',
        parseRegion({ shape: 'magic_wand', x: 25, y: 30, reference: true }),
        async () => 'ok'
      )
    ).rejects.toThrow(/Nothing was changed.*layer_update/i);
  });

  it('supports folder boundaryLayerId, brushRadius + boundaryLayerId, and reference: true on fill_enclosed and errors when no Reference layer is visible', async () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 80, y: 0 },
      { x: 80, y: 80 },
    ];
    const e = makeEditor([
      makeLayer('ink-folder', { type: 'folder', isReference: true }),
      makeLayer('ink', { parentId: 'ink-folder' }),
      makeLayer('flats'),
      makeLayer('adj', { type: 'adjustment' }),
    ]);

    // 1. Folder boundaryLayerId with polygon outline
    const res1 = await e.call('fill_enclosed', {
      layerId: 'flats',
      points: pts,
      boundaryLayerId: 'ink-folder',
    });
    expect(res1.isError).toBeUndefined();
    expect(e.encloseFill).toHaveBeenLastCalledWith(
      'doc-1',
      expect.objectContaining({
        layerId: 'flats',
        brushRadius: null,
        boundaryLayerId: 'ink-folder',
        reference: false,
        referAllLayers: false,
      })
    );

    // 2. Folder boundaryLayerId with brushRadius (Paint Unfilled)
    const res2 = await e.call('fill_enclosed', {
      layerId: 'flats',
      points: [pts[0]],
      brushRadius: 10,
      boundaryLayerId: 'ink-folder',
    });
    expect(res2.isError).toBeUndefined();
    expect(e.encloseFill).toHaveBeenLastCalledWith(
      'doc-1',
      expect.objectContaining({
        layerId: 'flats',
        brushRadius: 10,
        boundaryLayerId: 'ink-folder',
        reference: false,
        referAllLayers: false,
      })
    );

    // 3. reference: true succeeds when a Reference folder contains a visible layer
    const res3 = await e.call('fill_enclosed', {
      layerId: 'flats',
      points: pts,
      reference: true,
    });
    expect(res3.isError).toBeUndefined();
    expect(e.encloseFill).toHaveBeenLastCalledWith(
      'doc-1',
      expect.objectContaining({
        boundaryLayerId: null,
        reference: true,
        referAllLayers: false,
      })
    );

    // 4. Conflicting sources error
    const conflict = await e.call('fill_enclosed', {
      layerId: 'flats',
      points: pts,
      boundaryLayerId: 'ink-folder',
      reference: true,
    });
    expect(conflict.isError).toBe(true);
    expect(String(conflict.structuredContent?.error)).toMatch(/Nothing was changed/i);

    const conflict2 = await e.call('fill_enclosed', {
      layerId: 'flats',
      points: pts,
      reference: true,
      referAllLayers: true,
    });
    expect(conflict2.isError).toBe(true);
    expect(String(conflict2.structuredContent?.error)).toMatch(/Nothing was changed/i);

    // 5. No visible Reference layer -> refuses and says nothing was changed
    const noRef = makeEditor([makeLayer('ink'), makeLayer('flats')]);
    const noRefRes = await noRef.call('fill_enclosed', {
      layerId: 'flats',
      points: pts,
      reference: true,
    });
    expect(noRefRes.isError).toBe(true);
    expect(String(noRefRes.structuredContent?.error)).toMatch(/Nothing was changed/i);
    expect(noRef.encloseFill).not.toHaveBeenCalled();

    // 6. LayerShapesAdapter forwards boundaryLayerId & refer-reference for BOTH outline and brushRadius
    const propsRef = {
      current: {
        layersRef: { current: e.snapshot.layers },
        layersSessionId: 'doc-1',
        activeLayerId: 'flats',
        selection: null,
      },
    } as any;
    const kit = createAdapterKit(propsRef);
    const shapesAdapter = createLayerShapesAdapter(kit);

    await shapesAdapter.encloseFill('doc-1', {
      layerId: 'flats',
      points: [[0, 0], [50, 0], [50, 50]],
      brushRadius: null,
      gapsOnly: false,
      color: '#FF0000',
      opacity: 1,
      tolerance: 32,
      closeGap: 4,
      expand: 1,
      referAllLayers: false,
      boundaryLayerId: 'ink-folder',
      reference: false,
      hiddenLayerIds: ['cel-2'],
    } as any);
    expect(bridgeMocks.nativeEncloseFillDoc).toHaveBeenCalledWith(
      expect.objectContaining({
        boundaryLayerId: 'ink-folder',
        referMode: 'refer-active',
        hiddenLayerIds: ['cel-2'],
      }),
      'doc-1'
    );

    await shapesAdapter.encloseFill('doc-1', {
      layerId: 'flats',
      points: [[10, 10]],
      brushRadius: 12,
      gapsOnly: false,
      color: '#FF0000',
      opacity: 1,
      tolerance: 32,
      closeGap: 4,
      expand: 1,
      referAllLayers: false,
      boundaryLayerId: null,
      reference: true,
      hiddenLayerIds: ['cel-2'],
    } as any);
    expect(bridgeMocks.nativePaintUnfilledDoc).toHaveBeenCalledWith(
      expect.objectContaining({
        brushRadius: 12,
        referMode: 'refer-reference',
        hiddenLayerIds: ['cel-2'],
      }),
      'doc-1'
    );
  });

  it('updates fill_area schema and agentRevisions paintLayerScope for folder boundaries, reference: true, and magic_wand sources', () => {
    const fillSchema = getToolSchema('fill_area')!;
    expect(
      validateAgainstSchema(
        { expectedRevision: 'rev', layerId: 'flats', x: 10, y: 10, reference: true },
        fillSchema
      )
    ).toBeNull();

    const refSnap = makeSnapshot([
      makeLayer('ink-folder', { type: 'folder', isReference: true }),
      makeLayer('ink', { parentId: 'ink-folder' }),
      makeLayer('flats'),
      makeLayer('adj', { type: 'adjustment' }),
    ]);
    expect(resolveFillBoundarySource(refSnap, { boundaryLayerId: 'ink-folder' })).toEqual({
      boundaryLayerId: 'ink-folder',
      reference: false,
      referAllLayers: false,
    });
    expect(resolveFillBoundarySource(refSnap, { reference: true })).toEqual({
      boundaryLayerId: null,
      reference: true,
      referAllLayers: false,
    });
    expect(() => resolveFillBoundarySource(refSnap, { reference: true }, ['ink'])).toThrow(/Nothing was changed/i);
    expect(() => resolveFillBoundarySource(refSnap, { boundaryLayerId: 'adj' })).toThrow(/Nothing was changed/i);
    expect(() =>
      resolveFillBoundarySource(refSnap, { boundaryLayerId: 'ink-folder', reference: true })
    ).toThrow(/Nothing was changed/i);

    expect(paintLayerScope('fill_area', { layerId: 'flats', reference: true })).toEqual({
      targetLayers: ['flats'],
      boundaryLayers: [],
      readsAllLayers: true,
    });
    expect(paintLayerScope('fill_enclosed', { layerId: 'flats', boundaryLayerId: 'ink-folder' })).toEqual({
      targetLayers: ['flats'],
      boundaryLayers: ['ink-folder'],
      readsAllLayers: false,
    });
    expect(paintLayerScope('fill_enclosed', { layerId: 'flats', reference: true })).toEqual({
      targetLayers: ['flats'],
      boundaryLayers: [],
      readsAllLayers: true,
    });
    expect(
      paintLayerScope('region_edit', {
        layerId: 'flats',
        action: 'fill',
        region: { shape: 'magic_wand', x: 5, y: 5, boundaryLayerId: 'ink-folder' },
      })
    ).toEqual({
      targetLayers: ['flats'],
      boundaryLayers: ['ink-folder'],
      readsAllLayers: false,
    });
    expect(
      paintLayerScope('gradient_fill', {
        layerId: 'flats',
        region: { shape: 'magic_wand', x: 5, y: 5, reference: true },
      })
    ).toEqual({
      targetLayers: ['flats'],
      boundaryLayers: [],
      readsAllLayers: true,
    });
  });

  it('keeps sketch lock and picture rule untouched: a locked sketch may be a boundary', async () => {
    const layers = [
      makeLayer('sketch-folder', { type: 'folder', isReference: true }),
      makeLayer('sketch', { parentId: 'sketch-folder' }),
      makeLayer('flats'),
      makeLayer('photo', { isPicture: true }),
    ];
    const e = makeEditor(layers);
    setSketchLock('doc-1', 'sketch', true);

    // Locked sketch (and its folder) MAY be used as a boundary on fill_enclosed and magic_wand
    expect(
      refuseSketchEdit('fill_enclosed', { layerId: 'flats', boundaryLayerId: 'sketch', points: [] }, e.snapshot)
    ).toBeNull();
    expect(
      refuseSketchEdit('fill_enclosed', { layerId: 'flats', boundaryLayerId: 'sketch-folder', points: [] }, e.snapshot)
    ).toBeNull();
    expect(
      refuseSketchEdit(
        'region_edit',
        { layerId: 'flats', action: 'fill', region: { shape: 'magic_wand', x: 5, y: 5, boundaryLayerId: 'sketch' } },
        e.snapshot
      )
    ).toBeNull();

    // Actually executing fill_enclosed targeting flats with locked sketch as boundary succeeds!
    const okRes = await e.call('fill_enclosed', {
      layerId: 'flats',
      boundaryLayerId: 'sketch',
      points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }],
    });
    expect(okRes.isError).toBeUndefined();

    // Painting directly ON the locked sketch is STILL refused!
    const blocked = await e.call('fill_enclosed', {
      layerId: 'sketch',
      points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }],
    });
    expect(blocked.isError).toBe(true);
    expect(String(blocked.structuredContent?.error)).toMatch(/sketch you are colouring/i);

    // Picture rule stays intact for region_edit move_to_new_layer with magic_wand options
    expect(
      refusePictureCopy(
        'region_edit',
        {
          layerId: 'photo',
          action: 'move_to_new_layer',
          region: { shape: 'magic_wand', x: 5, y: 5, closeGap: 4, reference: true },
        },
        e.snapshot,
        {}
      )
    ).toMatch(/Copying a picture/);
  });
});
