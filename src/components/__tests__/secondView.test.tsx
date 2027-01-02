import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_DOCK_PANEL_IDS,
  BUILT_IN_WORKSPACE_PRESET_IDS,
  DOCK_PANEL_META,
} from '../../types/workspace';
import {
  findFloatingPanelLocation,
  findPanelLocation,
  getPresetLayout,
} from '../../utils/workspacePresets';
import {
  documentStoreActions,
  toolStoreActions,
  useDocumentStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../../stores';
import { recoveryService } from '../../services/recoveryService';
import type { AnimationTimeline, CanvasDimensions, LayerItem } from '../../types/editor';
import type {
  NativeFlattenOptions,
  NativeWebviewViewSample,
} from '../../utils/nativeEngineBridge';

const mockBridge = vi.hoisted(() => {
  const strokeListeners = new Set<(ev: unknown) => void>();
  const historyListeners = new Set<(ev: unknown) => void>();
  const pixelListeners = new Set<(ev: { docId?: string }) => void>();
  const activeListeners = new Set<(active: boolean) => void>();
  let nativeActive = true;
  let viewDrawSupported = true;
  const pushNativeViewSamples = vi.fn(
    async (_samples: NativeWebviewViewSample[]): Promise<boolean> => {
      return nativeActive && viewDrawSupported;
    }
  );
  const flattenNativeDocument = vi.fn(
    async (_docId?: string | null, options?: NativeFlattenOptions) => {
      const reg = options?.region;
      const w = Math.max(1, Math.min(options?.maxDim ?? 256, reg?.width ?? 256));
      const h = Math.max(1, Math.min(options?.maxDim ?? 256, reg?.height ?? 256));
      return {
        width: w,
        height: h,
        rgba: new Uint8ClampedArray(w * h * 4).fill(200),
      };
    }
  );
  return {
    strokeListeners,
    historyListeners,
    pixelListeners,
    activeListeners,
    flattenNativeDocument,
    pushNativeViewSamples,
    setNativeActive(v: boolean) {
      nativeActive = v;
    },
    setViewDrawSupported(v: boolean) {
      viewDrawSupported = v;
    },
    isNativeCanvasActive: () => nativeActive,
  };
});

vi.mock('../../utils/nativeEngineBridge', () => ({
  isNativeCanvasActive: () => mockBridge.isNativeCanvasActive(),
  flattenNativeDocument: (docId?: string | null, options?: NativeFlattenOptions) =>
    mockBridge.flattenNativeDocument(docId, options),
  pushNativeViewSamples: (samples: NativeWebviewViewSample[]) =>
    mockBridge.pushNativeViewSamples(samples),
  subscribeNativeStrokeCommitted: (cb: (ev: unknown) => void) => {
    mockBridge.strokeListeners.add(cb);
    return () => {
      mockBridge.strokeListeners.delete(cb);
    };
  },
  subscribeNativeHistory: (cb: (ev: unknown) => void) => {
    mockBridge.historyListeners.add(cb);
    return () => {
      mockBridge.historyListeners.delete(cb);
    };
  },
  subscribeNativeDocPixelsChanged: (cb: (ev: { docId?: string }) => void) => {
    mockBridge.pixelListeners.add(cb);
    return () => {
      mockBridge.pixelListeners.delete(cb);
    };
  },
  subscribeNativeCanvasActive: (cb: (active: boolean) => void) => {
    mockBridge.activeListeners.add(cb);
    return () => {
      mockBridge.activeListeners.delete(cb);
    };
  },
}));

import {
  SECOND_VIEW_DURING_STROKE_THROTTLE_MS,
  SECOND_VIEW_POST_STROKE_DEBOUNCE_MS,
  SecondViewPanel,
  type SecondViewTransform,
  computeSecondViewCropRequest,
  computeSecondViewFitTransform,
  isCropCoveredByBuffer,
  panSecondViewByStageDelta,
  secondViewDocToStage,
  secondViewStageToDoc,
  zoomSecondViewAtStagePoint,
} from '../SecondViewPanel';

class MiniText {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniComment {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(
    public nodeValue: string,
    public ownerDocument: MiniDoc
  ) {}
}

class MiniStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(k: string, v: string) {
    this.map.set(k, String(v));
    this[k] = String(v);
  }
  getPropertyValue(k: string) {
    return this.map.get(k) ?? '';
  }
  removeProperty(k: string) {
    this.map.delete(k);
    delete this[k];
  }
}

function makeMockCtx2d(drawCalls: { count: number; strokeCalls: number }) {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(() => {
      drawCalls.strokeCalls += 1;
    }),
    drawImage: vi.fn(() => {
      drawCalls.count += 1;
    }),
    putImageData: vi.fn(),
    createImageData: vi.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    })),
    imageSmoothingEnabled: true,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
  };
}

class MiniEl extends EventTarget {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style = new MiniStyle();
  className = '';
  disabled = false;
  type = '';
  title = '';
  tabIndex = -1;
  width = 320;
  height = 240;
  attrs = new Map<string, string>();
  listenerLog: Array<{ type: string; options?: boolean | AddEventListenerOptions }> = [];
  capturedPointers = new Set<number>();
  private ctx: ReturnType<typeof makeMockCtx2d> | null = null;

  constructor(
    tag: string,
    public ownerDocument: MiniDoc,
    private drawCalls: { count: number; strokeCalls: number }
  ) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) {
    this.listenerLog.push({ type, options });
    super.addEventListener(type, listener, options);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes
      .map((c) =>
        c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''
      )
      .join('');
  }
  set textContent(val: string) {
    this.childNodes = val ? [new MiniText(val, this.ownerDocument)] : [];
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'title') this.title = String(v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  appendChild<T extends MiniEl | MiniText | MiniComment>(c: T): T {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    c: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx === -1) this.childNodes.push(c);
    else this.childNodes.splice(idx, 0, c);
    return c;
  }
  removeChild<T extends MiniEl | MiniText | MiniComment>(c: T): T {
    const idx = this.childNodes.indexOf(c);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    c.parentNode = null;
    return c;
  }
  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: 320,
      bottom: 240,
      width: 320,
      height: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }
  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId);
  }
  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId);
  }
  hasPointerCapture(pointerId: number) {
    return this.capturedPointers.has(pointerId);
  }
  override dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let stopped = false;
    const origStop = event.stopPropagation.bind(event);
    event.stopPropagation = () => {
      stopped = true;
      origStop();
    };
    const origStopImm = event.stopImmediatePropagation.bind(event);
    event.stopImmediatePropagation = () => {
      stopped = true;
      origStopImm();
    };
    let cur: MiniEl | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (stopped || event.cancelBubble || !event.bubbles) break;
      cur = cur.parentNode;
    }
    if (!stopped && !event.cancelBubble && event.bubbles) {
      EventTarget.prototype.dispatchEvent.call(this.ownerDocument, event);
      if (!stopped && !event.cancelBubble && this.ownerDocument.defaultView instanceof EventTarget) {
        EventTarget.prototype.dispatchEvent.call(this.ownerDocument.defaultView, event);
      }
    }
    return !event.defaultPrevented;
  }
  getContext() {
    if (!this.ctx) this.ctx = makeMockCtx2d(this.drawCalls);
    return this.ctx;
  }
  queryByTestId(id: string): MiniEl | null {
    if (this.attrs.get('data-testid') === id) return this;
    for (const ch of this.childNodes) {
      if (ch instanceof MiniEl) {
        const hit = ch.queryByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  click() {
    const ev = new Event('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  nodeName = '#document';
  hidden = false;
  body: MiniEl;
  documentElement: MiniEl;
  activeElement: MiniEl;
  defaultView: unknown;
  drawCalls = { count: 0, strokeCalls: 0 };

  constructor() {
    super();
    this.documentElement = new MiniEl('html', this, this.drawCalls);
    this.body = new MiniEl('body', this, this.drawCalls);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string) {
    return new MiniEl(tag, this, this.drawCalls);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this, this.drawCalls);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniComment(text, this);
  }
}

class MiniIFrameEl {}

function installMiniDom() {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevSelf = (globalThis as Record<string, unknown>).self;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevHtmlEl = (globalThis as Record<string, unknown>).HTMLElement;
  const prevEl = (globalThis as Record<string, unknown>).Element;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  const prevIFrame = (globalThis as Record<string, unknown>).HTMLIFrameElement;

  const doc = new MiniDoc();
  const win = Object.assign(new EventTarget(), {
    document: doc,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    HTMLElement: MiniEl,
    Element: MiniEl,
    Node: MiniEl,
    HTMLIFrameElement: MiniIFrameEl,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    },
    cancelAnimationFrame: () => {},
  });
  doc.defaultView = win;

  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).self = win;
  (globalThis as Record<string, unknown>).HTMLElement = MiniEl;
  (globalThis as Record<string, unknown>).Element = MiniEl;
  (globalThis as Record<string, unknown>).Node = MiniEl;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MiniIFrameEl;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    win,
    cleanup() {
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).window = prevWin;
      (globalThis as Record<string, unknown>).self = prevSelf;
      (globalThis as Record<string, unknown>).HTMLElement = prevHtmlEl;
      (globalThis as Record<string, unknown>).Element = prevEl;
      (globalThis as Record<string, unknown>).Node = prevNode;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevIFrame;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    },
  };
}

const sampleDims: CanvasDimensions = { width: 1920, height: 1080, dpi: 300 };
const sampleLayers: LayerItem[] = [
  {
    id: 'cel-1',
    name: 'Cel 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    alphaLocked: false,
    clipped: false,
    parentId: null,
  },
  {
    id: 'cel-2',
    name: 'Cel 2',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    alphaLocked: false,
    clipped: false,
    parentId: null,
  },
];

describe('Second View workspace registration', () => {
  it('registers second-view in ALL_DOCK_PANEL_IDS, DOCK_PANEL_META, all built-in presets, and supports floating', () => {
    expect(ALL_DOCK_PANEL_IDS).toContain('second-view');
    expect(DOCK_PANEL_META['second-view'].title).toBe('Second View');

    for (const presetId of BUILT_IN_WORKSPACE_PRESET_IDS) {
      const layout = getPresetLayout(presetId);
      expect(findPanelLocation(layout, 'second-view'), presetId).not.toBeNull();
    }

    workspaceStoreActions.applyPreset('aniframe-desk');
    workspaceStoreActions.detachPanel('second-view', { x: 240, y: 120, width: 380, height: 340 });
    expect(findPanelLocation(useWorkspaceStore.getState().layout, 'second-view')).toBeNull();
    expect(findFloatingPanelLocation(useWorkspaceStore.getState().layout, 'second-view')).not.toBeNull();
    workspaceStoreActions.applyPreset('aniframe-desk');
  });
});

describe('Second View independent transform & crop geometry', () => {
  it('round-trips stage <-> doc points under zoom, rotation, and horizontal flip', () => {
    const cases: SecondViewTransform[] = [
      { centerX: 960, centerY: 540, zoom: 1, rotation: 0, flipX: false },
      { centerX: 400, centerY: 300, zoom: 2.5, rotation: 37, flipX: false },
      { centerX: 1200, centerY: 700, zoom: 1.5, rotation: -45, flipX: true },
      { centerX: 640, centerY: 360, zoom: 0.4, rotation: 135, flipX: true },
    ];

    for (const tf of cases) {
      const docPt = secondViewStageToDoc(110, 75, 320, 240, tf);
      const back = secondViewDocToStage(docPt.x, docPt.y, 320, 240, tf);
      expect(back.x).toBeCloseTo(110, 4);
      expect(back.y).toBeCloseTo(75, 4);
    }
  });

  it('pans and cursor-zooms accurately when rotated and horizontally flipped', () => {
    const tf: SecondViewTransform = {
      centerX: 960,
      centerY: 540,
      zoom: 2,
      rotation: 33,
      flipX: true,
    };

    const anchorDoc = secondViewStageToDoc(90, 60, 320, 240, tf);
    const panned = panSecondViewByStageDelta(tf, 40, -25);
    const afterPanStage = secondViewDocToStage(anchorDoc.x, anchorDoc.y, 320, 240, panned);
    expect(afterPanStage.x).toBeCloseTo(130, 4);
    expect(afterPanStage.y).toBeCloseTo(35, 4);

    const zoomed = zoomSecondViewAtStagePoint(tf, 90, 60, 320, 240, 4);
    const afterZoomDoc = secondViewStageToDoc(90, 60, 320, 240, zoomed);
    expect(afterZoomDoc.x).toBeCloseTo(anchorDoc.x, 4);
    expect(afterZoomDoc.y).toBeCloseTo(anchorDoc.y, 4);
  });

  it('requests only the needed cropped region and resolution for zoomed-in vs zoomed-out views', () => {
    const bigDoc: CanvasDimensions = { width: 3840, height: 2160, dpi: 300 };

    const fit = computeSecondViewFitTransform(320, 240, bigDoc);
    const fitReq = computeSecondViewCropRequest(320, 240, 1, bigDoc, fit);
    expect(fitReq).not.toBeNull();
    expect(fitReq!.region).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
    expect(fitReq!.maxDim).toBeLessThanOrEqual(512);

    const closeUp: SecondViewTransform = {
      centerX: 1920,
      centerY: 1080,
      zoom: 4,
      rotation: 0,
      flipX: false,
    };
    const closeReq = computeSecondViewCropRequest(320, 240, 1, bigDoc, closeUp);
    expect(closeReq).not.toBeNull();
    expect(closeReq!.region.width).toBeLessThan(120);
    expect(closeReq!.region.height).toBeLessThan(90);
    expect(closeReq!.maxDim).toBeLessThanOrEqual(Math.max(closeReq!.region.width, closeReq!.region.height));

    const offCanvas: SecondViewTransform = {
      centerX: 9000,
      centerY: 9000,
      zoom: 2,
      rotation: 0,
      flipX: false,
    };
    expect(computeSecondViewCropRequest(320, 240, 1, bigDoc, offCanvas)).toBeNull();

    // Small pan inside cached crop does not require a new GPU flatten
    expect(
      isCropCoveredByBuffer(
        { region: { x: 100, y: 100, width: 200, height: 200 }, maxDim: 200 },
        { region: { x: 120, y: 120, width: 150, height: 150 }, maxDim: 180 }
      )
    ).toBe(true);
    expect(
      isCropCoveredByBuffer(
        { region: { x: 100, y: 100, width: 200, height: 200 }, maxDim: 200 },
        { region: { x: 120, y: 120, width: 150, height: 150 }, maxDim: 400 }
      )
    ).toBe(false);
  });
});

describe('SecondViewPanel live sync, view-only UI, and stroke cost', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockBridge.flattenNativeDocument.mockClear();
    mockBridge.pushNativeViewSamples.mockClear();
    mockBridge.strokeListeners.clear();
    mockBridge.historyListeners.clear();
    mockBridge.pixelListeners.clear();
    mockBridge.activeListeners.clear();
    mockBridge.setNativeActive(true);
    mockBridge.setViewDrawSupported(true);
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({ size: 24 });
    toolStoreActions.setPrimaryColor('#cc2244');
    toolStoreActions.setQuickModifiers({ isSpaceDown: false });
    recoveryService.setDrawingActive(false);
    workspaceStoreActions.setPalettesHidden(false);
    documentStoreActions.setAnimationTimeline(null);
  });

  afterEach(() => {
    toolStoreActions.selectTool('brush');
    toolStoreActions.setQuickModifiers({ isSpaceDown: false });
    recoveryService.setDrawingActive(false);
    workspaceStoreActions.setPalettesHidden(false);
    documentStoreActions.setAnimationTimeline(null);
    vi.useRealTimers();
  });

  it('hides View only when drawing is available, shows it with tooltip when unavailable, and follows undo/frame/stroke updates within 100 ms', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });

      // When native drawing is available, View only badge is hidden
      expect(host.queryByTestId('second-view-only-badge')).toBeNull();

      // Initial render happened on mount
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);

      // Independent Flip H and Rotate controls work without touching external stores
      const flipBtn = host.queryByTestId('second-view-flip-h');
      const rotRightBtn = host.queryByTestId('second-view-rotate-right');
      const rotResetBtn = host.queryByTestId('second-view-rotation-reset');
      expect(flipBtn).not.toBeNull();
      expect(rotRightBtn).not.toBeNull();
      expect(rotResetBtn!.textContent).toContain('0°');

      await act(async () => {
        flipBtn!.click();
        rotRightBtn!.click();
      });
      expect(flipBtn!.getAttribute('aria-pressed')).toBe('true');
      expect(rotResetBtn!.textContent).toContain('15°');

      // Undo (history event) triggers refresh within 100 ms
      mockBridge.flattenNativeDocument.mockClear();
      await act(async () => {
        for (const cb of mockBridge.historyListeners) cb({ docId: useDocumentStore.getState().activeDocumentId });
        vi.advanceTimersByTime(100);
      });
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);

      // Animation frame change refreshes within 100 ms and forwards celVisibilityOverrides
      mockBridge.flattenNativeDocument.mockClear();
      const timeline: AnimationTimeline = {
        fps: 12,
        totalFrames: 12,
        currentFrame: 0,
        isPlaying: false,
        loop: true,
        cels: { 0: 'cel-1', 3: 'cel-2' },
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            cels: { 0: 'cel-1', 3: 'cel-2' },
          },
        ],
        activeTrackId: 'track-1',
        onionSkin: {
          enabled: false,
          prevFrames: 1,
          nextFrames: 1,
          prevTint: '#ff0000',
          nextTint: '#0000ff',
          opacity: 0.3,
        },
      };
      await act(async () => {
        documentStoreActions.setAnimationTimeline({ ...timeline, currentFrame: 3 });
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);
      const flattenCalls = mockBridge.flattenNativeDocument.mock.calls;
      const lastOpts = flattenCalls[flattenCalls.length - 1]?.[1];
      expect(lastOpts?.celVisibilityOverrides).toEqual({ 'cel-1': false, 'cel-2': true });

      // Stroke end refreshes within <= 100 ms
      mockBridge.flattenNativeDocument.mockClear();
      await act(async () => {
        for (const cb of mockBridge.strokeListeners) cb({});
        vi.advanceTimersByTime(SECOND_VIEW_POST_STROKE_DEBOUNCE_MS + 10);
      });
      expect(SECOND_VIEW_POST_STROKE_DEBOUNCE_MS).toBeLessThanOrEqual(80);
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('costs nothing when closed or hidden, and throttles to a low rate during a long stroke', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });
      mockBridge.flattenNativeDocument.mockClear();

      // Hidden via palettesHidden: 50 events -> 0 flatten calls
      await act(async () => {
        workspaceStoreActions.setPalettesHidden(true);
        for (let i = 0; i < 50; i++) {
          for (const cb of mockBridge.pixelListeners) cb({});
        }
        vi.advanceTimersByTime(2000);
      });
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(0);

      // Unhiding flushes the skipped pending refresh once
      await act(async () => {
        workspaceStoreActions.setPalettesHidden(false);
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);
      mockBridge.flattenNativeDocument.mockClear();

      // Measure real wall-clock JS overhead during a 3-second long stroke (240 updates at 80 Hz)
      const t0Ms = performance.now();
      await act(async () => {
        recoveryService.notifyNativeStrokeStart();
        for (let i = 0; i < 240; i++) {
          for (const cb of mockBridge.pixelListeners) cb({});
          vi.advanceTimersByTime(12.5);
        }
      });
      const duringStrokeCalls = mockBridge.flattenNativeDocument.mock.calls.length;
      const jsMs = performance.now() - t0Ms;

      // Low rate during stroke: at most ceil(3000 / throttle) + 1, far fewer than 240
      const expectedMaxDuringStroke = Math.ceil(3000 / SECOND_VIEW_DURING_STROKE_THROTTLE_MS) + 1;
      expect(duringStrokeCalls).toBeGreaterThanOrEqual(1);
      expect(duringStrokeCalls).toBeLessThanOrEqual(expectedMaxDuringStroke);
      expect(jsMs).toBeLessThan(250);

      // Stroke ends -> refreshes within 100 ms
      mockBridge.flattenNativeDocument.mockClear();
      await act(async () => {
        recoveryService.notifyNativeStrokeEnd(1500);
        for (const cb of mockBridge.strokeListeners) cb({});
        vi.advanceTimersByTime(100);
      });
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(1);

      // Unmount (closed panel) -> 0 listeners remain, 0 calls
      await act(async () => {
        root!.unmount();
        root = null;
      });
      expect(mockBridge.strokeListeners.size).toBe(0);
      expect(mockBridge.historyListeners.size).toBe(0);
      expect(mockBridge.pixelListeners.size).toBe(0);
      mockBridge.flattenNativeDocument.mockClear();
      vi.advanceTimersByTime(2000);
      expect(mockBridge.flattenNativeDocument).toHaveBeenCalledTimes(0);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });
});

function makePointerEvent(
  type: string,
  opts: {
    clientX?: number;
    clientY?: number;
    button?: number;
    buttons?: number;
    pointerId?: number;
    pointerType?: string;
    pressure?: number;
    tiltX?: number;
    tiltY?: number;
    twist?: number;
    timeStamp?: number;
    shiftKey?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    coalesced?: Array<Record<string, unknown>>;
  } = {}
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>;
  ev.clientX = opts.clientX ?? 0;
  ev.clientY = opts.clientY ?? 0;
  ev.button = opts.button ?? 0;
  ev.buttons = opts.buttons ?? (type === 'pointerup' ? 0 : 1);
  ev.pointerId = opts.pointerId ?? 1;
  ev.pointerType = opts.pointerType ?? 'pen';
  ev.pressure = opts.pressure ?? (type === 'pointerup' ? 0 : 0.7);
  ev.tiltX = opts.tiltX ?? 0;
  ev.tiltY = opts.tiltY ?? 0;
  ev.twist = opts.twist ?? 0;
  ev.shiftKey = Boolean(opts.shiftKey);
  ev.altKey = Boolean(opts.altKey);
  ev.ctrlKey = Boolean(opts.ctrlKey);
  if (opts.timeStamp !== undefined) {
    Object.defineProperty(ev, 'timeStamp', { value: opts.timeStamp, configurable: true });
  }
  ev.getCoalescedEvents = () =>
    (opts.coalesced ?? []).map((c) => ({
      clientX: c.clientX ?? ev.clientX,
      clientY: c.clientY ?? ev.clientY,
      pressure: c.pressure ?? ev.pressure,
      tiltX: c.tiltX ?? ev.tiltX,
      tiltY: c.tiltY ?? ev.tiltY,
      twist: c.twist ?? ev.twist,
      timeStamp: c.timeStamp ?? ev.timeStamp,
      pointerType: c.pointerType ?? ev.pointerType,
      buttons: c.buttons ?? ev.buttons,
      shiftKey: c.shiftKey ?? ev.shiftKey,
      altKey: c.altKey ?? ev.altKey,
      ctrlKey: c.ctrlKey ?? ev.ctrlKey,
    }));
  return ev;
}

describe('M5b Part 1 & Part 2: Second View drawing, ordering, cleanup, wheel, keys, and StrictMode', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mockBridge.flattenNativeDocument.mockClear();
    mockBridge.pushNativeViewSamples.mockReset();
    mockBridge.pushNativeViewSamples.mockImplementation(async () => {
      return mockBridge.isNativeCanvasActive() && true;
    });
    mockBridge.strokeListeners.clear();
    mockBridge.historyListeners.clear();
    mockBridge.pixelListeners.clear();
    mockBridge.activeListeners.clear();
    mockBridge.setNativeActive(true);
    mockBridge.setViewDrawSupported(true);
    toolStoreActions.selectTool('brush');
    toolStoreActions.updateBrushSettings({ size: 20 });
    toolStoreActions.setPrimaryColor('#2288ff');
    toolStoreActions.setQuickModifiers({ isSpaceDown: false });
    recoveryService.setDrawingActive(false);
    workspaceStoreActions.setPalettesHidden(false);
    documentStoreActions.setAnimationTimeline(null);
  });

  afterEach(() => {
    toolStoreActions.selectTool('brush');
    toolStoreActions.setQuickModifiers({ isSpaceDown: false });
    recoveryService.setDrawingActive(false);
    workspaceStoreActions.setPalettesHidden(false);
    documentStoreActions.setAnimationTimeline(null);
    vi.useRealTimers();
  });

  it('draws at exact document coordinates under zoom + rotation + flip, shows local overlay + brush ring, and pans on Space / middle button / non-stroke tool', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });

      // Apply zoom (100% -> 1.25x), rotation (30°), and horizontal flip
      const zoom100 = host.queryByTestId('second-view-100')!;
      const zoomIn = host.queryByTestId('second-view-zoom-in')!;
      const rotRight = host.queryByTestId('second-view-rotate-right')!;
      const flipBtn = host.queryByTestId('second-view-flip-h')!;
      await act(async () => {
        zoom100.click();
        zoomIn.click();
        rotRight.click();
        rotRight.click();
        flipBtn.click();
      });

      const expectedTf: SecondViewTransform = {
        centerX: 960,
        centerY: 540,
        zoom: 1.25,
        rotation: 30,
        flipX: true,
      };

      const stage = host.queryByTestId('second-view-stage')!;
      mockBridge.pushNativeViewSamples.mockClear();

      // Hover shows brush-size ring under pointer
      await act(async () => {
        stage.dispatchEvent(
          makePointerEvent('pointermove', {
            clientX: 140,
            clientY: 110,
            pointerType: 'mouse',
            buttons: 0,
            pressure: 0,
          })
        );
      });
      const ring = host.queryByTestId('second-view-brush-ring');
      expect(ring).not.toBeNull();
      expect(ring!.style.display).not.toBe('none');

      // Draw a pen stroke on the rotated + flipped + zoomed Second View
      await act(async () => {
        stage.dispatchEvent(
          makePointerEvent('pointerdown', {
            clientX: 100,
            clientY: 80,
            pointerId: 7,
            pointerType: 'pen',
            pressure: 0.65,
            tiltX: 20,
            tiltY: -10,
            twist: 45,
            timeStamp: 1000,
          })
        );
        stage.dispatchEvent(
          makePointerEvent('pointermove', {
            clientX: 210,
            clientY: 160,
            pointerId: 7,
            pointerType: 'pen',
            pressure: 0.85,
            tiltX: 20,
            tiltY: -10,
            twist: 45,
            timeStamp: 1016,
            coalesced: [
              { clientX: 155, clientY: 120, pressure: 0.75, timeStamp: 1008 },
              { clientX: 210, clientY: 160, pressure: 0.85, timeStamp: 1016 },
            ],
          })
        );
        stage.dispatchEvent(
          makePointerEvent('pointerup', {
            clientX: 210,
            clientY: 160,
            pointerId: 7,
            pointerType: 'pen',
            pressure: 0,
            timeStamp: 1024,
          })
        );
      });

      const allSent: NativeWebviewViewSample[] = mockBridge.pushNativeViewSamples.mock.calls.flatMap(
        (c) => c[0]
      );
      expect(allSent.map((s) => s.phase)).toEqual([1, 2, 2, 3]);

      const exp0 = secondViewStageToDoc(100, 80, 320, 240, expectedTf);
      const exp1 = secondViewStageToDoc(155, 120, 320, 240, expectedTf);
      const exp2 = secondViewStageToDoc(210, 160, 320, 240, expectedTf);
      expect(allSent[0].docX).toBeCloseTo(exp0.x, 2);
      expect(allSent[0].docY).toBeCloseTo(exp0.y, 2);
      expect(allSent[1].docX).toBeCloseTo(exp1.x, 2);
      expect(allSent[1].docY).toBeCloseTo(exp1.y, 2);
      expect(allSent[2].docX).toBeCloseTo(exp2.x, 2);
      expect(allSent[2].docY).toBeCloseTo(exp2.y, 2);

      // Immediate light local trace was drawn on the overlay canvas
      expect(host.queryByTestId('second-view-overlay')).not.toBeNull();
      expect(dom.doc.drawCalls.strokeCalls).toBeGreaterThan(0);

      // Middle button, Space+drag, and non-stroke tool pan instead of pushing drawing samples
      mockBridge.pushNativeViewSamples.mockClear();
      await act(async () => {
        stage.dispatchEvent(makePointerEvent('pointerdown', { button: 1, clientX: 50, clientY: 50, pointerId: 8 }));
        stage.dispatchEvent(makePointerEvent('pointermove', { button: 1, clientX: 90, clientY: 70, pointerId: 8 }));
        stage.dispatchEvent(makePointerEvent('pointerup', { button: 1, clientX: 90, clientY: 70, pointerId: 8 }));
      });
      expect(mockBridge.pushNativeViewSamples).not.toHaveBeenCalled();

      await act(async () => {
        toolStoreActions.setQuickModifiers({ isSpaceDown: true });
        stage.dispatchEvent(makePointerEvent('pointerdown', { button: 0, clientX: 50, clientY: 50, pointerId: 9 }));
        stage.dispatchEvent(makePointerEvent('pointermove', { button: 0, clientX: 80, clientY: 80, pointerId: 9 }));
        stage.dispatchEvent(makePointerEvent('pointerup', { button: 0, clientX: 80, clientY: 80, pointerId: 9 }));
        toolStoreActions.setQuickModifiers({ isSpaceDown: false });
      });
      expect(mockBridge.pushNativeViewSamples).not.toHaveBeenCalled();

      await act(async () => {
        toolStoreActions.selectTool('pipette');
        stage.dispatchEvent(makePointerEvent('pointerdown', { button: 0, clientX: 50, clientY: 50, pointerId: 10 }));
        stage.dispatchEvent(makePointerEvent('pointermove', { button: 0, clientX: 80, clientY: 80, pointerId: 10 }));
        stage.dispatchEvent(makePointerEvent('pointerup', { button: 0, clientX: 80, clientY: 80, pointerId: 10 }));
      });
      expect(mockBridge.pushNativeViewSamples).not.toHaveBeenCalled();
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('serializes coalesced batches strictly in order with at most one in-flight call at a time', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    let inFlight = 0;
    let maxConcurrent = 0;
    const resolvers: Array<() => void> = [];
    const deliveredBatches: NativeWebviewViewSample[][] = [];

    mockBridge.pushNativeViewSamples.mockImplementation((batch: NativeWebviewViewSample[]) => {
      if (batch.length === 0) return Promise.resolve(true);
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      deliveredBatches.push(batch);
      return new Promise<boolean>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve(true);
        });
      });
    });

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });

      const stage = host.queryByTestId('second-view-stage')!;

      // Down starts batch 1 (stays pending); moves + up arrive while batch 1 is still in flight
      await act(async () => {
        stage.dispatchEvent(
          makePointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerId: 3, timeStamp: 100 })
        );
        stage.dispatchEvent(
          makePointerEvent('pointermove', {
            clientX: 40,
            clientY: 10,
            pointerId: 3,
            timeStamp: 112,
            coalesced: [
              { clientX: 20, clientY: 10, timeStamp: 104 },
              { clientX: 30, clientY: 10, timeStamp: 108 },
              { clientX: 40, clientY: 10, timeStamp: 112 },
            ],
          })
        );
        stage.dispatchEvent(
          makePointerEvent('pointerup', { clientX: 40, clientY: 10, pointerId: 3, timeStamp: 116 })
        );
      });

      // Only 1 batch may be in flight while awaiting the first resolve
      expect(deliveredBatches.length).toBe(1);
      expect(maxConcurrent).toBe(1);

      // Drain all queued batches sequentially
      while (resolvers.length > 0) {
        await act(async () => {
          const next = resolvers.shift()!;
          next();
          await Promise.resolve();
        });
      }

      expect(maxConcurrent).toBe(1);
      const flat = deliveredBatches.flat();
      expect(flat.map((s) => s.phase)).toEqual([1, 2, 2, 2, 3]);
      for (let i = 1; i < flat.length; i++) {
        expect(flat[i].timestampMs).toBeGreaterThanOrEqual(flat[i - 1].timestampMs);
      }
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('ends an active stroke cleanly on lostpointercapture, blur, hidden panel, doc switch, and unmount', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });

      const stage = host.queryByTestId('second-view-stage')!;

      const startStroke = async (pointerId: number) => {
        mockBridge.pushNativeViewSamples.mockClear();
        await act(async () => {
          stage.dispatchEvent(makePointerEvent('pointerdown', { clientX: 60, clientY: 60, pointerId, timeStamp: 200 }));
          stage.dispatchEvent(makePointerEvent('pointermove', { clientX: 90, clientY: 60, pointerId, timeStamp: 208 }));
        });
      };

      const lastPhase = () => {
        const phases = mockBridge.pushNativeViewSamples.mock.calls
          .flatMap((c) => c[0])
          .map((s) => s.phase);
        return phases[phases.length - 1];
      };

      // 1. lostpointercapture ends the stroke cleanly
      await startStroke(11);
      await act(async () => {
        stage.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 11, timeStamp: 216 }));
      });
      expect(lastPhase()).toBe(4);

      // 2. window blur ends the stroke cleanly
      await startStroke(12);
      await act(async () => {
        dom.win.dispatchEvent(new Event('blur'));
      });
      expect(lastPhase()).toBe(4);

      // 3. hiding panel ends the stroke cleanly
      await startStroke(13);
      await act(async () => {
        workspaceStoreActions.setPalettesHidden(true);
      });
      expect(lastPhase()).toBe(4);
      await act(async () => {
        workspaceStoreActions.setPalettesHidden(false);
      });

      // 4. document switch ends the stroke cleanly
      await startStroke(14);
      const prevDocId = useDocumentStore.getState().activeDocumentId;
      await act(async () => {
        documentStoreActions.setActiveDocumentId('doc-other-sv');
      });
      expect(lastPhase()).toBe(4);
      await act(async () => {
        documentStoreActions.setActiveDocumentId(prevDocId);
      });

      // 5. unmount ends the stroke cleanly
      await startStroke(15);
      await act(async () => {
        root!.unmount();
        root = null;
      });
      expect(lastPhase()).toBe(4);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('shows View only badge with explanatory tooltip when drawing is unavailable on this platform', async () => {
    mockBridge.pushNativeViewSamples.mockImplementation(async () => false);
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <SecondViewPanel
            dimensions={sampleDims}
            layers={sampleLayers}
            showCheckerboard={false}
          />
        );
      });

      const badge = host.queryByTestId('second-view-only-badge');
      expect(badge).not.toBeNull();
      expect(badge!.textContent).toContain('View only');
      expect(badge!.title.length).toBeGreaterThan(10);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('Part 2: uses a non-passive native wheel listener, stops propagation ONLY on handled stage keys, and keeps applyTransform pure under StrictMode', async () => {
    const dom = installMiniDom();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    let root: Root | null = null;

    const leakedKeys: string[] = [];
    const onGlobalKey = (ev: Event) => {
      leakedKeys.push((ev as Event & { key?: string }).key ?? '');
    };
    dom.win.addEventListener('keydown', onGlobalKey);

    try {
      await act(async () => {
        root = createRoot(host as unknown as HTMLElement);
        root.render(
          <React.StrictMode>
            <SecondViewPanel
              dimensions={sampleDims}
              layers={sampleLayers}
              showCheckerboard={false}
            />
          </React.StrictMode>
        );
      });

      const stage = host.queryByTestId('second-view-stage')!;

      // 2.1: native non-passive wheel listener registered directly on stage
      const wheelRegistration = stage.listenerLog.find((l) => l.type === 'wheel');
      expect(wheelRegistration).toBeDefined();
      expect(
        typeof wheelRegistration!.options === 'object' &&
          wheelRegistration!.options?.passive === false
      ).toBe(true);

      const wheelEv = new Event('wheel', { bubbles: true, cancelable: true }) as Event & {
        deltaY: number;
        clientX: number;
        clientY: number;
      };
      wheelEv.deltaY = -120;
      wheelEv.clientX = 160;
      wheelEv.clientY = 120;
      await act(async () => {
        stage.dispatchEvent(wheelEv);
      });
      expect(wheelEv.defaultPrevented).toBe(true);

      // 2.2: handled stage keys stop propagation; unhandled keys still bubble to global shortcuts
      const fireKey = (key: string) => {
        const kev = new Event('keydown', { bubbles: true, cancelable: true }) as Event & {
          key: string;
          ctrlKey: boolean;
          metaKey: boolean;
          altKey: boolean;
        };
        kev.key = key;
        kev.ctrlKey = false;
        kev.metaKey = false;
        kev.altKey = false;
        stage.dispatchEvent(kev);
        return kev;
      };

      await act(async () => {
        for (const k of ['0', '1', '[', ']', 'h', '+', '-']) {
          const ev = fireKey(k);
          expect(ev.defaultPrevented, `key ${k} must be handled`).toBe(true);
        }
      });
      expect(leakedKeys).toEqual([]);

      await act(async () => {
        for (const k of ['b', 'e', 'z']) {
          const ev = fireKey(k);
          expect(ev.defaultPrevented, `unhandled key ${k} must not be prevented`).toBe(false);
        }
      });
      expect(leakedKeys).toEqual(['b', 'e', 'z']);

      // 2.3: applyTransform has no side effects inside state updater (StrictMode double-invoke must NOT double-draw)
      const zoom100Btn = host.queryByTestId('second-view-100')!;
      const zoomInBtn = host.queryByTestId('second-view-zoom-in')!;
      await act(async () => {
        zoom100Btn.click();
      });
      const drawsBefore = dom.doc.drawCalls.count;
      await act(async () => {
        zoomInBtn.click();
      });
      expect(dom.doc.drawCalls.count - drawsBefore).toBe(1);
    } finally {
      dom.win.removeEventListener('keydown', onGlobalKey);
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }
  });
});
