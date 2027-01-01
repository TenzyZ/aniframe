import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasDimensions, LayerItem } from '../../../types/editor';

const mocks = vi.hoisted(() => ({
  isNativeCanvasActive: vi.fn(() => true),
  nativeSelectRect: vi.fn(),
  nativeSelectLasso: vi.fn(),
  nativeSelectMagicWand: vi.fn(),
  nativeSelectionGetState: vi.fn(),
  nativeDeselect: vi.fn(),
  nativeFloodFillDoc: vi.fn(),
  nativeEncloseFillDoc: vi.fn(),
  nativePaintUnfilledDoc: vi.fn(),
  nativeLassoFillDoc: vi.fn(),
}));

vi.mock('../../../utils/nativeEngineBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/nativeEngineBridge')>();
  return {
    ...actual,
    isNativeCanvasActive: mocks.isNativeCanvasActive,
    nativeSelectRect: mocks.nativeSelectRect,
    nativeSelectLasso: mocks.nativeSelectLasso,
    nativeSelectMagicWand: mocks.nativeSelectMagicWand,
    nativeSelectionGetState: mocks.nativeSelectionGetState,
    nativeDeselect: mocks.nativeDeselect,
    nativeFloodFillDoc: mocks.nativeFloodFillDoc,
    nativeEncloseFillDoc: mocks.nativeEncloseFillDoc,
    nativePaintUnfilledDoc: mocks.nativePaintUnfilledDoc,
    nativeLassoFillDoc: mocks.nativeLassoFillDoc,
    subscribeNativeSelectionChanged: vi.fn(() => () => {}),
  };
});

import { useSelectionTools } from '../useSelectionTools';
import { useShapeAndFillTools } from '../useShapeAndFillTools';
import { SelectionOverlay } from '../../../components/SelectionOverlay';
import { ToolOptionsBar } from '../../../components/ToolOptionsBar';
import { ToolPropertyInspector } from '../../../components/ToolPropertyInspector';
import { toolStoreActions, useToolStore } from '../../../stores/useToolStore';

const NO_REF_MSG =
  'No Reference layer is visible. Mark your line layer as Reference, or choose All layers.';

const DIMENSIONS: CanvasDimensions = { width: 400, height: 400, dpi: 300 };

const BASE_LAYER: LayerItem = {
  id: 'flats',
  name: 'Flats',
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
};

class MiniElement extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: any;
  parentNode: any = null;
  childNodes: any[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  capturedPointerIds = new Set<number>();

  constructor(tag: string, doc?: any) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc ?? null;
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  appendChild(c: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }

  removeChild(c: any) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }

  insertBefore(c: any, ref: any) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i >= 0) this.childNodes.splice(i, 0, c);
    else this.childNodes.push(c);
    return c;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
  }

  setPointerCapture(id: number) {
    this.capturedPointerIds.add(id);
  }

  hasPointerCapture(id: number) {
    return this.capturedPointerIds.has(id);
  }

  releasePointerCapture(id: number) {
    this.capturedPointerIds.delete(id);
  }
}

function installMiniDom() {
  const prev = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  const doc: any = new MiniElement('#document');
  doc.nodeType = 9;
  doc.activeElement = null;
  doc.hidden = false;
  doc.createElement = (tag: string) => new MiniElement(tag, doc);
  doc.createElementNS = (_ns: string, tag: string) => new MiniElement(tag, doc);
  doc.createTextNode = (txt: string) => ({
    nodeType: 3,
    nodeName: '#text',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.createComment = (txt: string) => ({
    nodeType: 8,
    nodeName: '#comment',
    nodeValue: txt,
    ownerDocument: doc,
    parentNode: null,
  });
  doc.documentElement = new MiniElement('HTML', doc);
  doc.body = new MiniElement('BODY', doc);
  doc.documentElement.appendChild(doc.body);

  const win: any = new EventTarget();
  win.document = doc;
  win.devicePixelRatio = 1;
  doc.defaultView = win;
  class IFrameShim extends MiniElement {}
  win.HTMLElement = MiniElement;
  win.HTMLIFrameElement = IFrameShim;
  win.Element = MiniElement;
  win.Node = MiniElement;

  const container = new MiniElement('DIV', doc);
  doc.body.appendChild(container);

  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).HTMLElement = MiniElement;
  (globalThis as any).HTMLIFrameElement = IFrameShim;
  (globalThis as any).Element = MiniElement;
  (globalThis as any).Node = MiniElement;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    win,
    doc,
    container,
    restore() {
      (globalThis as any).window = prev.window;
      (globalThis as any).document = prev.document;
      (globalThis as any).HTMLElement = prev.HTMLElement;
      (globalThis as any).HTMLIFrameElement = prev.HTMLIFrameElement;
      (globalThis as any).Element = prev.Element;
      (globalThis as any).Node = prev.Node;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

function makePointerEvent(
  target: any,
  opts: { shiftKey?: boolean; altKey?: boolean; detail?: number; pointerId?: number } = {}
) {
  return {
    pointerId: opts.pointerId ?? 1,
    button: 0,
    shiftKey: Boolean(opts.shiftKey),
    altKey: Boolean(opts.altKey),
    detail: opts.detail ?? 1,
    currentTarget: target,
    target,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as React.PointerEvent<HTMLElement>;
}

function dispatchKey(win: EventTarget, key: string) {
  const ev = new Event('keydown', { bubbles: true, cancelable: true }) as Event & { key: string };
  Object.defineProperty(ev, 'key', { value: key });
  win.dispatchEvent(ev);
}

describe('M2 Desktop: unified boundary errors, Wand/Fill controls, and Ellipse/Polyline selections', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    dom = installMiniDom();
    mocks.isNativeCanvasActive.mockReturnValue(true);
    mocks.nativeSelectLasso.mockResolvedValue({
      active: true,
      bounds: { x: 10, y: 10, width: 100, height: 100 },
      version: 1,
    });
    mocks.nativeSelectMagicWand.mockResolvedValue({
      active: true,
      bounds: { x: 20, y: 20, width: 50, height: 50 },
      version: 2,
    });
    mocks.nativeSelectionGetState.mockResolvedValue({
      active: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      version: 0,
    });
    mocks.nativeDeselect.mockResolvedValue({
      active: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      version: 0,
    });
    mocks.nativeFloodFillDoc.mockResolvedValue({
      modified: true,
      layerId: 'flats',
      dirtyRect: { x: 0, y: 0, width: 10, height: 10 },
      filledPixels: 100,
    });
    mocks.nativeEncloseFillDoc.mockResolvedValue({
      modified: true,
      layerId: 'flats',
      dirtyRect: { x: 0, y: 0, width: 10, height: 10 },
      filledPixels: 100,
    });
    mocks.nativePaintUnfilledDoc.mockResolvedValue({
      modified: true,
      layerId: 'flats',
      dirtyRect: { x: 0, y: 0, width: 10, height: 10 },
      filledPixels: 100,
    });
    toolStoreActions.updateWandSettings({
      tolerance: 32,
      contiguous: true,
      antiAlias: true,
      referMode: 'active',
    });
    toolStoreActions.updateFillSettings({
      method: 'refer-all',
      tolerance: 32,
      closeGap: 0,
      areaScale: 0,
      smartReferMode: 'refer-reference',
      smartCloseGap: 10,
      smartAreaScale: 1,
      brushSize: 24,
    });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom.restore();
  });

  it('keeps Wand Close Gap and Area Scaling defaulted off (0) and forwards them plus Selected layers source', async () => {
    const initial = useToolStore.getState().wandSettings as unknown as Record<string, unknown>;
    expect(initial.closeGap).toBe(0);
    expect(initial.areaScale).toBe(0);

    const showToast = vi.fn();
    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['ink-folder', 'extra-lines'],
        dimensions: DIMENSIONS,
        colorMode: 'color',
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        showToast,
      });
      return null;
    }
    root = createRoot(dom.container as any);
    act(() => {
      root!.render(<Harness />);
    });

    toolStoreActions.selectTool('select-wand');
    toolStoreActions.updateWandSettings({
      referMode: 'selected' as any,
      closeGap: 6,
      areaScale: 2,
    } as any);

    const target = dom.doc.createElement('div');
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 50, y: 60 });
      await Promise.resolve();
    });

    expect(mocks.nativeSelectMagicWand).toHaveBeenCalledWith(
      expect.objectContaining({
        x: 50,
        y: 60,
        referMode: 'selected',
        closeGap: 6,
        areaScale: 2,
        selectedLayerIds: ['ink-folder', 'extra-lines'],
      })
    );
  });

  it('shows the exact desktop Reference-layer message on Wand, Bucket, Enclose, and Paint Unfilled when no Reference layer is visible', async () => {
    const showToast = vi.fn();
    mocks.nativeSelectMagicWand.mockRejectedValue(new Error(NO_REF_MSG));
    mocks.nativeFloodFillDoc.mockRejectedValue(new Error(NO_REF_MSG));
    mocks.nativeEncloseFillDoc.mockRejectedValue(new Error(NO_REF_MSG));
    mocks.nativePaintUnfilledDoc.mockRejectedValue(new Error(NO_REF_MSG));

    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    let fillApi: ReturnType<typeof useShapeAndFillTools> | null = null;
    let moveIdx = 0;
    const encPts = [
      { x: 100, y: 10 },
      { x: 100, y: 100 },
      { x: 10, y: 100 },
    ];
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['flats'],
        dimensions: DIMENSIONS,
        colorMode: 'color',
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        showToast,
      });
      fillApi = useShapeAndFillTools({
        dimensions: DIMENSIONS,
        colorMode: 'color',
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['flats'],
        selection: null,
        isLayerEffectivelyVisible: () => true,
        getEffectiveOpacity: () => 1,
        getCanvasCoords: () => encPts[Math.min(moveIdx++, encPts.length - 1)],
        setActiveLayerId: () => {},
        upsertTextLayer: () => BASE_LAYER,
        createFrameFolder: () => ({ folder: BASE_LAYER, childLayer: null, layerTreeDelta: {} as any }),
        divideFrameFolder: () => ({ divided: false }),
        deleteLayer: () => {},
        pushHistoryStep: () => {},
        updateLayerThumbnail: () => {},
        showToast,
      });
      return null;
    }

    root = createRoot(dom.container as any);
    act(() => {
      root!.render(<Harness />);
    });

    const target = dom.doc.createElement('div');

    // 1. Magic Wand
    toolStoreActions.selectTool('select-wand');
    toolStoreActions.updateWandSettings({ referMode: 'reference' });
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 50, y: 60 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(showToast).toHaveBeenLastCalledWith(NO_REF_MSG);

    // 2. Bucket Fill
    showToast.mockClear();
    toolStoreActions.selectTool('fill');
    toolStoreActions.updateFillSettings({ method: 'refer-reference' });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 50, y: 60 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(showToast).toHaveBeenLastCalledWith(NO_REF_MSG);

    // 3. Enclose & Fill
    showToast.mockClear();
    toolStoreActions.updateFillSettings({
      method: 'enclose-and-fill',
      smartReferMode: 'refer-reference',
    });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 10, y: 10 });
      fillApi!.handleShapeFillPointerMove(makePointerEvent(target));
      fillApi!.handleShapeFillPointerMove(makePointerEvent(target));
      fillApi!.handleShapeFillPointerUp(makePointerEvent(target), { x: 10, y: 100 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(showToast).toHaveBeenLastCalledWith(NO_REF_MSG);

    // 4. Paint Unfilled
    showToast.mockClear();
    toolStoreActions.updateFillSettings({
      method: 'paint-unfilled',
      smartReferMode: 'refer-reference',
    });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 50, y: 50 });
      fillApi!.handleShapeFillPointerUp(makePointerEvent(target), { x: 60, y: 60 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(showToast).toHaveBeenLastCalledWith(NO_REF_MSG);
  });

  it('forwards Selected layers source across Bucket, Enclose & Fill, and Paint Unfilled', async () => {
    let fillApi: ReturnType<typeof useShapeAndFillTools> | null = null;
    let moveIdx = 0;
    const pts = [
      { x: 120, y: 20 },
      { x: 120, y: 120 },
      { x: 20, y: 120 },
    ];
    function Harness() {
      fillApi = useShapeAndFillTools({
        dimensions: DIMENSIONS,
        colorMode: 'color',
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['ink-folder', 'ink-2'],
        selection: null,
        isLayerEffectivelyVisible: () => true,
        getEffectiveOpacity: () => 1,
        getCanvasCoords: () => pts[Math.min(moveIdx++, pts.length - 1)],
        setActiveLayerId: () => {},
        upsertTextLayer: () => BASE_LAYER,
        createFrameFolder: () => ({ folder: BASE_LAYER, childLayer: null, layerTreeDelta: {} as any }),
        divideFrameFolder: () => ({ divided: false }),
        deleteLayer: () => {},
        pushHistoryStep: () => {},
        updateLayerThumbnail: () => {},
        showToast: vi.fn(),
      });
      return null;
    }

    root = createRoot(dom.container as any);
    act(() => {
      root!.render(<Harness />);
    });

    const target = dom.doc.createElement('div');
    toolStoreActions.selectTool('fill');

    // Bucket Fill: refer-selected
    toolStoreActions.updateFillSettings({ method: 'refer-selected' as any });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 40, y: 40 });
      await Promise.resolve();
    });
    expect(mocks.nativeFloodFillDoc.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        referMode: 'refer-selected',
        selectedLayerIds: ['ink-folder', 'ink-2'],
      })
    );

    // Enclose & Fill: smartReferMode = refer-selected
    toolStoreActions.updateFillSettings({
      method: 'enclose-and-fill',
      smartReferMode: 'refer-selected' as any,
    });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 20, y: 20 });
      fillApi!.handleShapeFillPointerMove(makePointerEvent(target));
      fillApi!.handleShapeFillPointerMove(makePointerEvent(target));
      fillApi!.handleShapeFillPointerUp(makePointerEvent(target), { x: 20, y: 120 });
      await Promise.resolve();
    });
    expect(mocks.nativeEncloseFillDoc.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        referMode: 'refer-selected',
        selectedLayerIds: ['ink-folder', 'ink-2'],
      })
    );

    // Paint Unfilled: smartReferMode = refer-selected
    toolStoreActions.updateFillSettings({
      method: 'paint-unfilled',
      smartReferMode: 'refer-selected' as any,
    });
    await act(async () => {
      fillApi!.handleShapeFillPointerDown(makePointerEvent(target), { x: 40, y: 40 });
      fillApi!.handleShapeFillPointerUp(makePointerEvent(target), { x: 55, y: 55 });
      await Promise.resolve();
    });
    expect(mocks.nativePaintUnfilledDoc.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        referMode: 'refer-selected',
        selectedLayerIds: ['ink-folder', 'ink-2'],
      })
    );
  });

  it('supports Ellipse selection with Shift/Alt combine modes and Shift-after-start circle constraint', async () => {
    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['flats'],
        dimensions: DIMENSIONS,
        colorMode: 'color',
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        showToast: vi.fn(),
      });
      return null;
    }

    root = createRoot(dom.container as any);
    act(() => {
      root!.render(<Harness />);
    });

    const target = dom.doc.createElement('div');
    (toolStoreActions as any).setSelectionMarqueeShape?.('ellipse');
    toolStoreActions.selectTool('select-rect');

    // 1. Plain ellipse drag (100x40) -> replace mode, non-square polygon
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 50, y: 60 });
      (selApi!.handleSelectionPointerMove as any)({ x: 150, y: 100 }, makePointerEvent(target));
      selApi!.handleSelectionPointerUp({ x: 150, y: 100 }, makePointerEvent(target));
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso).toHaveBeenCalledTimes(1);
    const call1 = mocks.nativeSelectLasso.mock.calls[0][0];
    expect(call1.mode).toBe('replace');
    expect(call1.points.length).toBeGreaterThanOrEqual(48);
    const xs1 = call1.points.map((p: [number, number]) => p[0]);
    const ys1 = call1.points.map((p: [number, number]) => p[1]);
    expect(Math.round(Math.max(...xs1) - Math.min(...xs1))).toBe(100);
    expect(Math.round(Math.max(...ys1) - Math.min(...ys1))).toBe(40);

    // 2. Plain drag start (outside prior selection), THEN hold Shift during drag -> circle (100x100)!
    mocks.nativeSelectLasso.mockClear();
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 150, y: 160 });
      (selApi!.handleSelectionPointerMove as any)(
        { x: 250, y: 200 },
        makePointerEvent(target, { shiftKey: true })
      );
      selApi!.handleSelectionPointerUp(
        { x: 250, y: 200 },
        makePointerEvent(target, { shiftKey: true })
      );
      await Promise.resolve();
    });
    const call2 = mocks.nativeSelectLasso.mock.calls[0][0];
    expect(call2.mode).toBe('replace');
    const xs2 = call2.points.map((p: [number, number]) => p[0]);
    const ys2 = call2.points.map((p: [number, number]) => p[1]);
    expect(Math.round(Math.max(...xs2) - Math.min(...xs2))).toBe(100);
    expect(Math.round(Math.max(...ys2) - Math.min(...ys2))).toBe(100);

    // 3. Shift held AT drag start -> mode='add', NOT forced into circle while that Shift stays down
    mocks.nativeSelectLasso.mockClear();
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { shiftKey: true }), {
        x: 50,
        y: 60,
      });
      (selApi!.handleSelectionPointerMove as any)(
        { x: 150, y: 100 },
        makePointerEvent(target, { shiftKey: true })
      );
      selApi!.handleSelectionPointerUp(
        { x: 150, y: 100 },
        makePointerEvent(target, { shiftKey: true })
      );
      await Promise.resolve();
    });
    const call3 = mocks.nativeSelectLasso.mock.calls[0][0];
    expect(call3.mode).toBe('add');
    const ys3 = call3.points.map((p: [number, number]) => p[1]);
    expect(Math.round(Math.max(...ys3) - Math.min(...ys3))).toBe(40);

    // 4. Alt -> subtract, Shift+Alt -> intersect
    mocks.nativeSelectLasso.mockClear();
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { altKey: true }), {
        x: 20,
        y: 20,
      });
      selApi!.handleSelectionPointerUp({ x: 80, y: 80 }, makePointerEvent(target, { altKey: true }));
      selApi!.handleSelectionPointerDown(
        makePointerEvent(target, { shiftKey: true, altKey: true }),
        { x: 20, y: 20 }
      );
      selApi!.handleSelectionPointerUp(
        { x: 80, y: 80 },
        makePointerEvent(target, { shiftKey: true, altKey: true })
      );
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso.mock.calls[0][0].mode).toBe('subtract');
    expect(mocks.nativeSelectLasso.mock.calls[1][0].mode).toBe('intersect');
  });

  it('supports Polyline selection with Enter/double-click close, Backspace undo point, Escape cancel, and Shift/Alt modes', async () => {
    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER],
        activeLayer: BASE_LAYER,
        activeLayerId: 'flats',
        selectedLayerIds: ['flats'],
        dimensions: DIMENSIONS,
        colorMode: 'color',
        updateLayerThumbnail: () => {},
        pushHistoryStep: () => {},
        showToast: vi.fn(),
      });
      return null;
    }

    root = createRoot(dom.container as any);
    act(() => {
      root!.render(<Harness />);
    });

    const target = dom.doc.createElement('div');
    (toolStoreActions as any).setSelectionLassoMode?.('polyline');
    toolStoreActions.selectTool('select-lasso');

    // 1. Click 4 points, Backspace removes 4th, Enter closes 3-point triangle with Shift='add'
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { shiftKey: true }), {
        x: 20,
        y: 20,
      });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 120, y: 20 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 120, y: 120 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 20, y: 120 });
      dispatchKey(dom.win, 'Backspace');
      dispatchKey(dom.win, 'Enter');
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso).toHaveBeenCalledTimes(1);
    expect(mocks.nativeSelectLasso.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        mode: 'add',
        points: [
          [20, 20],
          [120, 20],
          [120, 120],
        ],
      })
    );

    // 2. Double-click closes without duplicating the final point (Alt = subtract)
    mocks.nativeSelectLasso.mockClear();
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { altKey: true }), {
        x: 10,
        y: 10,
      });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 90, y: 10 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { detail: 1 }), { x: 50, y: 90 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target, { detail: 2 }), { x: 50, y: 90 });
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso).toHaveBeenCalledTimes(1);
    expect(mocks.nativeSelectLasso.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        mode: 'subtract',
        points: [
          [10, 10],
          [90, 10],
          [50, 90],
        ],
      })
    );

    // 3. Escape cancels without committing
    mocks.nativeSelectLasso.mockClear();
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 10, y: 10 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 90, y: 10 });
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: 50, y: 90 });
      dispatchKey(dom.win, 'Escape');
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso).not.toHaveBeenCalled();
    expect(selApi!.selection).toBeNull();
  });

  it('keeps an ellipse round past the canvas edge', async () => {
    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER], activeLayer: BASE_LAYER, activeLayerId: 'flats', selectedLayerIds: ['flats'],
        dimensions: DIMENSIONS, colorMode: 'color', updateLayerThumbnail: () => {}, pushHistoryStep: () => {},
        showToast: vi.fn(),
      });
      return null;
    }
    root = createRoot(dom.container as any);
    act(() => root!.render(<Harness />));
    const target = dom.doc.createElement('div');
    (toolStoreActions as any).setSelectionMarqueeShape?.('ellipse');
    toolStoreActions.selectTool('select-rect');
    await act(async () => {
      selApi!.handleSelectionPointerDown(makePointerEvent(target), { x: -60, y: 20 });
      selApi!.handleSelectionPointerUp({ x: 40, y: 120 }, makePointerEvent(target));
      await Promise.resolve();
    });
    const points = mocks.nativeSelectLasso.mock.calls[0][0].points as Array<[number, number]>;
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    expect([Math.min(...xs), Math.max(...xs)].map(Math.round)).toEqual([-60, 40]);
    expect([Math.min(...ys), Math.max(...ys)].map(Math.round)).toEqual([20, 120]);
  });

  it('takes its keys before the app shortcuts, and leaves them alone while someone types', async () => {
    // Backspace is also "clear layer", and that listener on the window was there first. Only one
    // in the capture phase runs before it.
    const listen = vi.spyOn(dom.win, 'addEventListener');
    let selApi: ReturnType<typeof useSelectionTools> | null = null;
    function Harness() {
      selApi = useSelectionTools({
        layers: [BASE_LAYER], activeLayer: BASE_LAYER, activeLayerId: 'flats', selectedLayerIds: ['flats'],
        dimensions: DIMENSIONS, colorMode: 'color', updateLayerThumbnail: () => {}, pushHistoryStep: () => {},
        showToast: vi.fn(), zoomRef: { current: 0.1 },
      });
      return null;
    }
    root = createRoot(dom.container as any);
    act(() => root!.render(<Harness />));
    const target = dom.doc.createElement('div');
    (toolStoreActions as any).setSelectionLassoMode?.('polyline');
    toolStoreActions.selectTool('select-lasso');
    const click = (x: number, y: number) => selApi!.handleSelectionPointerDown(makePointerEvent(target), { x, y });
    await act(async () => {
      click(1000, 1000);
      click(3000, 1000);
      click(3000, 3000);
      dispatchKey(dom.win, 'Backspace');
    });
    expect(listen.mock.calls.find(([type]) => type === 'keydown')?.[2]).toBe(true);
    expect(selApi!.selection?.polygon).toHaveLength(2);

    const input = dom.doc.createElement('input');
    const before = Object.getOwnPropertyDescriptor(dom.doc, 'activeElement');
    Object.defineProperty(dom.doc, 'activeElement', { configurable: true, value: input });
    act(() => dispatchKey(dom.win, 'Backspace'));
    expect(selApi!.selection?.polygon).toHaveLength(2);
    if (before) Object.defineProperty(dom.doc, 'activeElement', before);
    else delete (dom.doc as any).activeElement;

    // Zoomed out to 10%, a shaky double click 40 document pixels apart is 4 pixels on screen.
    await act(async () => {
      click(3000, 3000);
      click(3040, 3000);
      await Promise.resolve();
    });
    expect(mocks.nativeSelectLasso.mock.calls[0][0].points).toEqual([[1000, 1000], [3000, 1000], [3000, 3000]]);
  });

  it('renders Ellipse & Polyline subtools and Wand Close Gap / Area Scaling / Selected controls in UI', () => {
    toolStoreActions.selectTool('select-wand');
    const html = renderToStaticMarkup(
      <div>
        <ToolOptionsBar />
        <ToolPropertyInspector width={260} customBrushes={[]} setCustomBrushes={() => {}} />
        <SelectionOverlay
          selection={{
            type: 'lasso',
            draftShape: 'ellipse' as any,
            bounds: { x: 10, y: 20, width: 80, height: 40 },
            polygon: [
              { x: 90, y: 40 },
              { x: 50, y: 60 },
              { x: 10, y: 40 },
              { x: 50, y: 20 },
            ],
            isDraftPreview: true,
          } as any}
          dimensions={DIMENSIONS}
          zoom={1}
          onDeselect={() => {}}
          onTransformSelection={() => {}}
          onFillScreentone={() => {}}
          onFillColor={() => {}}
          onClearSelection={() => {}}
          onInvertSelection={() => {}}
        />
      </div>
    );

    expect(html).toContain('Ellipse');
    expect(html).toContain('Polyline');
    expect(html).toContain('Close Gap');
    expect(html).toContain('Area Scaling');
    expect(html).toContain('Selected');
    expect(html).toContain('<ellipse');
  });
});
