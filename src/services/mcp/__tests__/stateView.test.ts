import { describe, expect, it } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import type { McpEditorAdapter, McpEditorSnapshot } from '../mcpToolKit';
import { describeState } from '../stateView';

function layer(id: string, extra: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    collapsed: false,
    parentId: null,
    ...extra,
  } as LayerItem;
}

function adapterFor(layers: LayerItem[]): McpEditorAdapter {
  const byId = new Map(layers.map((l) => [l.id, l]));
  return {
    isLayerEffectivelyVisible: (id: string) => {
      let cur = byId.get(id);
      while (cur) {
        if (!cur.visible) return false;
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return true;
    },
  } as unknown as McpEditorAdapter;
}

function make186LayerSnapshot(): McpEditorSnapshot {
  const layers: LayerItem[] = [
    layer('folder-hero', { name: 'Hero', type: 'folder', blendMode: 'pass-through' }),
    layer('hero-line', { name: 'Hero Line', parentId: 'folder-hero', locked: true }),
    layer('hero-shade', { name: 'Hero Shadow', parentId: 'folder-hero', blendMode: 'multiply', clipped: true, opacity: 0.45 }),
    layer('hero-flats', { name: 'Hero Flats', parentId: 'folder-hero', alphaLocked: true }),
    layer('title', {
      name: 'Title',
      type: 'text',
      textData: { text: 'Scene 1', x: 40, y: 40, fontSize: 36 } as LayerItem['textData'],
    }),
  ];
  for (let i = 1; i <= 180; i++) {
    layers.push(layer(`layer-${String(i).padStart(3, '0')}`, { name: `Layer ${i}` }));
  }
  layers.push(layer('layer-bg', { name: 'Background' }));
  return {
    docId: 'doc-186',
    name: 'Episode 1',
    width: 1920,
    height: 1080,
    colorMode: 'color',
    layers,
    activeLayerId: 'layer-001',
    timeline: null,
  };
}

describe('describeState (short canvas_state)', () => {
  it('omits default layer and top-level fields and documents them once in defaults', () => {
    const layers = [
      layer('plain', { name: 'Plain' }),
      layer('folder', { name: 'Group', type: 'folder', blendMode: 'pass-through', locked: true }),
      layer('child', { name: 'Child', parentId: 'folder', opacity: 0.5, blendMode: 'multiply', clipped: true, alphaLocked: true }),
      layer('hidden', { name: 'Hidden', visible: false }),
      layer('layer-bg', { name: 'Background' }),
    ];
    const snapshot: McpEditorSnapshot = {
      docId: 'doc-1',
      name: 'Test',
      width: 1280,
      height: 720,
      colorMode: 'color',
      layers,
      activeLayerId: 'plain',
      timeline: null,
    };

    const state = describeState(adapterFor(layers), snapshot, 'r12345678', null, 0) as Record<string, unknown>;
    expect(state.defaults).toEqual({
      visible: true,
      locked: false,
      opacity: 1,
      blendMode: 'normal',
      alphaLocked: false,
      clipped: false,
      isBackground: false,
      parentId: null,
      layersTruncated: false,
      busy: null,
    });
    expect(state).not.toHaveProperty('limits');
    expect(state).not.toHaveProperty('layersTruncated');
    expect(state).not.toHaveProperty('busy');

    const listed = state.layers as Array<Record<string, unknown>>;
    expect(listed.map((l) => l.id)).toEqual(['plain', 'folder', 'child', 'hidden', 'layer-bg']);

    // Plain default layer keeps only identity fields.
    expect(listed[0]).toEqual({ id: 'plain', name: 'Plain', type: 'raster' });

    // Non-default fields stay.
    expect(listed[1]).toEqual({ id: 'folder', name: 'Group', type: 'folder', locked: true, blendMode: 'pass-through' });
    expect(listed[2]).toEqual({
      id: 'child',
      name: 'Child',
      type: 'raster',
      parentId: 'folder',
      locked: true,
      opacity: 0.5,
      blendMode: 'multiply',
      alphaLocked: true,
      clipped: true,
    });
    expect(listed[3]).toEqual({ id: 'hidden', name: 'Hidden', type: 'raster', visible: false });
    expect(listed[4]).toEqual({ id: 'layer-bg', name: 'Background', type: 'raster', isBackground: true });
  });

  it('keeps busy, layersTruncated, tracks, cels, panels and text when present', () => {
    const layers = [
      layer('cel-0', { name: 'Cel 0' }),
      layer('cel-1', { name: 'Cel 1' }),
      layer('note', {
        name: 'Note',
        type: 'text',
        textData: { text: 'Action beat', x: 0, y: 0, fontSize: 24 } as LayerItem['textData'],
      }),
      layer('panels', {
        name: 'Page',
        type: 'frame-folder',
        comicFrames: [
          {
            id: 'f1',
            layerId: 'panels',
            polygon: [{ x: 10, y: 20 }, { x: 110, y: 20 }, { x: 110, y: 220 }, { x: 10, y: 220 }],
            borderWidth: 2,
            gutterHorizontal: 10,
            gutterVertical: 10,
            clipChildren: true,
          },
        ],
      }),
    ];
    const timeline: AnimationTimeline = {
      fps: 12,
      totalFrames: 6,
      currentFrame: 0,
      isPlaying: false,
      loop: true,
      cels: { 0: 'cel-0', 1: 'cel-0', 2: 'cel-1' },
      tracks: [
        { id: 'track-2', name: 'Mouth', hidden: false, cels: {} },
      ],
      onionSkin: { enabled: true, prevFrames: 1, nextFrames: 1, opacity: 0.3, prevTint: '#ff0000', nextTint: '#0000ff' },
    };
    const snapshot: McpEditorSnapshot = {
      docId: 'doc-anim',
      name: 'Walk',
      width: 1920,
      height: 1080,
      colorMode: 'color',
      layers,
      activeLayerId: 'cel-0',
      timeline,
    };

    const state = describeState(adapterFor(layers), snapshot, 'r9', 'The artist is drawing.', 0) as Record<string, unknown>;
    expect(state.busy).toBe('The artist is drawing.');
    expect(state.animation).toMatchObject({
      fps: 12,
      totalFrames: 6,
      tracks: [
        expect.objectContaining({ id: 'main', cels: [{ layerId: 'cel-0', startFrame: 0, duration: 2 }, { layerId: 'cel-1', startFrame: 2, duration: 1 }] }),
        expect.objectContaining({ id: 'track-2', name: 'Mouth', cels: [] }),
      ],
    });
    const listed = state.layers as Array<Record<string, unknown>>;
    expect(listed.find((l) => l.id === 'cel-0')).toEqual({ id: 'cel-0', name: 'Cel 0', type: 'raster', isCel: true });
    expect(listed.find((l) => l.id === 'cel-1')).toEqual({ id: 'cel-1', name: 'Cel 1', type: 'raster', visible: false, isCel: true });
    expect(listed.find((l) => l.id === 'note')).toMatchObject({ text: 'Action beat' });
    expect(listed.find((l) => l.id === 'panels')).toMatchObject({ panels: [{ x: 10, y: 20, width: 100, height: 200 }] });
  });

  it('returns the full old form when detail is "full"', () => {
    const layers = [layer('ink', { name: 'Ink' }), layer('layer-bg', { name: 'Background' })];
    const snapshot: McpEditorSnapshot = {
      docId: 'doc-1',
      name: 'Full',
      width: 800,
      height: 600,
      colorMode: 'color',
      layers,
      activeLayerId: 'ink',
      timeline: null,
    };

    const full = describeState(adapterFor(layers), snapshot, 'r1', null, 0, 'full') as Record<string, unknown>;
    expect(full).not.toHaveProperty('defaults');
    expect(full.layersTruncated).toBe(false);
    expect(full.busy).toBeNull();
    expect(full.limits).toMatchObject({ maxStrokes: 64, maxPointsTotal: 4096, maxBatchSteps: 40 });
    expect((full.layers as Array<Record<string, unknown>>)[0]).toEqual({
      id: 'ink',
      name: 'Ink',
      type: 'raster',
      parentId: null,
      visible: true,
      locked: false,
      opacity: 1,
      blendMode: 'normal',
      alphaLocked: false,
      clipped: false,
      isBackground: false,
    });
  });

  it('keeps layersTruncated only while more pages remain and preserves layersFrom paging', () => {
    const layers = Array.from({ length: 305 }, (_, i) => layer(`L${i}`, { name: `Layer ${i}` }));
    const snapshot: McpEditorSnapshot = {
      docId: 'doc-305',
      name: 'Big',
      width: 100,
      height: 100,
      colorMode: 'color',
      layers,
      activeLayerId: 'L0',
      timeline: null,
    };
    const adapter = adapterFor(layers);

    const page1 = describeState(adapter, snapshot, 'r1', null, 0) as Record<string, unknown>;
    expect(page1.layers).toHaveLength(300);
    expect(page1.layersTruncated).toBe('5 more layers: call canvas_state with layersFrom 300.');

    const page2Short = describeState(adapter, snapshot, 'r1', null, 300) as Record<string, unknown>;
    expect(page2Short.layers).toHaveLength(5);
    expect(page2Short).not.toHaveProperty('layersTruncated');

    const page2Full = describeState(adapter, snapshot, 'r1', null, 300, 'full') as Record<string, unknown>;
    expect(page2Full.layers).toHaveLength(5);
    expect(page2Full.layersTruncated).toBe(false);
  });

  it('cuts a 186-layer canvas_state to less than half the full size', () => {
    const snapshot = make186LayerSnapshot();
    expect(snapshot.layers).toHaveLength(186);
    const adapter = adapterFor(snapshot.layers);

    const shortJson = JSON.stringify(describeState(adapter, snapshot, 'r12345678', null, 0));
    const fullJson = JSON.stringify(describeState(adapter, snapshot, 'r12345678', null, 0, 'full'));

    expect(shortJson.length).toBeLessThan(fullJson.length * 0.5);
  });
});
