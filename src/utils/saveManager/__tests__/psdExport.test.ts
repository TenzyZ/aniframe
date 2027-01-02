import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { readPsd } from 'ag-psd';
import type { LayerItem } from '../../../types/editor';
import { buildLayerTree } from '../../layerTree';
import * as psdExport from '../psdExport';
import { promptSaveAs, saveToExistingHandle, serializeDocument } from '../fileActions';
import { uiStoreActions } from '../../../stores';

const invoke = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

vi.mock('../../nativeEngineBridge', () => ({
  readNativeLayerBoundsRgba: vi.fn(async () => ({
    x: 0,
    y: 0,
    width: 4,
    height: 4,
    rgba: new Uint8ClampedArray(4 * 4 * 4).fill(255),
  })),
  readNativeLayerMaskRgba: vi.fn(async () => ({
    width: 4,
    height: 4,
    defaultColor: 255,
    rgba: new Uint8ClampedArray(4 * 4 * 4).fill(255),
  })),
  flattenNativeDocument: vi.fn(async () => ({
    width: 4,
    height: 4,
    rgba: new Uint8ClampedArray(4 * 4 * 4).fill(200),
  })),
  exportNativeDocumentImage: vi.fn(async () => null),
  exportNativeDocumentImageToPath: vi.fn(async () => null),
  saveNativeInkDocument: vi.fn(async () => ({ bytesWritten: 10, previewDataUrl: null })),
  syncNativeDocumentMeta: vi.fn(async () => {}),
}));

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
    ...extra,
  } as LayerItem;
}

describe('PSD unsupported item detection & export fidelity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists every PSD-unsupported Aniframe property by layer name and property', () => {
    const layers: LayerItem[] = [
      makeLayer('clean'),
      makeLayer('shaded', { name: 'Base', toneEnabled: true }),
      makeLayer('rough', { name: 'Rough', layerColorEnabled: true, layerColor: '#4488ff' }),
      makeLayer('tone', { name: 'Manga Tone', isToneLayer: true, toneEnabled: true }),
      makeLayer('title', { name: 'Speech', type: 'text' }),
      makeLayer('vec', { name: 'Vector Ink', type: 'vector' }),
      makeLayer('panel', { name: 'Panel 1', type: 'frame-folder' }),
    ];

    const findUnsupported = (psdExport as Record<string, unknown>).findPsdUnsupportedItems as
      | ((items: LayerItem[]) => Array<{ layerId: string; layerName: string; property: string; label: string }>)
      | undefined;
    expect(findUnsupported).toBeTypeOf('function');
    const items = findUnsupported!(layers);
    expect(items.map((i) => `${i.layerName}:${i.property}`)).toEqual([
      'Base:screentone',
      'Rough:layer-tint',
      'Manga Tone:tone-layer',
      'Speech:text',
      'Vector Ink:vector-strokes',
      'Panel 1:comic-panels',
    ]);
    expect(findUnsupported!([makeLayer('plain')])).toEqual([]);
  });

  it('exports the audit 14-entry stack with all 4 adjustments, outline, folder mask, clipping, and opacity 0.55', async () => {
    // Top-to-bottom order as stored in Aniframe:
    const layers: LayerItem[] = [
      makeLayer('adj-gm', {
        name: 'Gradient Map',
        type: 'adjustment',
        adjustmentData: {
          type: 'gradient-map',
          interpolation: 'linear',
          stops: [
            { position: 0, color: '#112233' },
            { position: 1, color: '#eeddcc' },
          ],
        },
      }),
      makeLayer('adj-cb', {
        name: 'Color Balance',
        type: 'adjustment',
        adjustmentData: {
          type: 'color-balance',
          shadows: [-10, 5, 15],
          midtones: [20, -15, 0],
          highlights: [5, 10, -20],
          preserveLuminosity: true,
        },
      }),
      makeLayer('adj-lv', {
        name: 'Levels',
        type: 'adjustment',
        adjustmentData: {
          type: 'levels',
          blackPoint: 12,
          gamma: 1.35,
          whitePoint: 240,
          outputMin: 4,
          outputMax: 250,
          channel: 'rgb',
        },
      }),
      makeLayer('adj-cv', {
        name: 'Curves',
        type: 'adjustment',
        adjustmentData: {
          type: 'curves',
          curves: {
            rgb: [[0, 0], [128, 160], [255, 255]],
            r: [[0, 0], [255, 255]],
            g: [[0, 0], [255, 255]],
            b: [[0, 0], [255, 255]],
          },
        },
      }),
      makeLayer('line-color', { name: 'Line color', clipped: true }),
      makeLayer('inks', {
        name: 'Inks',
        styles: {
          stroke: { enabled: true, size: 3, color: '#123456', position: 'outside', opacity: 1 },
        },
      }),
      makeLayer('flats', { name: 'Flats', type: 'folder', blendMode: 'pass-through', hasMask: true, maskEnabled: true }),
      makeLayer('rim', { name: 'Rim', parentId: 'flats', blendMode: 'add-glow' }),
      makeLayer('light', { name: 'Light', parentId: 'flats', blendMode: 'overlay', opacity: 0.55 }),
      makeLayer('highlight', { name: 'Highlight', parentId: 'flats', blendMode: 'screen' }),
      makeLayer('shadows', { name: 'Shadows', parentId: 'flats', blendMode: 'multiply', opacity: 0.55, alphaLocked: true }),
      makeLayer('base', { name: 'Base', parentId: 'flats', toneEnabled: true }),
      makeLayer('rough', { name: 'Rough', opacity: 0.3, layerColorEnabled: true, layerColor: '#0066ff' }),
      makeLayer('layer-bg', { name: 'Background' }),
    ];

    const serialized = await serializeDocument(
      {
        name: 'Audit',
        dimensions: { width: 4, height: 4, dpi: 300 },
        colorMode: 'color',
        layers,
        getEffectiveOpacity: (l) => l.opacity,
        isLayerEffectivelyVisible: (l) => l.visible,
        tabId: 'doc-1',
      },
      '.psd'
    );

    const parsed = readPsd(serialized.rawBytes!, { skipLayerImageData: true, skipCompositeImageData: true });
    const countNodes = (list: typeof parsed.children): number =>
      (list ?? []).reduce((n, item) => n + 1 + countNodes(item.children), 0);
    expect(countNodes(parsed.children)).toBe(14);

    const byName = new Map<string, NonNullable<typeof parsed.children>[number]>();
    const walk = (list: typeof parsed.children) => {
      for (const item of list ?? []) {
        if (item.name) byName.set(item.name, item);
        walk(item.children);
      }
    };
    walk(parsed.children);

    expect(byName.get('Curves')?.adjustment?.type).toBe('curves');
    expect(byName.get('Levels')?.adjustment?.type).toBe('levels');
    expect(byName.get('Color Balance')?.adjustment?.type).toBe('color balance');
    expect(byName.get('Gradient Map')?.adjustment?.type).toBe('gradient map');
    expect(byName.get('Inks')?.effects?.stroke?.[0]).toMatchObject({
      enabled: true,
      position: 'outside',
      size: { units: 'Pixels', value: 3 },
      color: { r: 0x12, g: 0x34, b: 0x56 },
    });
    expect(byName.get('Line color')?.clipping).toBe(true);
    expect(byName.get('Flats')?.mask).toBeDefined();
    expect(Math.abs((byName.get('Shadows')?.opacity ?? 0) - 0.55)).toBeLessThanOrEqual(1 / 255);
    expect(Math.abs((byName.get('Light')?.opacity ?? 0) - 0.55)).toBeLessThanOrEqual(1 / 255);
  });

  it('exports the 5 new adjustment layer types and dropShadow/outerGlow styles to PSD', async () => {
    const layers: LayerItem[] = [
      makeLayer('bc', { name: 'BC', type: 'adjustment', adjustmentData: { type: 'brightness-contrast', brightness: 25, contrast: -15 } as LayerItem['adjustmentData'] }),
      makeLayer('hs', { name: 'HS', type: 'adjustment', adjustmentData: { type: 'hue-saturation', hue: 30, saturation: -20, lightness: 10 } as LayerItem['adjustmentData'] }),
      makeLayer('po', { name: 'PO', type: 'adjustment', adjustmentData: { type: 'posterize', levels: 6 } as LayerItem['adjustmentData'] }),
      makeLayer('inv', { name: 'INV', type: 'adjustment', adjustmentData: { type: 'invert' } as LayerItem['adjustmentData'] }),
      makeLayer('thr', { name: 'THR', type: 'adjustment', adjustmentData: { type: 'threshold', threshold: 140 } as LayerItem['adjustmentData'] }),
      makeLayer('styled', {
        name: 'Styled',
        styles: {
          dropShadow: { enabled: true, color: '#001122', opacity: 0.8, angle: 120, distance: 6, blur: 8, spread: 2 },
          outerGlow: { enabled: true, color: '#ffee00', opacity: 0.6, blur: 12, spread: 3 },
        },
      }),
    ];

    const children = await psdExport.buildPsdLayerTree(buildLayerTree(layers), 'doc-1');
    const byName = new Map(children.map((c) => [c.name, c]));
    expect(byName.get('BC')?.adjustment).toMatchObject({ type: 'brightness/contrast', brightness: 25, contrast: -15 });
    expect(byName.get('HS')?.adjustment).toMatchObject({
      type: 'hue/saturation',
      master: expect.objectContaining({ hue: 30, saturation: -20, lightness: 10 }),
    });
    expect(byName.get('PO')?.adjustment).toMatchObject({ type: 'posterize', levels: 6 });
    expect(byName.get('INV')?.adjustment).toMatchObject({ type: 'invert' });
    expect(byName.get('THR')?.adjustment).toMatchObject({ type: 'threshold', level: 140 });
    expect(byName.get('Styled')?.effects?.dropShadow?.[0]).toMatchObject({
      enabled: true, angle: 60, blendMode: 'normal', // light from the upper right: the shadow falls lower left
    });
    expect(byName.get('Styled')?.effects?.outerGlow).toMatchObject({ enabled: true });
  });

  it('adds a hidden top "Flattened look" layer when includeFlattenedLook is true without mutating the document', async () => {
    const layers: LayerItem[] = [makeLayer('top'), makeLayer('layer-bg')];
    const snapshotBefore = structuredClone(layers);

    const serialized = await (serializeDocument as (
      data: Parameters<typeof serializeDocument>[0],
      ext: string,
      opts?: { includeFlattenedLook?: boolean }
    ) => ReturnType<typeof serializeDocument>)(
      {
        name: 'Flat',
        dimensions: { width: 4, height: 4, dpi: 300 },
        colorMode: 'color',
        layers,
        getEffectiveOpacity: (l) => l.opacity,
        isLayerEffectivelyVisible: (l) => l.visible,
        tabId: 'doc-1',
      },
      '.psd',
      { includeFlattenedLook: true }
    );

    expect(layers).toEqual(snapshotBefore);
    const parsed = readPsd(serialized.rawBytes!, { skipLayerImageData: true, skipCompositeImageData: true });
    // In ag-psd children is bottom-to-top, so the last child is the top layer.
    const topLayer = parsed.children?.[parsed.children.length - 1];
    expect(topLayer?.name).toBe('Flattened look');
    expect(topLayer?.hidden).toBe(true);
    expect(parsed.children?.length).toBe(3);
  });

  it('prompts with layer names and properties only when unsupported PSD properties exist, and handles Cancel', async () => {
    const chooseSpy = vi.spyOn(uiStoreActions, 'chooseDialog');
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fakeAnchor = { href: '', download: '', click: vi.fn() };
    vi.stubGlobal('document', {
      createElement: vi.fn(() => fakeAnchor),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    });

    try {
      // Clean document: NO dialog shown
      await promptSaveAs(
        {
          name: 'Clean',
          dimensions: { width: 4, height: 4, dpi: 300 },
          colorMode: 'color',
          layers: [makeLayer('plain')],
          getEffectiveOpacity: (l) => l.opacity,
          isLayerEffectivelyVisible: (l) => l.visible,
        },
        '.psd',
        true
      );
      expect(chooseSpy).not.toHaveBeenCalled();

      // Document with unsupported items: dialog lists each layer + property and Cancel aborts cleanly
      chooseSpy.mockResolvedValueOnce('cancel');
      await expect(
        promptSaveAs(
          {
            name: 'Lossy',
            dimensions: { width: 4, height: 4, dpi: 300 },
            colorMode: 'color',
            layers: [
              makeLayer('base', { name: 'Base', toneEnabled: true }),
              makeLayer('rough', { name: 'Rough', layerColorEnabled: true, layerColor: '#4488ff' }),
            ],
            getEffectiveOpacity: (l) => l.opacity,
            isLayerEffectivelyVisible: (l) => l.visible,
          },
          '.psd',
          true
        )
      ).rejects.toThrow('Save canceled');

      expect(chooseSpy).toHaveBeenCalledTimes(1);
      const callArg = chooseSpy.mock.calls[0][0];
      expect(callArg.detail).toContain('Base');
      expect(callArg.detail).toContain('screentone');
      expect(callArg.detail).toContain('Rough');
      expect(callArg.detail).toContain('layer tint');
      expect(callArg.choices.map((c) => c.id)).toEqual(['ink', 'psd-flattened', 'psd', 'cancel']);

      // Choosing 'psd-flattened' writes a PSD without mutating the document layers
      const lossyLayers = [makeLayer('base', { name: 'Base', toneEnabled: true })];
      const beforeSnapshot = structuredClone(lossyLayers);
      chooseSpy.mockResolvedValueOnce('psd-flattened');
      const saved = await promptSaveAs(
        {
          name: 'LossyFlat',
          dimensions: { width: 4, height: 4, dpi: 300 },
          colorMode: 'color',
          layers: lossyLayers,
          getEffectiveOpacity: (l) => l.opacity,
          isLayerEffectivelyVisible: (l) => l.visible,
          tabId: 'doc-1',
        },
        '.psd',
        true
      );
      expect(saved.extension).toBe('.psd');
      expect(lossyLayers).toEqual(beforeSnapshot);
    } finally {
      vi.unstubAllGlobals();
      chooseSpy.mockRestore();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
    }
  });

  it('hides the drawings of other frames, and says that a PSD has no animation', async () => {
    const layers = [makeLayer('f1', { name: 'One' }), makeLayer('f2', { name: 'Two' })];
    const children = await psdExport.buildPsdLayerTree(buildLayerTree(layers), 'doc-1', { f1: false, f2: true });
    expect(children.map((c) => [c.name, c.hidden])).toEqual([['Two', false], ['One', true]]);
    expect(psdExport.findPsdUnsupportedItems(layers, { name: 'Walk', animated: true })).toMatchObject([
      { layerName: 'Walk', property: 'animation' },
    ]);
    expect(psdExport.findPsdUnsupportedItems(layers, { name: 'Walk', animated: false })).toEqual([]);
  });

  it('turns our shadow direction into the light direction Photoshop wants, and back', () => {
    // Ours: 0 right, 90 down. Theirs: the light, so 180 left, 90 above.
    expect([0, 45, 90, 180, 270].map(psdExport.toPhotoshopLightAngle)).toEqual([180, 135, 90, 0, -90]);
  });

  describe('saving over a PSD that is already on disk', () => {
    const file = { name: 'Page.psd', path: 'C:/art/Page.psd', extension: '.psd' };
    const doc = (tabId: string, layers: LayerItem[]) => ({
      name: 'Page', dimensions: { width: 4, height: 4, dpi: 300 }, colorMode: 'color' as const, layers,
      getEffectiveOpacity: (l: LayerItem) => l.opacity, isLayerEffectivelyVisible: (l: LayerItem) => l.visible, tabId,
    });
    beforeEach(() => vi.stubGlobal('window', { __TAURI_INTERNALS__: {} }));
    afterEach(() => vi.unstubAllGlobals());

    it('asks once, and again only when more would be lost', async () => {
      const choose = vi.spyOn(uiStoreActions, 'chooseDialog').mockResolvedValue('psd');
      const base = makeLayer('base', { toneEnabled: true });
      await saveToExistingHandle(doc('again', [base]), file);
      await saveToExistingHandle(doc('again', [base]), file);
      expect(choose).toHaveBeenCalledTimes(1);
      await saveToExistingHandle(doc('again', [base, makeLayer('title', { type: 'text' })]), file);
      expect(choose).toHaveBeenCalledTimes(2);
      choose.mockRestore();
    });

    it('is quiet about a Reference mark, which nobody can see', async () => {
      const choose = vi.spyOn(uiStoreActions, 'chooseDialog');
      await saveToExistingHandle(doc('ref', [makeLayer('ink', { isReference: true })]), file);
      expect(choose).not.toHaveBeenCalled();
      choose.mockRestore();
    });

    it('stops on Cancel without writing', async () => {
      const choose = vi.spyOn(uiStoreActions, 'chooseDialog').mockResolvedValue('cancel');
      invoke.mockClear();
      await expect(saveToExistingHandle(doc('no', [makeLayer('t', { type: 'text' })]), file)).rejects.toThrow('Save canceled');
      expect(invoke).not.toHaveBeenCalled();
      choose.mockRestore();
    });
  });
});
