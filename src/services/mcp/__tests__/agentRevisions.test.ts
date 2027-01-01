import { describe, expect, it, vi } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { paintLayerScope } from '../agentRevisions';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';

const stroke = { color: '#112233', size: 4, points: [{ x: 1, y: 2 }, { x: 10, y: 20 }] };

const layer = (id: string, type: LayerItem['type'] = 'raster'): LayerItem =>
  ({ id, name: id, type, visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null }) as LayerItem;

const timeline: AnimationTimeline = {
  fps: 12,
  totalFrames: 12,
  currentFrame: 0,
  cels: { 0: 'ink' },
  isPlaying: false,
  loop: true,
  onionSkin: { enabled: false, prevFrames: 1, nextFrames: 1, prevTint: '#000', nextTint: '#fff', opacity: 0.3 },
};

function makeEditor(docId: string, withTimeline = false) {
  const entries = ['open'];
  let index = 0;
  let edits = 0;
  let artistInputs = 0;
  let shade = 255;

  const commit = (id: string) => {
    entries.splice(index + 1, Infinity, id);
    index = entries.length - 1;
    shade = Math.max(10, shade - 10);
  };

  const snapshot: McpEditorSnapshot = {
    docId,
    name: 'Doc',
    width: 100,
    height: 100,
    colorMode: 'color',
    layers: [layer('ink'), layer('color'), layer('lines'), layer('vec', 'vector')],
    activeLayerId: 'ink',
    timeline: withTimeline ? { ...timeline } : null,
  };

  const drawStrokes = vi.fn(async () => {
    commit(`agent-${++edits}`);
    return { modified: true };
  });
  const fillArea = vi.fn(async () => {
    commit(`agent-${++edits}`);
    return { modified: true };
  });
  const editRegion = vi.fn(async () => {
    commit(`agent-${++edits}`);
    return { modified: true };
  });
  const paintTransaction = vi.fn(async (tx: { operations: Array<{ params: { layerId?: string } }> }) => {
    commit(`agent-${++edits}`);
    const changedLayerIds = [...new Set(tx.operations.map((o) => o.params.layerId).filter((id): id is string => Boolean(id)))];
    return { modified: true, entryId: entries[index], changedLayerIds };
  });
  const vectorCommit = vi.fn(async () => {
    commit(`agent-${++edits}`);
    return { addedIds: ['s1'] };
  });
  const vectorAddLayer = vi.fn(async () => {
    commit(`agent-${++edits}`);
    return { layerId: 'vec-new', addedIds: ['s1'] };
  });
  const renderPreview = vi.fn(async (_doc: string, maxSize: number) => {
    const rgba = new Uint8Array(maxSize * maxSize * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = shade;
      rgba[i + 1] = shade;
      rgba[i + 2] = shade;
      rgba[i + 3] = 255;
    }
    return { width: maxSize, height: maxSize, rgba, frame: null };
  });

  const adapter = {
    getActiveDocId: () => docId,
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${index}:${entries[index]}:${entries.length}`,
    getHistoryPosition: async (_doc: string, id: string) => (entries.includes(id) ? entries.indexOf(id) : null),
    getArtistInputCount: () => artistInputs,
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#000000', background: '#ffffff', recent: [], palettes: [] }),
    renderPreview,
    resolveBrush: vi.fn(async () => null),
    drawStrokes,
    drawPath: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    drawShape: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    fillArea,
    fillPolygon: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    gradientFill: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    editRegion,
    adjustLayer: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    paintTransaction,
    createLayer: vi.fn(async () => { commit(`agent-${++edits}`); return { layerId: 'new-1' }; }),
    deleteLayer: vi.fn(async () => { commit(`agent-${++edits}`); }),
    moveLayer: vi.fn(async () => { commit(`agent-${++edits}`); }),
    updateLayer: vi.fn(async () => { commit(`agent-${++edits}`); }),
    clearLayer: vi.fn(async () => { commit(`agent-${++edits}`); return { modified: true }; }),
    createCel: vi.fn(async () => { commit(`agent-${++edits}`); return { layerId: 'cel-2' }; }),
    setTimeline: vi.fn(async () => { commit(`agent-${++edits}`); }),
    undoTo: vi.fn(async (_doc: string, to: number) => void (index = to)),
    afterAgentEdit: vi.fn(),
    isDocumentDirty: () => true,
    markDocumentClean: vi.fn(),
    groups: {
      vector: { commit: vectorCommit, addLayer: vectorAddLayer },
      storyboard: { renderLayers: vi.fn(async () => ({ width: 4, height: 4, rgba: new Uint8Array(64).fill(255) })) },
    },
  } as unknown as McpEditorAdapter;

  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey(docId));
  const call = (tool: string, args: Record<string, unknown>, clientId?: string) =>
    dispatchMcpTool({ sessionId: 's', requestId: `r-${Math.random()}`, docId, clientId }, tool, args, adapter);

  return {
    adapter,
    snapshot,
    drawStrokes,
    fillArea,
    editRegion,
    paintTransaction,
    vectorCommit,
    vectorAddLayer,
    renderPreview,
    revision,
    call,
    position: () => index,
    currentEntry: () => entries[index],
    artistDraws: () => {
      artistInputs++;
      commit(`artist-${artistInputs}`);
    },
    artistTouchOnly: () => {
      artistInputs++;
    },
    artistUndo: (bumpInputs = false) => {
      if (bumpInputs) artistInputs++;
      if (index > 0) index--;
    },
  };
}

describe('agent revision chain', () => {
  it('accepts chained paint calls from the same client with pictures, atomic batch current history, and agent_undo', async () => {
    const e = makeEditor('chain-ok');
    const r0 = await e.revision();

    const first = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a');
    expect(first.isError).toBeUndefined();
    const r1 = first.structuredContent!.revision as string;
    expect(r1).not.toBe(r0);

    // Second call sent with the same r0 succeeds and gets a real liveView picture, not a conflict or fallback.
    const second = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'color', strokes: [stroke] }, 'agent-a');
    expect(second.isError).toBeUndefined();
    expect(second.content.some((p) => p.type === 'image')).toBe(true);
    expect(second.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ')).not.toContain('could not be made');
    const r2 = second.structuredContent!.revision as string;
    expect(r2).not.toBe(r1);

    // Atomic batch arriving with r0 sees the CURRENT history key (2:agent-2:3), not the stale one (0:open:1).
    const batch = await e.call(
      'batch_edit',
      {
        expectedRevision: r0,
        steps: [
          { tool: 'draw_strokes', arguments: { layerId: 'ink', strokes: [stroke] } },
          { tool: 'fill_polygon', arguments: { layerId: 'color', points: [[0, 0], [10, 0], [10, 10]] } },
        ],
      },
      'agent-a'
    );
    expect(batch.isError).toBeUndefined();
    expect(e.paintTransaction).toHaveBeenCalledTimes(1);
    expect(e.paintTransaction.mock.calls[0][0]).toMatchObject({ historyKey: '2:agent-2:3' });
    expect(e.position()).toBe(3);

    // agent_undo still takes back the atomic batch first, then the earlier chained edit.
    const r3 = batch.structuredContent!.revision as string;
    const undo1 = await e.call('agent_undo', { expectedRevision: r3 }, 'agent-a');
    expect(undo1.isError).toBeUndefined();
    expect(e.position()).toBe(2);
    const rAfterUndo1 = undo1.structuredContent!.revision as string;
    expect((await e.call('agent_undo', { expectedRevision: rAfterUndo1 }, 'agent-a')).isError).toBeUndefined();
    expect(e.position()).toBe(1);
  });

  it('breaks the chain when the artist edits or touches the document', async () => {
    const e = makeEditor('chain-artist');
    const r0 = await e.revision();
    const first = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a');
    const r1 = first.structuredContent!.revision as string;

    e.artistDraws();
    const afterArtist = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'color', strokes: [stroke] }, 'agent-a');
    expect(afterArtist.isError).toBe(true);
    expect(afterArtist.structuredContent?.currentRevision).toBe(await e.revision());
    expect(e.drawStrokes).toHaveBeenCalledTimes(1);

    // Even after the agent catches up on top of the artist's edit, r0 and r1 cannot bridge across it.
    const rArtist = await e.revision();
    const next = await e.call('draw_strokes', { expectedRevision: rArtist, layerId: 'ink', strokes: [stroke] }, 'agent-a');
    expect(next.isError).toBeUndefined();
    const staleOld = await e.call('draw_strokes', { expectedRevision: r1, layerId: 'color', strokes: [stroke] }, 'agent-a');
    expect(staleOld.isError).toBe(true);

    // Even if the artist draws and undoes back to the same revision, artist input count breaks the chain.
    const r2 = next.structuredContent!.revision as string;
    e.artistTouchOnly();
    const touched = await e.call('draw_strokes', { expectedRevision: rArtist, layerId: 'color', strokes: [stroke] }, 'agent-a');
    expect(touched.isError).toBe(true);
    expect(touched.structuredContent?.currentRevision).toBe(r2);
  });

  it('breaks the chain on artist undo and on agent_undo', async () => {
    const e1 = makeEditor('chain-artist-undo');
    const r0 = await e1.revision();
    await e1.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a');
    const second = await e1.call('draw_strokes', { expectedRevision: r0, layerId: 'color', strokes: [stroke] }, 'agent-a');
    const r2 = second.structuredContent!.revision as string;

    // Artist undoes 1 step back to r1 (even without bumping input counter).
    e1.artistUndo(false);
    expect((await e1.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBe(true);
    expect((await e1.call('draw_strokes', { expectedRevision: r2, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBe(true);

    // agent_undo also breaks the chain.
    const e2 = makeEditor('chain-agent-undo');
    const a0 = await e2.revision();
    await e2.call('draw_strokes', { expectedRevision: a0, layerId: 'ink', strokes: [stroke] }, 'agent-a');
    const a2Res = await e2.call('draw_strokes', { expectedRevision: a0, layerId: 'color', strokes: [stroke] }, 'agent-a');
    const a2 = a2Res.structuredContent!.revision as string;
    expect((await e2.call('agent_undo', { expectedRevision: a2 }, 'agent-a')).isError).toBeUndefined();

    expect((await e2.call('draw_strokes', { expectedRevision: a0, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBe(true);
    expect((await e2.call('draw_strokes', { expectedRevision: a2, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBe(true);
  });

  it('refuses another client editing the same target or boundary layer, and accepts another layer', async () => {
    const e = makeEditor('chain-clients');
    const r0 = await e.revision();
    expect((await e.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBeUndefined();

    // Same target layer -> refused.
    const sameLayer = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-b');
    expect(sameLayer.isError).toBe(true);

    // Boundary layer edited by agent-a -> refused.
    const sameBoundary = await e.call(
      'fill_area',
      { expectedRevision: r0, layerId: 'color', boundaryLayerId: 'ink', x: 5, y: 5 },
      'agent-b'
    );
    expect(sameBoundary.isError).toBe(true);

    // Default referAllLayers without boundaryLayerId reads all visible layers -> refused.
    const allLayers = await e.call('fill_area', { expectedRevision: r0, layerId: 'color', x: 5, y: 5 }, 'agent-b');
    expect(allLayers.isError).toBe(true);

    // Different target and different boundary layer -> accepted!
    const otherBoundary = await e.call(
      'fill_area',
      { expectedRevision: r0, layerId: 'color', boundaryLayerId: 'lines', x: 5, y: 5 },
      'agent-b'
    );
    expect(otherBoundary.isError).toBeUndefined();

    // Different target layer with draw_strokes -> accepted!
    const otherLayer = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'lines', strokes: [stroke] }, 'agent-c');
    expect(otherLayer.isError).toBeUndefined();
  });

  it('keeps structural, timing, order, file, move_to_new_layer, and newLayer vector tools strict', async () => {
    const e = makeEditor('chain-strict', true);
    const r0 = await e.revision();
    expect((await e.call('draw_strokes', { expectedRevision: r0, layerId: 'ink', strokes: [stroke] }, 'agent-a')).isError).toBeUndefined();

    const strictCalls: Array<[string, Record<string, unknown>]> = [
      ['layer_create', { expectedRevision: r0, name: 'New', aboveLayerId: null }],
      ['layer_delete', { expectedRevision: r0, layerId: 'color' }],
      ['layer_move', { expectedRevision: r0, layerId: 'color', targetLayerId: 'ink', position: 'above' }],
      ['layer_update', { expectedRevision: r0, layerId: 'color', name: 'Renamed' }],
      ['layer_clear', { expectedRevision: r0, layerId: 'color' }],
      ['cel_create', { expectedRevision: r0, frame: 3 }],
      ['timeline_set_fps', { expectedRevision: r0, fps: 24 }],
      ['agent_undo', { expectedRevision: r0 }],
      ['region_edit', { expectedRevision: r0, layerId: 'color', action: 'move_to_new_layer', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 } }],
      ['vector_draw', { expectedRevision: r0, newLayer: { name: 'V' }, strokes: [{ points: [[1, 1], [5, 5]] }] }],
      ['batch_edit', { expectedRevision: r0, steps: [{ tool: 'layer_create', arguments: { name: 'X', aboveLayerId: null } }] }],
    ];

    for (const [tool, args] of strictCalls) {
      const res = await e.call(tool, args, 'agent-a');
      expect(res.isError, `${tool} must stay strict`).toBe(true);
    }

    // Whereas region_edit fill and vector_draw on a named layer ARE accepted.
    const fillRegion = await e.call(
      'region_edit',
      { expectedRevision: r0, layerId: 'color', action: 'fill', color: '#FF0000', region: { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 } },
      'agent-a'
    );
    expect(fillRegion.isError).toBeUndefined();

    const vecNamed = await e.call(
      'vector_draw',
      { expectedRevision: r0, layerId: 'vec', strokes: [{ points: [[1, 1], [5, 5]] }] },
      'agent-a'
    );
    expect(vecNamed.isError).toBeUndefined();
  });

  it('bounds the chain to 64 links per document', async () => {
    const e = makeEditor('chain-bound');
    const r0 = await e.revision();
    let rev = r0;
    for (let i = 0; i < 65; i++) {
      const res = await e.call('draw_strokes', { expectedRevision: rev, layerId: 'ink', strokes: [stroke] }, 'agent-a');
      expect(res.isError).toBeUndefined();
      rev = res.structuredContent!.revision as string;
    }
    // r0 is 65 links behind current -> dropped by the 64-entry bound.
    const tooOld = await e.call('draw_strokes', { expectedRevision: r0, layerId: 'color', strokes: [stroke] }, 'agent-a');
    expect(tooOld.isError).toBe(true);
  });

  it('classifies every listed paint-only tool and rejects unlisted ones', () => {
    expect(paintLayerScope('draw_strokes', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('draw_path', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('draw_shape', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('fill_area', { layerId: 'a', boundaryLayerId: 'b' })).toEqual({ targetLayers: ['a'], boundaryLayers: ['b'], readsAllLayers: false });
    expect(paintLayerScope('fill_polygon', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('fill_enclosed', { layerId: 'a', referAllLayers: false })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('gradient_fill', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('retouch_stroke', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('layer_adjust', { layerId: 'a' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('region_edit', { layerId: 'a', action: 'clear' })).toEqual({ targetLayers: ['a'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('region_edit', { layerId: 'a', action: 'move_to_new_layer' })).toBeNull();
    expect(paintLayerScope('vector_draw', { layerId: 'v' })).toEqual({ targetLayers: ['v'], boundaryLayers: [], readsAllLayers: false });
    expect(paintLayerScope('vector_draw', { newLayer: { name: 'V' } })).toBeNull();
    expect(paintLayerScope('regions_fill', { layerId: 'color', linesLayerId: 'sketch' })).toEqual({
      targetLayers: ['color'],
      boundaryLayers: ['sketch'],
      readsAllLayers: false,
    });
    expect(paintLayerScope('layer_transform', { layerId: 'a' })).toBeNull();
    expect(paintLayerScope('document_save', {})).toBeNull();
  });
});
