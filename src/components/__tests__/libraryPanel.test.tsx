import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META } from '../../types/workspace';
import {
  WORKSPACE_STORAGE_KEY,
  findPanelLocation,
  getPresetLayout,
  loadWorkspaceState,
} from '../../utils/workspacePresets';
import { encodeRgbaToPngBytes } from '../../utils/abrPng';
import { addUserTip, resetUserTipsCacheForTests } from '../../utils/brushTipLibrary';
import { uiStoreActions } from '../../stores/useUiStore';
import { useToolStore } from '../../stores/useToolStore';
import { ES_WORKSPACE } from '../../i18n/es/workspace';
import { JA_WORKSPACE } from '../../i18n/ja/workspace';

const bridgeMocks = vi.hoisted(() => ({
  readNativeLayerBoundsRgba: vi.fn(),
  readNativeLayerMaskRgba: vi.fn(),
  libraryInsertLayersAtomic: vi.fn(),
  syncNativeLayers: vi.fn(),
  requestNativeThumbnails: vi.fn(),
}));

const toneMocks = vi.hoisted(() => ({
  importToneTextureFile: vi.fn(),
  ensureToneTextureRegistered: vi.fn(async () => true),
}));

vi.mock('../../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/nativeEngineBridge')>();
  return {
    ...actual,
    readNativeLayerBoundsRgba: bridgeMocks.readNativeLayerBoundsRgba,
    readNativeLayerMaskRgba: bridgeMocks.readNativeLayerMaskRgba,
    libraryInsertLayersAtomic: bridgeMocks.libraryInsertLayersAtomic,
    syncNativeLayers: bridgeMocks.syncNativeLayers,
    requestNativeThumbnails: bridgeMocks.requestNativeThumbnails,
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
  bytesToBase64,
  createMemoryLibraryBackend,
  setLibraryStorageBackendForTests,
} from '../../utils/libraryStorage';
import { registerLibraryDocumentBridge } from '../../utils/libraryDocumentBridge';
import { libraryStoreActions, useLibraryStore } from '../../stores/useLibraryStore';
import { LibraryPanel } from '../LibraryPanel';

// Minimal DOM shim matching secondView.test.tsx (Vitest runs in node environment)
class MiniNode {
  nodeType = 1;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDoc;
  constructor(ownerDocument: MiniDoc) {
    this.ownerDocument = ownerDocument;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  appendChild<T extends MiniNode>(c: T): T {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore<T extends MiniNode>(c: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = this.childNodes.indexOf(ref);
    c.parentNode = this;
    if (i < 0) this.childNodes.push(c);
    else this.childNodes.splice(i, 0, c);
    return c;
  }
  removeChild<T extends MiniNode>(c: T): T {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new MiniText(this.ownerDocument, v));
  }
}
class MiniText extends MiniNode {
  override nodeType = 3;
  nodeValue: string;
  constructor(doc: MiniDoc, text: string) { super(doc); this.nodeValue = text; }
  get data() { return this.nodeValue; }
  set data(v: string) { this.nodeValue = v; }
  override get textContent() { return this.nodeValue; }
  override set textContent(v: string) { this.nodeValue = v; }
}
class MiniEl extends MiniNode {
  tagName: string;
  nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  checked = false;
  disabled = false;
  type = '';
  listeners = new Map<string, Set<(e: any) => void>>();
  constructor(doc: MiniDoc, tag: string) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
  }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', String(v)); }
  get options(): MiniEl[] {
    return this.childNodes.filter((c): c is MiniEl => c instanceof MiniEl && c.tagName === 'OPTION');
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'disabled') this.disabled = true;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  addEventListener(type: string, fn: (e: any) => void) {
    let s = this.listeners.get(type);
    if (!s) { s = new Set(); this.listeners.set(type, s); }
    s.add(fn);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: any): boolean {
    ev.target ??= this;
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniEl) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(ev.type) ?? []) fn(ev);
      }
      cur = cur.parentNode;
    }
    return true;
  }
  click() {
    this.dispatchEvent({ type: 'click', bubbles: true, preventDefault() {}, stopPropagation() {} });
  }
  findAll(pred: (el: MiniEl) => boolean, out: MiniEl[] = []): MiniEl[] {
    if (pred(this)) out.push(this);
    for (const c of this.childNodes) if (c instanceof MiniEl) c.findAll(pred, out);
    return out;
  }
  findByTestId(id: string): MiniEl | null {
    return this.findAll((e) => e.getAttribute('data-testid') === id)[0] ?? null;
  }
}
class MiniIFrameEl extends MiniEl {}
class MiniDoc {
  nodeType = 9;
  defaultView: any;
  body: MiniEl;
  documentElement: MiniEl;
  activeElement: MiniEl | null = null;
  constructor(win: any) {
    this.defaultView = win;
    this.documentElement = new MiniEl(this, 'html');
    this.body = new MiniEl(this, 'body');
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) { return new MiniEl(this, tag); }
  createElementNS(_ns: string, tag: string) { return new MiniEl(this, tag); }
  createTextNode(text: string) { return new MiniText(this, text); }
  addEventListener() {}
  removeEventListener() {}
}

function getReactProps(el: MiniEl | null): Record<string, any> {
  if (!el) return {};
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as any)[key] as Record<string, any>) : {};
}

function invokeReactProp(el: MiniEl | null, propName: string, ...args: unknown[]): unknown {
  const fn = getReactProps(el)[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Missing React prop ${propName}`);
  }
  return fn(...args);
}

describe('LibraryPanel workspace registration and UI interactions', () => {
  let prevDocument: unknown;
  let prevWindow: unknown;
  let prevHtmlEl: unknown;
  let prevIFrameEl: unknown;
  let prevActEnv: unknown;
  let prevLocalStorage: unknown;
  let root: Root | null = null;
  let container: MiniEl | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    prevDocument = (globalThis as any).document;
    prevWindow = (globalThis as any).window;
    prevHtmlEl = (globalThis as any).HTMLElement;
    prevIFrameEl = (globalThis as any).HTMLIFrameElement;
    prevActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    prevLocalStorage = (globalThis as any).localStorage;

    const ls = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, String(v)); },
      removeItem: (k: string) => { ls.delete(k); },
      clear: () => { ls.clear(); },
      get length() { return ls.size; },
      key: (i: number) => [...ls.keys()][i] ?? null,
    };
    resetUserTipsCacheForTests();

    const win: any = {
      addEventListener() {},
      removeEventListener() {},
      navigator: { userAgent: 'vitest' },
      HTMLElement: MiniEl,
      HTMLIFrameElement: MiniIFrameEl,
      Node: MiniNode,
    };
    const doc = new MiniDoc(win);
    win.document = doc;
    (globalThis as any).window = win;
    (globalThis as any).document = doc;
    (globalThis as any).HTMLElement = MiniEl;
    (globalThis as any).HTMLIFrameElement = MiniIFrameEl;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    container = doc.createElement('div');
    doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    setLibraryStorageBackendForTests(createMemoryLibraryBackend());
    libraryStoreActions.resetForTests();
    bridgeMocks.libraryInsertLayersAtomic.mockResolvedValue({ layers: [] });
    bridgeMocks.requestNativeThumbnails.mockResolvedValue(undefined);
    toneMocks.importToneTextureFile.mockResolvedValue({
      id: 'user:11223344aabbccdd',
      name: 'Tile',
      width: 8,
      height: 8,
      seamless: true,
      flatten: false,
      thumbnail: 'data:image/png;base64,AA==',
      addedAt: 1,
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    registerLibraryDocumentBridge(null);
    setLibraryStorageBackendForTests(null);
    (globalThis as any).document = prevDocument;
    (globalThis as any).window = prevWindow;
    (globalThis as any).HTMLElement = prevHtmlEl;
    (globalThis as any).HTMLIFrameElement = prevIFrameEl;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    (globalThis as any).localStorage = prevLocalStorage;
  });

  it('registers library in ALL_DOCK_PANEL_IDS, DOCK_PANEL_META, all workspace presets, and legacy layout migration', () => {
    expect(ALL_DOCK_PANEL_IDS).toContain('library');
    expect(DOCK_PANEL_META.library.title).toBe('Library');
    const presetIds = [
      'aniframe-desk',
      'default-illustration',
      'manga-studio',
      'minimalist-tablet',
      'photoshop-studio',
      'clip-studio',
    ] as const;
    for (const presetId of presetIds) {
      expect(findPanelLocation(getPresetLayout(presetId), 'library'), presetId).not.toBeNull();
    }

    const legacy = loadWorkspaceState();
    const strippedLayout = structuredClone(legacy.layout);
    for (const col of [...strippedLayout.leftDocks, ...strippedLayout.rightDocks]) {
      for (const g of col.groups) {
        g.panelIds = g.panelIds.filter((p) => p !== 'library');
      }
    }
    localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify({
        ...legacy,
        layout: strippedLayout,
        migratedPanels: ['info', 'studio-3d', 'second-view'],
      })
    );
    const migrated = loadWorkspaceState();
    expect(findPanelLocation(migrated.layout, 'library')).not.toBeNull();
    expect(migrated.migratedPanels).toContain('library');
  });

  it('asks for confirmation before deleting an item and allows session undo in the panel', async () => {
    await libraryStoreActions.load();
    const item = await libraryStoreActions.linkBrushTip(
      { source: 'builtin', tipId: 'chalk' },
      'Chalk Link'
    );

    const confirmSpy = vi.spyOn(uiStoreActions, 'confirmDialog');

    await act(async () => {
      root!.render(<LibraryPanel />);
    });

    // 1. User clicks Delete and cancels → item stays
    confirmSpy.mockResolvedValueOnce(false);
    const delBtn = container!.findByTestId(`library-delete-${item.id}`)!;
    expect(delBtn).not.toBeNull();
    await act(async () => {
      delBtn.click();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(useLibraryStore.getState().items).toHaveLength(1);

    // 2. User clicks Delete and confirms → item deleted & Undo banner shown
    confirmSpy.mockResolvedValueOnce(true);
    await act(async () => {
      container!.findByTestId(`library-delete-${item.id}`)!.click();
    });
    expect(useLibraryStore.getState().items).toHaveLength(0);
    const undoBtn = container!.findByTestId('library-undo-delete');
    expect(undoBtn).not.toBeNull();

    // 3. Clicking Undo restores the deleted item!
    await act(async () => {
      undoBtn!.click();
    });
    expect(useLibraryStore.getState().items).toHaveLength(1);
    expect(useLibraryStore.getState().items[0].name).toBe('Chalk Link');
    confirmSpy.mockRestore();
  });

  it('applies linked brush tips and places/fills images from the panel UI', async () => {
    await libraryStoreActions.load();
    const tipPng = encodeRgbaToPngBytes(new Uint8ClampedArray(8 * 8 * 4).fill(255), 8, 8);
    const tipDataUrl = `data:image/png;base64,${bytesToBase64(tipPng)}`;
    const userTip = addUserTip({ name: 'Ink Nib', dataUrl: tipDataUrl, source: 'import' })!;
    const tipItem = await libraryStoreActions.linkBrushTip(
      { source: 'user', tipId: userTip.id },
      'Ink Nib'
    );
    const pngBytes = encodeRgbaToPngBytes(new Uint8ClampedArray(8 * 8 * 4).fill(200), 8, 8);
    const imgItem = await libraryStoreActions.addImageBytes({
      name: 'Stone Texture',
      bytes: pngBytes,
    });

    const toneCalls: unknown[] = [];
    registerLibraryDocumentBridge({
      getActiveDocumentId: () => 'doc-1',
      getDimensions: () => ({ width: 800, height: 600, dpi: 300 }),
      getLayers: () => [
        {
          id: 'l-1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
        },
      ],
      getActiveLayerId: () => 'l-1',
      getSelectedLayerIds: () => ['l-1'],
      commitLayers: vi.fn(),
      updateLayerThumbnail: vi.fn(),
      setToneSettings: (_id, patch) => toneCalls.push(patch),
    });

    await act(async () => {
      root!.render(<LibraryPanel />);
    });

    // Apply brush tip link
    const useTipBtn = container!.findByTestId(`library-apply-tip-${tipItem.id}`)!;
    expect(useTipBtn).not.toBeNull();
    await act(async () => {
      useTipBtn.click();
    });
    expect(useToolStore.getState().brushSettings.customTipDataUrl).toBe(tipDataUrl);

    // Apply image as repeating fill texture
    const fillTexBtn = container!.findByTestId(`library-fill-texture-${imgItem.id}`)!;
    expect(fillTexBtn).not.toBeNull();
    await act(async () => {
      fillTexBtn.click();
    });
    expect(toneMocks.importToneTextureFile).toHaveBeenCalledTimes(1);
    expect(toneCalls).toHaveLength(1);
  });

  it('saves selected layers as a template and inserts unscaled by default or scaled when Scale to fit is checked', async () => {
    await libraryStoreActions.load();
    bridgeMocks.readNativeLayerBoundsRgba.mockResolvedValue({
      x: 10,
      y: 20,
      width: 10,
      height: 10,
      rgba: new Uint8ClampedArray(new ArrayBuffer(10 * 10 * 4)).fill(180),
    });
    bridgeMocks.readNativeLayerMaskRgba.mockResolvedValue(null);

    let targetDims = { width: 400, height: 400, dpi: 300 };
    registerLibraryDocumentBridge({
      getActiveDocumentId: () => 'doc-1',
      getDimensions: () => targetDims,
      getLayers: () => [
        {
          id: 'pic-1',
          name: 'Photo Reference',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          isPicture: true,
        },
      ],
      getActiveLayerId: () => 'pic-1',
      getSelectedLayerIds: () => ['pic-1'],
      commitLayers: vi.fn(),
      updateLayerThumbnail: vi.fn(),
      setToneSettings: vi.fn(),
    });

    await act(async () => {
      root!.render(<LibraryPanel />);
    });

    // Save selected picture layer as template
    await act(async () => {
      container!.findByTestId('library-save-template')!.click();
    });
    const saved = useLibraryStore.getState().items[0];
    expect(saved.kind).toBe('layer-template');
    expect(saved.containsPicture).toBe(true);

    // Insert into a 2x bigger canvas with Scale to fit OFF → stays 10x10
    targetDims = { width: 800, height: 800, dpi: 300 };
    await act(async () => {
      container!.findByTestId(`library-insert-template-${saved.id}`)!.click();
    });
    expect(bridgeMocks.libraryInsertLayersAtomic).toHaveBeenCalledTimes(1);
    const firstOpts = bridgeMocks.libraryInsertLayersAtomic.mock.calls[0][3] as {
      replacements: Array<{ width: number; height: number }>;
    };
    expect(firstOpts.replacements[0].width).toBe(10);
    expect(firstOpts.replacements[0].height).toBe(10);
  });

  // =========================================================================
  // M5b Part 3.1 + 3.7 + Part 4: Panel safety, accessibility, rename, empty states, i18n
  // =========================================================================

  it('3.1 UI: shows load error + Try again + Start fresh index for corrupt index, and hides reset for newer-version index', async () => {
    const corruptBackend = createMemoryLibraryBackend({ initialIndexJson: '{corrupted' });
    setLibraryStorageBackendForTests(corruptBackend);
    libraryStoreActions.resetForTests();

    await act(async () => {
      root!.render(<LibraryPanel />);
    });
    await act(async () => {
      await libraryStoreActions.load();
      await Promise.resolve();
    });

    expect(container!.findByTestId('library-load-error')).not.toBeNull();
    expect(container!.findByTestId('library-retry-load')).not.toBeNull();
    expect(container!.findByTestId('library-reset-corrupt')).not.toBeNull();
    expect(container!.findByTestId('library-save-template')!.disabled).toBe(true);

    // Confirm Start fresh index preserves backup and recovers
    const confirmSpy = vi.spyOn(uiStoreActions, 'confirmDialog').mockResolvedValueOnce(true);
    await act(async () => {
      container!.findByTestId('library-reset-corrupt')!.click();
    });
    expect(corruptBackend.corruptBackupJson).toBe('{corrupted');
    expect(useLibraryStore.getState().loaded).toBe(true);
    expect(container!.findByTestId('library-load-error')).toBeNull();
    confirmSpy.mockRestore();

    // Newer schema version: shows Retry, NEVER offers Start fresh index
    const newerBackend = createMemoryLibraryBackend({
      initialIndexJson: JSON.stringify({ version: 99, folders: [], items: [] }),
    });
    setLibraryStorageBackendForTests(newerBackend);
    libraryStoreActions.resetForTests();
    await act(async () => {
      await libraryStoreActions.load();
    });
    expect(container!.findByTestId('library-load-error')).not.toBeNull();
    expect(container!.findByTestId('library-retry-load')).not.toBeNull();
    expect(container!.findByTestId('library-reset-corrupt')).toBeNull();
  });

  it('3.7 UI: shows import warnings in the panel when a bundle skips items', async () => {
    await libraryStoreActions.load();
    await act(async () => {
      root!.render(<LibraryPanel />);
    });

    const bundle = {
      format: 'aniframe-library',
      version: 1,
      folders: [],
      items: [
        {
          meta: {
            id: 'ok-1',
            kind: 'brush-tip',
            name: 'Valid Tip',
            folderId: null,
            tags: [],
            favourite: false,
            thumbnailDataUrl: '',
            createdAt: 1,
            updatedAt: 1,
            byteSize: 0,
            tipLink: { source: 'builtin', tipId: 'chalk' },
          },
        },
        {
          meta: {
            id: 'bad-1',
            kind: 'brush-tip',
            name: 'Broken Tip',
            folderId: null,
            tags: [],
            favourite: false,
            thumbnailDataUrl: '',
            createdAt: 1,
            updatedAt: 1,
            byteSize: 0,
            tipLink: { source: 'builtin', tipId: '../escape' },
          },
        },
      ],
    };
    const raw = new TextEncoder().encode(JSON.stringify(bundle));
    const fakeFile = {
      name: 'mixed.inklib',
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    };
    const fileInput = container!.findAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('accept')?.includes('inklib') === true
    )[0];
    expect(fileInput).toBeDefined();

    await act(async () => {
      invokeReactProp(fileInput, 'onChange', { target: { files: [fakeFile], value: '' } });
      await Promise.resolve();
      await Promise.resolve();
    });

    const banner = container!.findByTestId('library-import-warnings');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Broken Tip');
  });

  it('4: enforces >= 10px text, >= 24x24px interactive targets, aria-pressed on toggles/tabs, rename UI, and distinct empty states', async () => {
    await libraryStoreActions.load();
    await act(async () => {
      root!.render(<LibraryPanel />);
    });

    // Empty library state (no items saved yet)
    expect(container!.findByTestId('library-empty-unpopulated')).not.toBeNull();
    expect(container!.findByTestId('library-empty-filtered')).toBeNull();

    // Add folder + item
    let folder!: { id: string; name: string };
    let item!: { id: string; name: string };
    await act(async () => {
      folder = await libraryStoreActions.createFolder('Old Folder');
      item = await libraryStoreActions.linkBrushTip(
        { source: 'builtin', tipId: 'chalk' },
        'Old Tip',
        { folderId: folder.id, tags: ['ink'] }
      );
    });

    // Rename item via panel UI
    const renameItemBtn = container!.findByTestId(`library-rename-item-${item.id}`);
    expect(renameItemBtn).not.toBeNull();
    await act(async () => {
      renameItemBtn!.click();
    });
    const itemInput = container!.findByTestId(`library-rename-item-input-${item.id}`);
    expect(itemInput).not.toBeNull();
    await act(async () => {
      invokeReactProp(itemInput, 'onChange', { target: { value: 'Renamed Tip' } });
    });
    await act(async () => {
      container!.findByTestId(`library-rename-item-save-${item.id}`)!.click();
    });
    expect(useLibraryStore.getState().items[0].name).toBe('Renamed Tip');

    // Select folder and rename folder via panel UI
    await act(async () => {
      container!.findByTestId(`library-folder-${folder.id}`)!.click();
    });
    const renameFolderBtn = container!.findByTestId(`library-rename-folder-${folder.id}`);
    expect(renameFolderBtn).not.toBeNull();
    await act(async () => {
      renameFolderBtn!.click();
    });
    const folderInput = container!.findByTestId('library-rename-folder-input');
    expect(folderInput).not.toBeNull();
    await act(async () => {
      invokeReactProp(folderInput, 'onChange', { target: { value: 'Renamed Folder' } });
    });
    await act(async () => {
      container!.findByTestId('library-rename-folder-save')!.click();
    });
    expect(useLibraryStore.getState().folders[0].name).toBe('Renamed Folder');

    // Check aria-pressed on toggles & tabs
    expect(container!.findByTestId('library-favourites-filter')!.getAttribute('aria-pressed')).toBe('false');
    expect(container!.findByTestId('library-tab-all')!.getAttribute('aria-pressed')).toBe('true');
    expect(container!.findByTestId('library-tab-image')!.getAttribute('aria-pressed')).toBe('false');
    expect(container!.findByTestId('library-link-tip-toggle')!.getAttribute('aria-pressed')).toBe('false');
    expect(container!.findByTestId(`library-folder-${folder.id}`)!.getAttribute('aria-pressed')).toBe('true');
    expect(container!.findByTestId(`library-fav-${item.id}`)!.getAttribute('aria-pressed')).toBe('false');

    // Check NO text under 10px anywhere in rendered panel
    const allEls = container!.findAll(() => true);
    for (const el of allEls) {
      expect(el.className).not.toMatch(/text-\[[0-9]px\]/);
    }

    // Check NO button or select uses h-5 or w-5 (sub-24px targets)
    const interactive = container!.findAll(
      (el) => el.tagName === 'BUTTON' || el.tagName === 'SELECT'
    );
    expect(interactive.length).toBeGreaterThan(5);
    for (const el of interactive) {
      expect(el.className, `Target too small: ${el.className}`).not.toMatch(/\b(h-5|w-5|h-4|w-4)\b/);
      expect(el.className, `Target missing >=24px height: ${el.className}`).toMatch(
        /\b(h-6|min-h-6|h-7|h-8)\b/
      );
    }

    // Empty filter state (items exist, but filter matches none)
    await act(async () => {
      libraryStoreActions.setFilter({ searchQuery: 'does-not-exist-xyz' });
    });
    expect(container!.findByTestId('library-empty-filtered')).not.toBeNull();
    expect(container!.findByTestId('library-empty-unpopulated')).toBeNull();
    await act(async () => {
      container!.findByTestId('library-clear-filters')!.click();
    });
    expect(useLibraryStore.getState().filters.searchQuery).toBe('');
  });

  it('4 i18n: provides Spanish and Japanese translations for library error and panel strings', () => {
    const requiredKeys = [
      'The library index file is damaged and could not be read. Your existing files were left untouched.',
      'This library was saved by a newer version of Aniframe (format v{version}). Update Aniframe to open it; your files were left untouched.',
      'Library could not be loaded, so saving is paused to protect your files. Try again or start a fresh index.',
      'Try again',
      'Start fresh index',
      'The native drawing engine is not ready. Nothing was changed.',
      'Could not export because data files are missing for: {names}. Nothing was exported.',
      'Cannot export {count} items at once (limit {max}). Filter by folder or tag to export smaller sets.',
      'Export exceeds the {max} MB bundle limit. Export fewer items at once.',
      'Layer "{name}" has {count} vector strokes (limit {max}). Split it across layers before saving.',
      'Layer "{name}" has {count} comic frames (limit {max}). Split it across layers before saving.',
      'Layer "{name}" ({w}×{h}) exceeds the library raster size limit (max {maxDim} px side, {maxMp} MP). Trim or split it before saving.',
      'Your library is empty.',
      'Clear filters',
      'Rename item',
      'Rename folder',
      'Import warnings',
    ];
    for (const key of requiredKeys) {
      expect(ES_WORKSPACE[key], `Missing ES translation for: ${key}`).toBeTruthy();
      expect(JA_WORKSPACE[key], `Missing JA translation for: ${key}`).toBeTruthy();
    }
  });
});
