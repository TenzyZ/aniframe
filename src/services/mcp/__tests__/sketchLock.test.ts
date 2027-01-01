import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { clearSketchLocks, isSketchLocked, refuseSketchEdit, setSketchLock } from '../sketchLock';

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

function makeSnapshot(overrides: Partial<McpEditorSnapshot> = {}): McpEditorSnapshot {
  const layers: LayerItem[] = [
    makeLayer({ id: 'above', name: 'Above' }),
    makeLayer({ id: 'folder', name: 'Character', type: 'folder' }),
    makeLayer({ id: 'sketch', name: 'Line Art', parentId: 'folder' }),
    makeLayer({ id: 'flats', name: 'Flats', parentId: 'folder' }),
    makeLayer({ id: 'bg', name: 'Background' }),
  ];
  return {
    docId: 'doc-1',
    name: 'Test',
    width: 200,
    height: 200,
    colorMode: 'color',
    activeLayerId: 'flats',
    layers,
    timeline: null,
    ...overrides,
  };
}

function makeTimelineSnapshot(): McpEditorSnapshot {
  const cels = { 0: 'cel-0', 1: 'cel-0', 2: 'cel-0', 3: 'cel-0', 4: 'cel-4', 5: 'cel-4', 6: 'cel-4', 7: 'cel-4' };
  const timeline: AnimationTimeline = {
    fps: 12,
    totalFrames: 12,
    currentFrame: 0,
    cels,
    onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#ff0000', nextTint: '#0000ff', opacity: 0.3 },
    tracks: [
      { id: 'main', name: 'Main', cels },
      { id: 'fx', name: 'FX', cels: { 0: 'fx-0' } },
    ],
  };
  return makeSnapshot({
    docId: 'doc-anim',
    layers: [
      makeLayer({ id: 'cel-0', name: 'Pose 1' }),
      makeLayer({ id: 'cel-4', name: 'Pose 2' }),
      makeLayer({ id: 'fx-0', name: 'Spark' }),
      makeLayer({ id: 'bg', name: 'Background' }),
    ],
    timeline,
  });
}

const EXPECTED_MSG =
  '"Line Art" is the sketch you are colouring, so nothing was changed. Paint on a layer below it. To change the lines on purpose, call sketch_lock with locked false first.';

beforeEach(() => {
  clearSketchLocks();
});

describe('sketchLock state & refuseSketchEdit', () => {
  it('tracks locked layers per document and can release them', () => {
    setSketchLock('doc-1', 'sketch', true);
    expect(isSketchLocked('doc-1', 'sketch')).toBe(true);
    expect(isSketchLocked('doc-2', 'sketch')).toBe(false);

    setSketchLock('doc-1', 'sketch', false);
    expect(isSketchLocked('doc-1', 'sketch')).toBe(false);
  });

  it('refuses every tool that changes content or look of a locked sketch with the exact message', () => {
    const snap = makeSnapshot();
    setSketchLock('doc-1', 'sketch', true);

    const directTools = [
      'draw_strokes',
      'draw_path',
      'draw_shape',
      'fill_area',
      'fill_polygon',
      'fill_enclosed',
      'regions_fill',
      'gradient_fill',
      'retouch_stroke',
      'region_edit',
      'layer_adjust',
      'layer_transform',
      'layer_warp',
      'liquify_stroke',
      'layer_clear',
      'layer_delete',
      'layer_rasterize',
      'raster_write',
      'ink_extract',
      'vector_draw',
      'vector_edit',
      'svg_import',
      'layer_style',
      'layer_mask',
      'layer_tone',
      'layer_color',
      'text_update',
    ];

    for (const tool of directTools) {
      expect(refuseSketchEdit(tool, { layerId: 'sketch' }, snap), tool).toBe(EXPECTED_MSG);
      expect(refuseSketchEdit(tool, { layerId: 'flats' }, snap), `${tool} on flats`).toBeNull();
    }

    // Look-changing layer_update fields are refused, while visible/name are allowed.
    expect(refuseSketchEdit('layer_update', { layerId: 'sketch', opacity: 0.5 }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_update', { layerId: 'sketch', blendMode: 'multiply' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_update', { layerId: 'sketch', clipped: true }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_update', { layerId: 'sketch', visible: false }, snap)).toBeNull();
    expect(refuseSketchEdit('layer_update', { layerId: 'sketch', name: 'Renamed' }, snap)).toBeNull();

    // Target-layer tools refuse writing INTO the locked sketch, but allow copying/tracing FROM it.
    expect(refuseSketchEdit('layer_copy_region', { layerId: 'flats', targetLayerId: 'sketch' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_copy_region', { layerId: 'sketch', targetLayerId: 'flats' }, snap)).toBeNull();
    expect(refuseSketchEdit('line_trace', { layerId: 'flats', targetLayerId: 'sketch' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('line_trace', { layerId: 'sketch', targetLayerId: 'flats' }, snap)).toBeNull();
    // Inking over the sketch is what it is for; drawing the pen lines into it is not.
    expect(refuseSketchEdit('ink_over', { layerId: 'flats', targetLayerId: 'sketch' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('ink_over', { layerId: 'sketch' }, snap)).toBeNull();

    // Merging of or into the locked sketch is refused.
    expect(refuseSketchEdit('layer_merge_down', { layerId: 'sketch' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_merge_down', { layerId: 'above' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_merge', { folderId: 'folder' }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_merge', { visible: true }, snap)).toBeNull();
  });

  it('looks inside folders when a tool targets an ancestor folder of a locked sketch', () => {
    const snap = makeSnapshot();
    setSketchLock('doc-1', 'sketch', true);

    for (const tool of ['layer_delete', 'layer_transform', 'layer_warp', 'liquify_stroke', 'layer_mask', 'layer_tone']) {
      expect(refuseSketchEdit(tool, { layerId: 'folder' }, snap), tool).toBe(EXPECTED_MSG);
    }
    expect(refuseSketchEdit('layer_update', { layerId: 'folder', opacity: 0.4 }, snap)).toBe(EXPECTED_MSG);
    expect(refuseSketchEdit('layer_update', { layerId: 'folder', visible: false }, snap)).toBeNull();
  });

  it('refuses cel_delete and cel overwrites for the frame of a locked cel sketch', () => {
    const snap = makeTimelineSnapshot();
    setSketchLock('doc-anim', 'cel-4', true);

    const expectedCelMsg =
      '"Pose 2" is the sketch you are colouring, so nothing was changed. Paint on a layer below it. To change the lines on purpose, call sketch_lock with locked false first.';

    // Frame 4..11 is held by cel-4.
    expect(refuseSketchEdit('cel_delete', { frame: 4, keepDrawing: false }, snap)).toBe(expectedCelMsg);
    expect(refuseSketchEdit('cel_delete', { frame: 6, keepDrawing: false }, snap)).toBe(expectedCelMsg);
    expect(refuseSketchEdit('cel_delete', { frame: 4 }, snap)).toBeNull();
    expect(refuseSketchEdit('cel_import', { frame: 4 }, snap)).toBe(expectedCelMsg);
    expect(refuseSketchEdit('reference_place', { as: 'cel', frame: 4 }, snap)).toBe(expectedCelMsg);
    expect(refuseSketchEdit('track_delete', { trackId: 'main' }, snap)).toBe(expectedCelMsg);
    expect(refuseSketchEdit('track_delete', { trackId: 'fx' }, snap)).toBeNull();
  });

  it('allows reading, visibility, stack moves, boundaryLayerId, and copying from a locked sketch', () => {
    const snap = makeSnapshot();
    setSketchLock('doc-1', 'sketch', true);

    expect(refuseSketchEdit('canvas_state', {}, snap)).toBeNull();
    expect(refuseSketchEdit('raster_read', { layerId: 'sketch' }, snap)).toBeNull();
    expect(refuseSketchEdit('layer_move', { layerId: 'sketch', index: 0 }, snap)).toBeNull();
    expect(refuseSketchEdit('fill_area', { layerId: 'flats', boundaryLayerId: 'sketch', x: 10, y: 10 }, snap)).toBeNull();
    expect(refuseSketchEdit('layer_duplicate', { layerId: 'sketch' }, snap)).toBeNull();
    expect(refuseSketchEdit('sketch_lock', { layerId: 'sketch', locked: false }, snap)).toBeNull();
  });
});

describe('sketch lock through dispatchMcpTool (single call and atomic paint batch)', () => {
  function makeMockAdapter(snapshot: McpEditorSnapshot) {
    const applyStrokes = vi.fn().mockResolvedValue(undefined);
    const beginPaintBatch = vi.fn().mockResolvedValue(undefined);
    const commitPaintBatch = vi.fn().mockResolvedValue(undefined);
    const rollbackPaintBatch = vi.fn().mockResolvedValue(undefined);
    const adapter = {
      getActiveDocId: () => snapshot.docId,
      getSnapshot: () => snapshot,
      getHistoryKey: async () => 'h0',
      getBusyReason: async () => null,
      isLayerEffectivelyVisible: () => true,
      getColors: () => ({ foreground: '#112233', background: '#FFFFFF' }),
      getPalettes: () => [],
      getBrushes: () => [],
      applyStrokes,
      beginPaintBatch,
      commitPaintBatch,
      rollbackPaintBatch,
      groups: {},
    } as unknown as McpEditorAdapter;
    return { adapter, applyStrokes, beginPaintBatch, commitPaintBatch };
  }

  it('refuses draw_strokes on a locked sketch in a single call without modifying pixels', async () => {
    const snap = makeSnapshot();
    const { adapter, applyStrokes } = makeMockAdapter(snap);
    const rev = computeMcpRevision(snap, 'h0');
    setSketchLock('doc-1', 'sketch', true);

    const res = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r1' },
      'draw_strokes',
      {
        expectedRevision: rev,
        layerId: 'sketch',
        strokes: [{ size: 4, points: [[10, 10], [20, 20]] }],
      },
      adapter
    );

    expect(res.isError).toBe(true);
    expect(res.content[0].type === 'text' && res.content[0].text).toContain(EXPECTED_MSG);
    expect(applyStrokes).not.toHaveBeenCalled();
  });

  it('refuses an atomic paint batch_edit when any step touches a locked sketch', async () => {
    const snap = makeSnapshot();
    const { adapter, applyStrokes, beginPaintBatch, commitPaintBatch } = makeMockAdapter(snap);
    const rev = computeMcpRevision(snap, 'h0');
    setSketchLock('doc-1', 'sketch', true);

    const res = await dispatchMcpTool(
      { docId: 'doc-1', sessionId: 's1', requestId: 'r2' },
      'batch_edit',
      {
        expectedRevision: rev,
        steps: [
          {
            tool: 'draw_strokes',
            arguments: { layerId: 'flats', strokes: [{ size: 4, points: [[10, 10], [20, 20]] }] },
          },
          {
            tool: 'draw_strokes',
            arguments: { layerId: 'sketch', strokes: [{ size: 4, points: [[30, 30], [40, 40]] }] },
          },
        ],
      },
      adapter
    );

    expect(res.isError).toBe(true);
    expect(res.content[0].type === 'text' && res.content[0].text).toContain(EXPECTED_MSG);
    expect(beginPaintBatch).not.toHaveBeenCalled();
    expect(applyStrokes).not.toHaveBeenCalled();
    expect(commitPaintBatch).not.toHaveBeenCalled();
  });
});
