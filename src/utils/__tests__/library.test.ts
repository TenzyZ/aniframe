import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync, zlibSync } from 'fflate';
import type { LayerItem } from '../../types/editor';
import { encodeRgbaToPngBytes } from '../abrPng';
import {
  addUserTip,
  removeUserTip,
  resetUserTipsCacheForTests,
} from '../brushTipLibrary';
import { useToolStore } from '../../stores/useToolStore';

const bridgeMocks = vi.hoisted(() => ({
  readNativeLayerBoundsRgba: vi.fn(),
  readNativeLayerMaskRgba: vi.fn(),
  libraryInsertLayersAtomic: vi.fn(),
  syncNativeLayers: vi.fn(),
  requestNativeThumbnails: vi.fn(),
  importNativeImageLayer: vi.fn(),
}));

const toneMocks = vi.hoisted(() => ({
  importToneTextureFile: vi.fn(),
  ensureToneTextureRegistered: vi.fn(async () => true),
}));

vi.mock('../nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../nativeEngineBridge')>();
  return {
    ...actual,
    readNativeLayerBoundsRgba: bridgeMocks.readNativeLayerBoundsRgba,
    readNativeLayerMaskRgba: bridgeMocks.readNativeLayerMaskRgba,
    libraryInsertLayersAtomic: bridgeMocks.libraryInsertLayersAtomic,
    syncNativeLayers: bridgeMocks.syncNativeLayers,
    requestNativeThumbnails: bridgeMocks.requestNativeThumbnails,
    importNativeImageLayer: bridgeMocks.importNativeImageLayer,
  };
});

vi.mock('../../services/toneTextureLibrary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/toneTextureLibrary')>();
  return {
    ...actual,
    importToneTextureFile: toneMocks.importToneTextureFile,
    ensureToneTextureRegistered: toneMocks.ensureToneTextureRegistered,
  };
});

import {
  LIBRARY_BUNDLE_FORMAT,
  LIBRARY_LIMITS,
  LIBRARY_SCHEMA_VERSION,
  type LibraryLayerTemplatePayload,
} from '../libraryTypes';
import {
  bytesToBase64,
  createMemoryLibraryBackend,
  exportLibraryBundle,
  inspectImageHeader,
  parseUntrustedLibraryBundle,
  sanitizeLayerTemplatePayload,
  sanitizeThumbnailDataUrl,
  setLibraryStorageBackendForTests,
} from '../libraryStorage';
import {
  applyLibraryBrushTip,
  applyLibraryImageAsRepeatingFill,
  buildTemplateInsertionPlan,
  captureLayerTemplate,
  collectTemplateSourceLayers,
  insertLayerTemplateIntoDocument,
  placeLibraryImageOnLayer,
  resolveLibraryBrushTip,
} from '../libraryLayerOps';
import {
  registerLibraryDocumentBridge,
  type LibraryDocumentBridge,
} from '../libraryDocumentBridge';
import {
  filterLibraryItems,
  libraryStoreActions,
  useLibraryStore,
} from '../../stores/useLibraryStore';

function makeSolidRgba(w: number, h: number, r: number, g: number, b: number, a = 255): Uint8ClampedArray<ArrayBuffer> {
  const buf = new Uint8ClampedArray(new ArrayBuffer(w * h * 4));
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = a;
  }
  return buf;
}

function makeRichSourceLayers(): LayerItem[] {
  return [
    {
      id: 'folder-1',
      name: 'Character Shading',
      type: 'folder',
      visible: true,
      opacity: 0.9,
      blendMode: 'pass-through',
      locked: false,
      collapsed: false,
      parentId: null,
      colorLabel: 'blue',
    },
    {
      id: 'layer-adj',
      name: 'Warm Curves',
      type: 'adjustment',
      visible: true,
      opacity: 0.85,
      blendMode: 'normal',
      locked: false,
      clipped: true,
      parentId: 'folder-1',
      adjustmentData: {
        type: 'levels',
        channel: 'rgb',
        blackPoint: 10,
        gamma: 1.15,
        whitePoint: 245,
        outputMin: 0,
        outputMax: 255,
      },
    },
    {
      id: 'layer-paint',
      name: 'Shadow Paint',
      type: 'raster',
      visible: true,
      opacity: 0.75,
      blendMode: 'multiply',
      locked: false,
      alphaLocked: true,
      clipped: true,
      parentId: 'folder-1',
      hasMask: true,
      maskEnabled: true,
      maskLinked: false,
      isReference: false,
      toneEnabled: true,
      toneFrequency: 55,
      toneAngle: 30,
      toneDotShape: 'texture',
      toneDensity: 45,
      toneTextureId: 'user:abc12345',
      toneTextureScale: 120,
      toneTextureMix: 40,
      toneTextureInvert: true,
      styles: {
        stroke: {
          enabled: true,
          color: '#112233',
          size: 3,
          position: 'outside',
          opacity: 0.9,
        },
      },
    },
    {
      id: 'layer-pic',
      name: 'Imported Photo Ref',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: 'folder-1',
      isPicture: true,
    },
    {
      id: 'layer-unrelated',
      name: 'Unrelated Sketch',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    },
    {
      id: 'background',
      name: 'Background',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: true,
      parentId: null,
      backgroundColor: '#ffffff',
    },
  ];
}

function createMockDocBridge(initialLayers: LayerItem[], dims = { width: 800, height: 600, dpi: 300 }): {
  bridge: LibraryDocumentBridge;
  getCommitted: () => { layers: LayerItem[]; activeLayerId: string };
  setToneCalls: Array<{ layerId: string; patch: Record<string, unknown> }>;
} {
  let layers = initialLayers;
  let activeLayerId = initialLayers[0]?.id ?? '';
  let selectedLayerIds: string[] = [];
  const setToneCalls: Array<{ layerId: string; patch: Record<string, unknown> }> = [];
  const bridge: LibraryDocumentBridge = {
    getActiveDocumentId: () => 'doc-1',
    getDimensions: () => dims,
    getLayers: () => layers,
    getActiveLayerId: () => activeLayerId,
    getSelectedLayerIds: () => selectedLayerIds,
    commitLayers: (nextLayers, nextActiveId) => {
      layers = nextLayers;
      if (nextActiveId) activeLayerId = nextActiveId;
    },
    updateLayerThumbnail: vi.fn(),
    setToneSettings: (layerId, patch) => {
      setToneCalls.push({ layerId, patch: patch as Record<string, unknown> });
      layers = layers.map((l) => (l.id === layerId ? { ...l, ...patch, toneEnabled: true } : l));
    },
  };
  return {
    bridge,
    getCommitted: () => ({ layers, activeLayerId }),
    setToneCalls,
  };
}

describe('Library storage, layer templates, images/patterns, brush tip links, and untrusted import/export', () => {
  let memoryBackend: ReturnType<typeof createMemoryLibraryBackend>;
  let prevLocalStorage: unknown;

  beforeEach(() => {
    vi.clearAllMocks();
    prevLocalStorage = (globalThis as any).localStorage;
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
      get length() { return store.size; },
      key: (i: number) => [...store.keys()][i] ?? null,
    };
    resetUserTipsCacheForTests();
    memoryBackend = createMemoryLibraryBackend();
    setLibraryStorageBackendForTests(memoryBackend);
    libraryStoreActions.resetForTests();

    bridgeMocks.libraryInsertLayersAtomic.mockResolvedValue({ layers: [] });
    bridgeMocks.syncNativeLayers.mockResolvedValue({ layers: [] });
    bridgeMocks.requestNativeThumbnails.mockResolvedValue(undefined);
    bridgeMocks.importNativeImageLayer.mockResolvedValue({ layers: [] });
    toneMocks.importToneTextureFile.mockResolvedValue({
      id: 'user:deadbeef12345678',
      name: 'Brick Pattern',
      width: 16,
      height: 16,
      seamless: true,
      flatten: false,
      thumbnail: 'data:image/png;base64,AA==',
      addedAt: 1,
    });
  });

  afterEach(() => {
    registerLibraryDocumentBridge(null);
    setLibraryStorageBackendForTests(null);
    (globalThis as any).localStorage = prevLocalStorage;
  });

  it('captures a folder template with masks, clipping, blend modes, styles, tone, adjustments, paint, and isPicture', async () => {
    const sourceLayers = makeRichSourceLayers();
    const paintRgba = makeSolidRgba(12, 8, 220, 40, 80, 255);
    const picRgba = makeSolidRgba(10, 10, 40, 120, 200, 255);
    const maskRgba = makeSolidRgba(16, 16, 128, 128, 128, 255);
    // Paint one black pixel in the mask to verify custom mask content survives round-trip
    maskRgba[0] = 0;
    maskRgba[1] = 0;
    maskRgba[2] = 0;

    bridgeMocks.readNativeLayerBoundsRgba.mockImplementation(async (layerId: string) => {
      if (layerId === 'layer-paint') return { x: 20, y: 30, width: 12, height: 8, rgba: paintRgba };
      if (layerId === 'layer-pic') return { x: 5, y: 6, width: 10, height: 10, rgba: picRgba };
      return null;
    });
    bridgeMocks.readNativeLayerMaskRgba.mockImplementation(async (layerId: string) => {
      if (layerId === 'layer-paint') {
        return { width: 16, height: 16, defaultColor: 255, rgba: maskRgba };
      }
      return null;
    });

    const selected = collectTemplateSourceLayers(sourceLayers, ['folder-1'], 'folder-1');
    expect(selected.map((l) => l.id)).toEqual(['folder-1', 'layer-adj', 'layer-paint', 'layer-pic']);

    const captured = await captureLayerTemplate({
      docId: 'doc-1',
      name: 'Shading Setup',
      sourceLayers: selected,
      sourceDimensions: { width: 800, height: 600 },
    });

    expect(captured.meta.kind).toBe('layer-template');
    expect(captured.meta.layerCount).toBe(4);
    expect(captured.meta.containsPicture).toBe(true);
    expect(captured.meta.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);

    const payload = JSON.parse(new TextDecoder().decode(captured.payloadBytes)) as LibraryLayerTemplatePayload;
    expect(payload.version).toBe(LIBRARY_SCHEMA_VERSION);
    expect(payload.layers).toHaveLength(4);

    const paintEntry = payload.layers.find((l) => l.meta.name === 'Shadow Paint')!;
    expect(paintEntry.meta.blendMode).toBe('multiply');
    expect(paintEntry.meta.clipped).toBe(true);
    expect(paintEntry.meta.hasMask).toBe(true);
    expect(paintEntry.meta.maskEnabled).toBe(true);
    expect(paintEntry.meta.maskLinked).toBe(false);
    expect(paintEntry.meta.toneEnabled).toBe(true);
    expect(paintEntry.meta.toneTextureId).toBe('user:abc12345');
    expect(paintEntry.meta.styles?.stroke?.size).toBe(3);
    expect(paintEntry.raster?.width).toBe(12);
    expect(paintEntry.raster?.height).toBe(8);
    expect(paintEntry.mask?.width).toBe(16);
    expect(paintEntry.mask?.height).toBe(16);

    const adjEntry = payload.layers.find((l) => l.meta.name === 'Warm Curves')!;
    expect(adjEntry.meta.type).toBe('adjustment');
    expect(adjEntry.meta.adjustmentData?.type).toBe('levels');

    const picEntry = payload.layers.find((l) => l.meta.name === 'Imported Photo Ref')!;
    expect(picEntry.meta.isPicture).toBe(true);
  });

  it('inserts an independent copy into any document as ONE undo step, unscaled by default and scaled only if asked, keeping isPicture', async () => {
    const sourceLayers = makeRichSourceLayers();
    const paintRgba = makeSolidRgba(20, 10, 200, 50, 90, 255);
    const maskRgba = makeSolidRgba(20, 10, 255, 255, 255, 255);
    maskRgba[0] = 32;

    bridgeMocks.readNativeLayerBoundsRgba.mockImplementation(async (layerId: string) => {
      if (layerId === 'layer-paint') return { x: 40, y: 20, width: 20, height: 10, rgba: paintRgba };
      return null;
    });
    bridgeMocks.readNativeLayerMaskRgba.mockImplementation(async (layerId: string) => {
      if (layerId === 'layer-paint') return { width: 20, height: 10, defaultColor: 255, rgba: maskRgba };
      return null;
    });

    const selected = collectTemplateSourceLayers(sourceLayers, ['folder-1'], 'folder-1');
    const captured = await captureLayerTemplate({
      docId: 'doc-1',
      name: 'Shading Setup',
      sourceLayers: selected,
      sourceDimensions: { width: 800, height: 600 },
    });
    const payload = JSON.parse(new TextDecoder().decode(captured.payloadBytes)) as LibraryLayerTemplatePayload;

    const targetLayers: LayerItem[] = [
      {
        id: 'target-layer-1',
        name: 'Target Ink',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        parentId: null,
      },
      {
        id: 'background',
        name: 'Background',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: true,
        parentId: null,
        backgroundColor: '#ffffff',
      },
    ];

    // 1. Default insertion into a 2x larger canvas: NO scaling!
    const unscaledPlan = buildTemplateInsertionPlan(
      payload,
      targetLayers,
      { width: 1600, height: 1200 },
      'target-layer-1',
      { scaleToCanvas: false }
    );
    expect(unscaledPlan.insertedIds).toHaveLength(4);
    for (const id of unscaledPlan.insertedIds) {
      expect(['folder-1', 'layer-adj', 'layer-paint', 'layer-pic']).not.toContain(id);
    }
    expect(unscaledPlan.replacements).toHaveLength(1);
    expect(unscaledPlan.replacements[0].width).toBe(20);
    expect(unscaledPlan.replacements[0].height).toBe(10);
    expect(unscaledPlan.replacements[0].x).toBe(40);
    expect(unscaledPlan.replacements[0].y).toBe(20);
    expect(unscaledPlan.maskReplacements).toHaveLength(1);
    expect(unscaledPlan.maskReplacements[0].width).toBe(20);
    expect(unscaledPlan.maskReplacements[0].height).toBe(10);
    expect(unscaledPlan.maskReplacements[0].bytes[0]).toBe(32);

    const insertedPic = unscaledPlan.nextLayers.find((l) => l.name === 'Imported Photo Ref')!;
    expect(insertedPic.isPicture).toBe(true);
    const insertedFolder = unscaledPlan.nextLayers.find((l) => l.name === 'Character Shading')!;
    expect(insertedPic.parentId).toBe(insertedFolder.id);

    // Independent copy check: mutating inserted layer does NOT affect payload
    insertedPic.name = 'Renamed Copy';
    expect(payload.layers.find((l) => l.meta.isPicture)?.meta.name).toBe('Imported Photo Ref');

    // 2. Explicit scaleToCanvas: true scales 2x cleanly!
    const scaledPlan = buildTemplateInsertionPlan(
      payload,
      targetLayers,
      { width: 1600, height: 1200 },
      'target-layer-1',
      { scaleToCanvas: true }
    );
    expect(scaledPlan.replacements[0].width).toBe(40);
    expect(scaledPlan.replacements[0].height).toBe(20);
    expect(scaledPlan.replacements[0].x).toBe(80);
    expect(scaledPlan.replacements[0].y).toBe(40);
    expect(scaledPlan.maskReplacements[0].width).toBe(40);
    expect(scaledPlan.maskReplacements[0].height).toBe(20);

    // 3. Committing into the document calls libraryInsertLayersAtomic EXACTLY ONCE (one undo step!)
    const { bridge, getCommitted } = createMockDocBridge(targetLayers, { width: 1600, height: 1200, dpi: 300 });
    await insertLayerTemplateIntoDocument('doc-2', payload, bridge, {
      scaleToCanvas: false,
      templateName: 'Shading Setup',
    });
    expect(bridgeMocks.libraryInsertLayersAtomic).toHaveBeenCalledTimes(1);
    expect(toneMocks.ensureToneTextureRegistered).toHaveBeenCalledWith('user:abc12345');
    expect(getCommitted().layers).toHaveLength(6);
  });

  it('stores brush tips as links to the existing tip library (never copying pixel data) and applies them live', async () => {
    const tipDataUrl =
      'data:image/png;base64,' +
      bytesToBase64(encodeRgbaToPngBytes(makeSolidRgba(8, 8, 255, 255, 255, 255), 8, 8));
    const savedTip = addUserTip({ name: 'Leaf Stamp', dataUrl: tipDataUrl, source: 'import', isColor: false })!;
    expect(savedTip).not.toBeNull();

    await libraryStoreActions.load();
    const linked = await libraryStoreActions.linkBrushTip(
      { source: 'user', tipId: savedTip.id },
      'Leaf Stamp',
      { tags: ['foliage', 'ink'] }
    );
    expect(linked.kind).toBe('brush-tip');
    expect(linked.tipLink).toEqual({ source: 'user', tipId: savedTip.id });
    expect(linked.byteSize).toBe(0);
    expect(memoryBackend.assets.size).toBe(0);
    // Index must NOT embed the tip's dataUrl copy
    const rawIndex = await memoryBackend.loadIndex();
    expect(rawIndex).not.toContain(tipDataUrl);

    const resolved = resolveLibraryBrushTip(linked.tipLink!);
    expect(resolved.found).toBe(true);
    expect(resolved.dataUrl).toBe(tipDataUrl);

    const applied = applyLibraryBrushTip(linked.tipLink!);
    expect(applied.ok).toBe(true);
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBe(tipDataUrl);

    // Deleting the tip from brushTipLibrary causes live resolution to detect the broken link cleanly
    removeUserTip(savedTip.id);
    expect(resolveLibraryBrushTip(linked.tipLink!).found).toBe(false);
    expect(applyLibraryBrushTip(linked.tipLink!).ok).toBe(false);
  });

  it('imports validated images, places them on an isPicture layer in one undo step, and applies them as repeating fill texture', async () => {
    const pngBytes = encodeRgbaToPngBytes(makeSolidRgba(16, 12, 120, 180, 240, 255), 16, 12);
    const header = inspectImageHeader(pngBytes);
    expect(header).toEqual({ mimeType: 'image/png', width: 16, height: 12 });

    await libraryStoreActions.load();
    const imgItem = await libraryStoreActions.addImageBytes({
      name: 'Brick Pattern',
      bytes: pngBytes,
      tags: ['pattern', 'wall'],
    });
    expect(imgItem.kind).toBe('image');
    expect(imgItem.width).toBe(16);
    expect(imgItem.height).toBe(12);

    const targetLayers: LayerItem[] = [
      {
        id: 'ink-1',
        name: 'Ink',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        parentId: null,
      },
      {
        id: 'background',
        name: 'Background',
        type: 'raster',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: true,
        parentId: null,
        backgroundColor: '#ffffff',
      },
    ];
    const { bridge, getCommitted, setToneCalls } = createMockDocBridge(targetLayers, { width: 800, height: 600, dpi: 300 });

    // Place on a new layer as ONE undo step with isPicture: true
    await placeLibraryImageOnLayer('doc-1', imgItem, pngBytes, bridge, {
      scaleToCanvas: false,
      decodeRgba: async () => ({ width: 16, height: 12, rgba: makeSolidRgba(16, 12, 120, 180, 240, 255) }),
    });
    expect(bridgeMocks.libraryInsertLayersAtomic).toHaveBeenCalledTimes(1);
    const placed = getCommitted().layers[0];
    expect(placed.isPicture).toBe(true);
    expect(placed.name).toBe('Brick Pattern');

    // Use as repeating fill texture through the existing toneTextureLibrary
    await applyLibraryImageAsRepeatingFill('doc-1', imgItem, pngBytes, bridge, {
      seamless: true,
      flatten: false,
    });
    expect(toneMocks.importToneTextureFile).toHaveBeenCalledTimes(1);
    expect(setToneCalls).toHaveLength(1);
    expect(setToneCalls[0].patch).toMatchObject({
      toneDotShape: 'texture',
      toneTextureId: 'user:deadbeef12345678',
    });
  });

  it('supports search, tags, favourites, folders, and session undo for deletion', async () => {
    await libraryStoreActions.load();
    const folder = await libraryStoreActions.createFolder('Manga Backgrounds');
    const tip1 = await libraryStoreActions.linkBrushTip(
      { source: 'builtin', tipId: 'chalk' },
      'Dry Chalk Tip',
      { folderId: folder.id, tags: ['texture', 'sketch'] }
    );
    const tip2 = await libraryStoreActions.linkBrushTip(
      { source: 'builtin', tipId: 'dots' },
      'Halftone Dots',
      { tags: ['manga'] }
    );
    await libraryStoreActions.toggleFavourite(tip1.id);

    const state = useLibraryStore.getState();
    expect(
      filterLibraryItems(state.items, state.folders, {
        searchQuery: 'manga',
        kind: 'all',
        folderId: 'all',
        tag: null,
        favouritesOnly: false,
      }).map((i) => i.id)
    ).toEqual([tip2.id, tip1.id]); // newest first: tip2 matches tag 'manga', tip1 matches folder name 'Manga Backgrounds'

    expect(
      filterLibraryItems(state.items, state.folders, {
        searchQuery: '',
        kind: 'all',
        folderId: folder.id,
        tag: 'sketch',
        favouritesOnly: true,
      }).map((i) => i.id)
    ).toEqual([tip1.id]);

    // Delete item and undo within the same session
    await libraryStoreActions.deleteItem(tip1.id);
    expect(useLibraryStore.getState().items.map((i) => i.id)).toEqual([tip2.id]);
    expect(useLibraryStore.getState().undoDeleteStack).toHaveLength(1);

    const restored = await libraryStoreActions.undoLastDelete();
    expect(restored?.id).toBe(tip1.id);
    expect(useLibraryStore.getState().items.map((i) => i.id)).toContain(tip1.id);
    expect(useLibraryStore.getState().items.find((i) => i.id === tip1.id)?.favourite).toBe(true);

    // Deleting a folder moves its items to Unfiled rather than deleting them
    await libraryStoreActions.deleteFolder(folder.id);
    expect(useLibraryStore.getState().items.find((i) => i.id === tip1.id)?.folderId).toBeNull();
  });

  it('exports and imports single items and sets, and rejects/sanitizes untrusted malicious bundles', async () => {
    await libraryStoreActions.load();
    const folder = await libraryStoreActions.createFolder('Export Pack');
    const pngBytes = encodeRgbaToPngBytes(makeSolidRgba(8, 8, 10, 200, 30, 255), 8, 8);
    const imgItem = await libraryStoreActions.addImageBytes({
      name: 'Leaf Tile',
      bytes: pngBytes,
      folderId: folder.id,
      tags: ['nature'],
    });
    const tipItem = await libraryStoreActions.linkBrushTip(
      { source: 'builtin', tipId: 'splatter' },
      'Ink Splatter',
      { folderId: folder.id, tags: ['ink'] }
    );

    const { bytes } = await libraryStoreActions.exportItems([imgItem.id, tipItem.id]);
    // Import into a fresh library store
    const freshBackend = createMemoryLibraryBackend();
    setLibraryStorageBackendForTests(freshBackend);
    libraryStoreActions.resetForTests();
    await libraryStoreActions.load();

    const imported = await libraryStoreActions.importBundleBytes(bytes, 'pack.inklib');
    expect(imported.importedCount).toBe(2);
    expect(useLibraryStore.getState().items).toHaveLength(2);
    // Fresh IDs must be generated (never trusting imported IDs verbatim)
    for (const item of useLibraryStore.getState().items) {
      expect(item.id).not.toBe(imgItem.id);
      expect(item.id).not.toBe(tipItem.id);
    }

    // Untrusted attack 1: SVG XSS & javascript: thumbnails rejected
    expect(sanitizeThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Pjwvc2NyaXB0Pjwvc3ZnPg==')).toBe('');
    expect(sanitizeThumbnailDataUrl('javascript:alert(1)')).toBe('');

    // Untrusted attack 2: PNG IHDR decompression bomb (100000 x 100000) rejected
    const bombPng = encodeRgbaToPngBytes(makeSolidRgba(2, 2, 0, 0, 0, 255), 2, 2);
    new DataView(bombPng.buffer).setUint32(16, 100000, false);
    new DataView(bombPng.buffer).setUint32(20, 100000, false);
    expect(() => inspectImageHeader(bombPng)).toThrow();

    // Untrusted attack 3: Prototype pollution + path traversal IDs + cyclic parentLocalId + unsupported version
    const evilJson = `{
      "format": "${LIBRARY_BUNDLE_FORMAT}",
      "version": 1,
      "folders": [{"id": "../../etc/passwd", "name": "Ok\\u0000Folder", "__proto__": {"polluted": true}}],
      "items": [{
        "meta": {
          "id": "../evil",
          "kind": "layer-template",
          "name": "Cyclic Template",
          "folderId": "../../etc/passwd",
          "tags": ["safe", "__proto__"],
          "favourite": true,
          "thumbnailDataUrl": "data:image/svg+xml;base64,PHN2Zz4="
        },
        "payload": {
          "kind": "layer-template",
          "version": 1,
          "sourceWidth": 100,
          "sourceHeight": 100,
          "layers": [
            {"localId": "a", "parentLocalId": "b", "meta": {"name": "A", "type": "folder", "visible": true, "opacity": 1, "blendMode": "normal", "locked": false}},
            {"localId": "b", "parentLocalId": "a", "meta": {"name": "B", "type": "folder", "visible": true, "opacity": 1, "blendMode": "normal", "locked": false}}
          ]
        }
      }]
    }`;
    const parsedEvil = parseUntrustedLibraryBundle(new TextEncoder().encode(evilJson));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsedEvil.entries).toHaveLength(1);
    expect(parsedEvil.entries[0].meta.id).not.toContain('..');
    expect(parsedEvil.entries[0].meta.thumbnailDataUrl).toBe('');
    const sanitizedTpl = JSON.parse(
      new TextDecoder().decode(parsedEvil.entries[0].payloadBytes!)
    ) as LibraryLayerTemplatePayload;
    // Cycle must be broken so parent chain is acyclic
    const parentById = new Map(sanitizedTpl.layers.map((l) => [l.localId, l.parentLocalId]));
    expect(parentById.get('a') === 'b' && parentById.get('b') === 'a').toBe(false);

    // Untrusted attack 4: Future/unsupported bundle version rejected cleanly
    const badVersion = new TextEncoder().encode(
      JSON.stringify({ format: LIBRARY_BUNDLE_FORMAT, version: 99, folders: [], items: [] })
    );
    expect(() => parseUntrustedLibraryBundle(badVersion)).toThrow();

    // Untrusted attack 5: Gzip zip-bomb exceeding decompressed byte limit aborted cleanly
    const hugeZeros = new Uint8Array(LIBRARY_LIMITS.maxImportFileBytes + 2 * 1024 * 1024);
    const compressedBomb = gzipSync(hugeZeros, { level: 9 });
    expect(compressedBomb.byteLength).toBeLessThan(200 * 1024); // tiny file on disk!
    expect(() => parseUntrustedLibraryBundle(compressedBomb)).toThrow(/limit|large/i);
  });

  it('enforces item count and byte quota limits cleanly without corrupting existing library data', async () => {
    const smallQuotaBackend = createMemoryLibraryBackend({ maxTotalBytes: 64 });
    setLibraryStorageBackendForTests(smallQuotaBackend);
    libraryStoreActions.resetForTests();
    await libraryStoreActions.load();

    const bigPng = encodeRgbaToPngBytes(makeSolidRgba(32, 32, 100, 150, 200, 255), 32, 32);
    expect(bigPng.byteLength).toBeGreaterThan(64);
    await expect(
      libraryStoreActions.addImageBytes({ name: 'Too Big', bytes: bigPng })
    ).rejects.toThrow(/limit|space|quota/i);
    expect(useLibraryStore.getState().items).toHaveLength(0);
    expect(smallQuotaBackend.assets.size).toBe(0);
  });
});

describe('M5b Part 3: Library data safety and strict validation', () => {
  let backend: ReturnType<typeof createMemoryLibraryBackend>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetUserTipsCacheForTests();
    backend = createMemoryLibraryBackend();
    setLibraryStorageBackendForTests(backend);
    libraryStoreActions.resetForTests();
    bridgeMocks.readNativeLayerBoundsRgba.mockResolvedValue(null);
    bridgeMocks.readNativeLayerMaskRgba.mockResolvedValue(null);
    bridgeMocks.libraryInsertLayersAtomic.mockResolvedValue({ id: 'doc-1' });
    bridgeMocks.syncNativeLayers.mockResolvedValue(undefined);
    bridgeMocks.requestNativeThumbnails.mockResolvedValue(undefined);
  });

  afterEach(() => {
    registerLibraryDocumentBridge(null);
    setLibraryStorageBackendForTests(null);
    libraryStoreActions.resetForTests();
  });

  it('3.1: damaged or newer index keeps loaded=false, blocks all writes, never overwrites, and supports backup+reset for corrupt files', async () => {
    // Case A: damaged JSON
    const corruptRaw = '{"version": 1, "items": [CORRUPT';
    backend.indexJson = corruptRaw;
    await libraryStoreActions.load();

    const s1 = useLibraryStore.getState();
    expect(s1.loaded).toBe(false);
    expect(s1.error).toBeTruthy();
    expect((s1 as unknown as { loadFailureKind: string | null }).loadFailureKind).toBe('corrupt');

    // Every write MUST be refused and NEVER overwrite backend.indexJson
    await expect(libraryStoreActions.createFolder('Overwrite Attempt')).rejects.toThrow();
    await expect(
      libraryStoreActions.linkBrushTip({ source: 'builtin', tipId: 'round' }, 'Round')
    ).rejects.toThrow();
    expect(backend.indexJson).toBe(corruptRaw);

    // Retry when still corrupt stays locked
    await (libraryStoreActions as unknown as { retryLoad: () => Promise<void> }).retryLoad();
    expect(useLibraryStore.getState().loaded).toBe(false);
    expect(backend.indexJson).toBe(corruptRaw);

    // Backup and reset keeps the old corrupt content and creates a fresh empty index
    await (
      libraryStoreActions as unknown as { resetCorruptIndexWithBackup: () => Promise<string> }
    ).resetCorruptIndexWithBackup();
    expect((backend as unknown as { corruptBackupJson: string | null }).corruptBackupJson).toBe(
      corruptRaw
    );
    expect(useLibraryStore.getState().loaded).toBe(true);
    expect(useLibraryStore.getState().error).toBeNull();
    const created = await libraryStoreActions.createFolder('Recovered Folder');
    expect(created.name).toBe('Recovered Folder');

    // Case B: newer version index — must block writes AND refuse backup-reset (not corrupt!)
    const futureRaw = JSON.stringify({ version: 99, folders: [], items: [] });
    backend.indexJson = futureRaw;
    libraryStoreActions.resetForTests();
    await libraryStoreActions.load();
    const s2 = useLibraryStore.getState();
    expect(s2.loaded).toBe(false);
    expect((s2 as unknown as { loadFailureKind: string | null }).loadFailureKind).toBe(
      'unsupported-version'
    );
    await expect(libraryStoreActions.createFolder('No Wipe')).rejects.toThrow();
    expect(backend.indexJson).toBe(futureRaw);
  });

  it('3.2: uses shared MAX_CANVAS_DIM (20000) / B4-capable raster limit checked before saving and names offending layer', async () => {
    expect(LIBRARY_LIMITS.maxImageDim).toBe(20000);

    // Over-8192-px-wide B4-scale canvas layer (e.g. 9000x4 pixels) must capture AND pass sanitize cleanly
    const wideLayer: LayerItem = {
      id: 'layer-wide',
      name: 'Wide Page',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    };
    bridgeMocks.readNativeLayerBoundsRgba.mockResolvedValueOnce({
      x: 0,
      y: 0,
      width: 9000,
      height: 4,
      rgba: makeSolidRgba(9000, 4, 20, 40, 60, 255),
    });
    const captured = await captureLayerTemplate({
      docId: 'doc-b4',
      name: 'B4 Sheet',
      sourceLayers: [wideLayer],
      sourceDimensions: { width: 9000, height: 8598 },
    });
    const sanitized = sanitizeLayerTemplatePayload(
      JSON.parse(new TextDecoder().decode(captured.payloadBytes))
    );
    expect(sanitized.sourceWidth).toBe(9000);
    expect(sanitized.layers[0].raster?.width).toBe(9000);

    // Layer whose raster exceeds MAX_CANVAS_DIM must fail BEFORE saving and name the layer
    const hugeLayer: LayerItem = {
      id: 'layer-huge',
      name: 'Giant Sky',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    };
    bridgeMocks.readNativeLayerBoundsRgba.mockResolvedValueOnce({
      x: 0,
      y: 0,
      width: 20001,
      height: 2,
      rgba: makeSolidRgba(20001, 2, 0, 0, 0, 255),
    });
    await expect(
      captureLayerTemplate({
        docId: 'doc-b4',
        name: 'Too Big',
        sourceLayers: [hugeLayer],
        sourceDimensions: { width: 20000, height: 20000 },
      })
    ).rejects.toThrow(/Giant Sky/);
  });

  it('3.3: preserves up to VECTOR_MAX_STROKES (5000) and refuses over-limit vectorStrokes or comicFrames naming the layer', async () => {
    const makeStroke = (i: number) => ({
      id: `s-${i}`,
      layerId: 'vec-1',
      tool: 'pen' as const,
      color: '#112233',
      baseWidth: 4,
      opacity: 1,
      knots: [
        { x: 0, y: 0, pressure: 1, width: 4, timestamp: 1 },
        { x: 10, y: 10, pressure: 1, width: 4, timestamp: 2 },
      ],
      bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    });

    // 4500 strokes (> old 4000 cap, <= 5000 VECTOR_MAX_STROKES) MUST survive sanitize
    const payload4500 = {
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 500,
      sourceHeight: 500,
      layers: [
        {
          localId: 'v0',
          parentLocalId: null,
          meta: {
            name: 'Detailed Lineart',
            type: 'vector',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
            vectorStrokes: Array.from({ length: 4500 }, (_, i) => makeStroke(i)),
          },
        },
      ],
    };
    const ok = sanitizeLayerTemplatePayload(payload4500);
    expect(ok.layers[0].meta.vectorStrokes).toHaveLength(4500);

    // 5001 strokes MUST throw naming the layer instead of dropping silently
    const payload5001 = {
      ...payload4500,
      layers: [
        {
          ...payload4500.layers[0],
          meta: {
            ...payload4500.layers[0].meta,
            name: 'Huge Ink Layer',
            vectorStrokes: Array.from({ length: 5001 }, (_, i) => makeStroke(i)),
          },
        },
      ],
    };
    expect(() => sanitizeLayerTemplatePayload(payload5001)).toThrow(/Huge Ink Layer/);

    // 257 comicFrames MUST throw naming the layer instead of dropping silently
    const makeFrame = (i: number) => ({
      id: `f-${i}`,
      layerId: 'frm-1',
      polygon: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
      borderWidth: 4,
      gutterVertical: 10,
      gutterHorizontal: 10,
      clipChildren: true,
    });
    const payloadFrames257 = {
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 500,
      sourceHeight: 500,
      layers: [
        {
          localId: 'f0',
          parentLocalId: null,
          meta: {
            name: 'Mega Panel Grid',
            type: 'frame-folder',
            visible: true,
            opacity: 1,
            blendMode: 'pass-through',
            locked: false,
            comicFrames: Array.from({ length: 257 }, (_, i) => makeFrame(i)),
          },
        },
      ],
    };
    expect(() => sanitizeLayerTemplatePayload(payloadFrames257)).toThrow(/Mega Panel Grid/);
  });

  it('3.4: Scale to fit scales vector strokes (knots/handles/contours/widths/bounds), text, comic frames, layer styles, and tone', () => {
    const payload: LibraryLayerTemplatePayload = {
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 100,
      sourceHeight: 100,
      layers: [
        {
          localId: 'vec',
          parentLocalId: null,
          meta: {
            name: 'Ink Vector',
            type: 'vector',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
            vectorStrokes: [
              {
                id: 'st-1',
                layerId: 'old-layer',
                tool: 'pen',
                color: '#000000',
                baseWidth: 6,
                opacity: 1,
                knots: [
                  {
                    x: 10,
                    y: 20,
                    pressure: 1,
                    width: 6,
                    timestamp: 1,
                    handleIn: { x: 5, y: 15 },
                    handleOut: { x: 15, y: 25 },
                  },
                  { x: 40, y: 50, pressure: 1, width: 8, timestamp: 2 },
                ],
                contours: [
                  {
                    closed: true,
                    knots: [{ x: 12, y: 14, pressure: 1, width: 4, timestamp: 3 }],
                  },
                ],
                bounds: { minX: 10, minY: 20, maxX: 40, maxY: 50 },
              },
            ],
            styles: {
              stroke: { enabled: true, size: 4, color: '#ffffff', position: 'outside', opacity: 1 },
              dropShadow: {
                enabled: true,
                color: '#000000',
                opacity: 0.5,
                angle: 45,
                distance: 8,
                blur: 6,
                spread: 2,
              },
              outerGlow: { enabled: true, color: '#ffcc00', opacity: 0.7, blur: 10, spread: 4 },
            },
            toneEnabled: true,
            toneOffsetX: 6,
            toneOffsetY: -4,
            toneTextureScale: 100,
          },
        },
        {
          localId: 'txt',
          parentLocalId: null,
          meta: {
            name: 'Speech Text',
            type: 'text',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
            textData: {
              text: 'Hello',
              fontFamily: 'sans-serif',
              fontSize: 20,
              bold: false,
              italic: false,
              align: 'left',
              outline: true,
              outlineColor: '#ffffff',
              outlineWidth: 2,
              color: '#000000',
              x: 10,
              y: 30,
              maxWidth: 80,
              letterSpacing: 2,
            },
          },
        },
        {
          localId: 'frm',
          parentLocalId: null,
          meta: {
            name: 'Panel Frame',
            type: 'frame-folder',
            visible: true,
            opacity: 1,
            blendMode: 'pass-through',
            locked: false,
            comicFrames: [
              {
                id: 'cf-1',
                layerId: 'old-frame',
                polygon: [
                  { x: 10, y: 10 },
                  { x: 90, y: 10 },
                  { x: 90, y: 90 },
                ],
                borderWidth: 3,
                gutterVertical: 10,
                gutterHorizontal: 12,
                clipChildren: true,
              },
            ],
          },
        },
      ],
    };

    const plan = buildTemplateInsertionPlan(
      payload,
      [],
      { width: 200, height: 200 },
      '',
      { scaleToCanvas: true }
    );
    const vecLayer = plan.nextLayers.find((l) => l.name === 'Ink Vector')!;
    const st = vecLayer.vectorStrokes![0];
    expect(st.layerId).toBe(vecLayer.id);
    expect(st.baseWidth).toBeCloseTo(12);
    expect(st.knots[0].x).toBeCloseTo(20);
    expect(st.knots[0].y).toBeCloseTo(40);
    expect(st.knots[0].width).toBeCloseTo(12);
    expect(st.knots[0].handleIn).toEqual({ x: 10, y: 30 });
    expect(st.contours![0].knots[0].x).toBeCloseTo(24);
    expect(st.contours![0].knots[0].width).toBeCloseTo(8);
    expect(st.bounds).toEqual({ minX: 20, minY: 40, maxX: 80, maxY: 100 });
    expect(vecLayer.styles!.stroke!.size).toBeCloseTo(8);
    expect(vecLayer.styles!.dropShadow!.distance).toBeCloseTo(16);
    expect(vecLayer.styles!.dropShadow!.blur).toBeCloseTo(12);
    expect(vecLayer.styles!.dropShadow!.spread).toBe(2); // a percentage
    expect(vecLayer.styles!.outerGlow!.blur).toBeCloseTo(20);
    expect(vecLayer.styles!.outerGlow!.spread).toBe(4);
    expect(vecLayer.toneOffsetX).toBeCloseTo(12);
    expect(vecLayer.toneOffsetY).toBeCloseTo(-8);
    expect(vecLayer.toneTextureScale).toBeCloseTo(200);

    const txtLayer = plan.nextLayers.find((l) => l.name === 'Speech Text')!;
    expect(txtLayer.textData!.x).toBeCloseTo(20);
    expect(txtLayer.textData!.y).toBeCloseTo(60);
    expect(txtLayer.textData!.fontSize).toBe(40);
    expect(txtLayer.textData!.maxWidth).toBe(160);
    expect(txtLayer.textData!.outlineWidth).toBeCloseTo(4);
    expect(txtLayer.textData!.letterSpacing).toBeCloseTo(4);

    const frmLayer = plan.nextLayers.find((l) => l.name === 'Panel Frame')!;
    const cf = frmLayer.comicFrames![0];
    expect(cf.layerId).toBe(frmLayer.id);
    expect(cf.polygon[1]).toEqual({ x: 180, y: 20 });
    expect(cf.borderWidth).toBeCloseTo(6);
    expect(cf.gutterVertical).toBeCloseTo(20);
    expect(cf.gutterHorizontal).toBeCloseTo(24);
  });

  it('3.5: refuses template insert and image placement with "nothing was changed" when native engine returns null', async () => {
    bridgeMocks.libraryInsertLayersAtomic.mockResolvedValue(null);
    const commitSpy = vi.fn();
    const bridge: LibraryDocumentBridge = {
      getActiveDocumentId: () => 'doc-off',
      getDimensions: () => ({ width: 200, height: 200 }),
      getLayers: () => [],
      getSelectedLayerIds: () => [],
      getActiveLayerId: () => '',
      commitLayers: commitSpy,
      setToneSettings: vi.fn(),
      updateLayerThumbnail: vi.fn(),
    };

    const payload: LibraryLayerTemplatePayload = {
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 100,
      sourceHeight: 100,
      layers: [
        {
          localId: 'l0',
          parentLocalId: null,
          meta: {
            name: 'Masked Layer',
            type: 'raster',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
            hasMask: true,
          },
          mask: {
            width: 4,
            height: 4,
            defaultColor: 255,
            maskZlibBase64: bytesToBase64(zlibSync(new Uint8Array(16).fill(128))),
          },
        },
      ],
    };

    await expect(
      insertLayerTemplateIntoDocument('doc-off', payload, bridge)
    ).rejects.toThrow(/nothing was changed/i);
    expect(bridgeMocks.syncNativeLayers).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();

    const png = encodeRgbaToPngBytes(makeSolidRgba(4, 4, 255, 0, 0, 255), 4, 4);
    await expect(
      placeLibraryImageOnLayer(
        'doc-off',
        {
          id: 'img-1',
          kind: 'image',
          name: 'Red Square',
          folderId: null,
          tags: [],
          favourite: false,
          thumbnailDataUrl: '',
          createdAt: 1,
          updatedAt: 1,
          byteSize: png.byteLength,
          assetId: 'ast-1',
          assetExt: 'bin',
          width: 4,
          height: 4,
          mimeType: 'image/png',
        },
        png,
        bridge,
        { decodeRgba: async () => ({ width: 4, height: 4, rgba: makeSolidRgba(4, 4, 255, 0, 0, 255) }) }
      )
    ).rejects.toThrow(/nothing was changed/i);
    expect(bridgeMocks.syncNativeLayers).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
  });

  it('3.6: export enforces import item-count limit and reports every missing asset by name before writing', async () => {
    // Missing asset files reported by name
    const items = [
      {
        id: 'i1',
        kind: 'image' as const,
        name: 'Lost Cloud',
        folderId: null,
        tags: [],
        favourite: false,
        thumbnailDataUrl: '',
        createdAt: 1,
        updatedAt: 1,
        byteSize: 10,
        assetId: 'a1',
        assetExt: 'bin' as const,
      },
      {
        id: 'i2',
        kind: 'layer-template' as const,
        name: 'Missing Tree',
        folderId: null,
        tags: [],
        favourite: false,
        thumbnailDataUrl: '',
        createdAt: 1,
        updatedAt: 1,
        byteSize: 10,
        assetId: 'a2',
        assetExt: 'json' as const,
      },
    ];
    await expect(
      exportLibraryBundle(items, [], async () => null)
    ).rejects.toThrow(/Lost Cloud.*Missing Tree|Missing Tree.*Lost Cloud/);

    // More than maxImportItems (100) refused before writing
    const tooMany = Array.from({ length: LIBRARY_LIMITS.maxImportItems + 1 }, (_, i) => ({
      id: `tip-${i}`,
      kind: 'brush-tip' as const,
      name: `Tip ${i}`,
      folderId: null,
      tags: [],
      favourite: false,
      thumbnailDataUrl: '',
      createdAt: 1,
      updatedAt: 1,
      byteSize: 0,
      tipLink: { source: 'builtin' as const, tipId: 'round' },
    }));
    await expect(
      exportLibraryBundle(tooMany, [], async () => null)
    ).rejects.toThrow(/100|limit|fewer|smaller/i);
  });

  it('3.8: import rolls back store items/folders when index save fails, and rapid index saves execute in strict FIFO order', async () => {
    await libraryStoreActions.load();
    const pngBytes = encodeRgbaToPngBytes(makeSolidRgba(4, 4, 5, 6, 7, 255), 4, 4);
    const seed = await libraryStoreActions.addImageBytes({ name: 'Seed', bytes: pngBytes });
    const { bytes } = await libraryStoreActions.exportItems([seed.id]);

    // Now make saveIndex fail on the next call and attempt import
    const origSave = backend.saveIndex;
    backend.saveIndex = async () => {
      throw new Error('Disk full');
    };
    const countBefore = useLibraryStore.getState().items.length;
    const assetsBefore = backend.assets.size;
    await expect(libraryStoreActions.importBundleBytes(bytes, 'fail.inklib')).rejects.toThrow(
      /Disk full/
    );
    expect(useLibraryStore.getState().items).toHaveLength(countBefore);
    expect(backend.assets.size).toBe(assetsBefore);

    // Queue order test: first write resolves slower than second; final persisted index MUST contain both folders!
    let saveCalls = 0;
    const writes: string[] = [];
    backend.saveIndex = async (json: string) => {
      saveCalls += 1;
      const callNum = saveCalls;
      if (callNum === 1) {
        await new Promise((r) => setTimeout(r, 35));
      } else {
        await new Promise((r) => setTimeout(r, 5));
      }
      writes.push(json);
      await origSave(json);
    };
    const p1 = libraryStoreActions.createFolder('First');
    const p2 = libraryStoreActions.createFolder('Second');
    await Promise.all([p1, p2]);
    const persisted = JSON.parse(backend.indexJson!);
    const folderNames = (persisted.folders as Array<{ name: string }>).map((f) => f.name);
    expect(folderNames).toContain('First');
    expect(folderNames).toContain('Second');
    expect(writes).toHaveLength(2);
  });

  it('3.9: aborts zlib decompression bomb in template raster/mask via bounded streaming inflate', () => {
    // 2x2 expected (16 bytes), but zlib payload inflates to 8 MB of zeroes (tiny compressed!)
    const bombZlib = zlibSync(new Uint8Array(8 * 1024 * 1024), { level: 9 });
    expect(bombZlib.byteLength).toBeLessThan(64 * 1024);
    const bombPayload = {
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 100,
      sourceHeight: 100,
      layers: [
        {
          localId: 'b0',
          parentLocalId: null,
          meta: {
            name: 'Bomb Layer',
            type: 'raster',
            visible: true,
            opacity: 1,
            blendMode: 'normal',
            locked: false,
          },
          raster: {
            x: 0,
            y: 0,
            width: 2,
            height: 2,
            rgbaZlibBase64: bytesToBase64(bombZlib),
          },
        },
      ],
    };
    // Should abort during streaming inflate with size limit error (NOT inflate all 8 MB then mismatch!)
    expect(() => sanitizeLayerTemplatePayload(bombPayload)).toThrow(/limit|exceeds/i);
  });

  it('3.10: strictly validates untrusted adjustmentData, styles, textData, vectorStrokes, and comicFrames', () => {
    const baseLayer = {
      name: 'Hostile',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
    };
    const wrap = (metaPatch: Record<string, unknown>) => ({
      kind: 'layer-template',
      version: LIBRARY_SCHEMA_VERSION,
      sourceWidth: 100,
      sourceHeight: 100,
      layers: [{ localId: 'x', parentLocalId: null, meta: { ...baseLayer, ...metaPatch } }],
    });

    // Malformed adjustmentData (unknown type / non-array gradient stops)
    expect(() =>
      sanitizeLayerTemplatePayload(wrap({ type: 'adjustment', adjustmentData: { type: 'evil-fn' } }))
    ).toThrow();
    expect(() =>
      sanitizeLayerTemplatePayload(
        wrap({ type: 'adjustment', adjustmentData: { type: 'gradient-map', stops: 'not-array' } })
      )
    ).toThrow();

    // Malformed vectorStrokes (missing knots array)
    expect(() =>
      sanitizeLayerTemplatePayload(
        wrap({ type: 'vector', vectorStrokes: [{ id: 'bad', knots: null }] })
      )
    ).toThrow();

    // Malformed comicFrames (polygon with < 3 points)
    expect(() =>
      sanitizeLayerTemplatePayload(
        wrap({ type: 'frame-folder', comicFrames: [{ id: 'bad', polygon: [{ x: 0, y: 0 }] }] })
      )
    ).toThrow();

    // Malformed textData (missing string text or NaN coords)
    expect(() =>
      sanitizeLayerTemplatePayload(
        wrap({ type: 'text', textData: { text: 12345, x: 'bad', y: null } })
      )
    ).toThrow();

    // Malformed styles (non-object stroke or bad color/NaN size gets safely rejected or strictly sanitized)
    expect(() =>
      sanitizeLayerTemplatePayload(wrap({ styles: { stroke: 'not-an-object' } }))
    ).toThrow();
  });
});
