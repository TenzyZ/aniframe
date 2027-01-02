import React, { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AnimationTimeline, computeZoomedScrollLeft } from '../AnimationTimeline';
import { AssignLayersToFramesModal } from '../AssignLayersToFramesModal';
import { AnimationTimeline as TimelineData, LayerItem } from '../../types/editor';
import {
  AnimationCelInsertMode,
  createDefaultAnimationTimeline,
  getCelSpans,
  shouldOfferAssignLayersToFrames,
} from '../../utils/animationEngine';

class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDoc;

  constructor(nodeType: number, ownerDocument: MiniDoc) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(text: string, ownerDocument: MiniDoc) {
    super(3, ownerDocument);
    this.data = String(text);
  }
  get nodeValue(): string { return this.data; }
  set nodeValue(v: string) { this.data = String(v); }
  get textContent(): string { return this.data; }
  set textContent(v: string) { this.data = String(v); }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = '';
  disabled = false;
  checked = false;
  selected = false;
  rectWidth = 720;
  scrollLeft = 0;
  listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(tagName: string, ownerDocument: MiniDoc) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get nodeName(): string { return this.tagName; }
  get className(): string { return this.attributes.get('class') || ''; }
  set className(v: string) { this.attributes.set('class', v); }
  get id(): string { return this.attributes.get('id') || ''; }
  set id(v: string) { this.attributes.set('id', v); }
  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniText ? c.data : c instanceof MiniEl ? c.textContent : ''))
      .join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '') this.appendChild(new MiniText(v, this.ownerDocument));
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string } & Record<string, unknown>): void {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) {
      fn(ev);
    }
  }
  focus(): void { this.ownerDocument.activeElement = this; }
  showModal() { this.setAttribute('open', ''); }
  close() { this.removeAttribute('open'); }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return {
      left: 0, top: 0, right: this.rectWidth, bottom: 62,
      width: this.rectWidth, height: 62, x: 0, y: 0, toJSON: () => ({}),
    };
  }
  findByTestId(id: string): MiniEl | null {
    if (this.getAttribute('data-testid') === id) return this;
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) {
        const hit = c.findByTestId(id);
        if (hit) return hit;
      }
    }
    return null;
  }
  findAllByTestIdPrefix(prefix: string): MiniEl[] {
    const out: MiniEl[] = [];
    const tid = this.getAttribute('data-testid');
    if (tid && tid.startsWith(prefix)) out.push(this);
    for (const c of this.childNodes) {
      if (c instanceof MiniEl) out.push(...c.findAllByTestIdPrefix(prefix));
    }
    return out;
  }
}

class MiniInputEl extends MiniEl {}
class MiniTextAreaEl extends MiniEl {}
class MiniSelectEl extends MiniEl {
  get options(): MiniEl[] {
    return this.childNodes.filter(
      (c): c is MiniEl => c instanceof MiniEl && c.tagName === 'OPTION'
    );
  }
}
class MiniIFrameEl extends MiniEl {}

class MiniDoc extends MiniNode {
  defaultView: MiniWin;
  body: MiniEl;
  documentElement: MiniEl;
  activeElement: MiniEl | null = null;
  hidden = false;

  constructor(win: MiniWin) {
    super(9, null as unknown as MiniDoc);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string): MiniEl {
    const lower = tag.toLowerCase();
    if (lower === 'input') return new MiniInputEl(tag, this);
    if (lower === 'textarea') return new MiniTextAreaEl(tag, this);
    if (lower === 'select') return new MiniSelectEl(tag, this);
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): MiniEl { return new MiniEl(tag, this); }
  createTextNode(text: string): MiniText { return new MiniText(text, this); }
  querySelector(): MiniEl | null { return null; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class MiniWin {
  listeners = new Map<string, Set<(e: unknown) => void>>();
  document!: MiniDoc;
  HTMLIFrameElement = MiniIFrameEl;
  HTMLElement = MiniEl;
  Element = MiniEl;
  Node = MiniNode;

  addEventListener(type: string, fn: (e: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string } & Record<string, unknown>): void {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) {
      fn(ev);
    }
  }
  setInterval = globalThis.setInterval.bind(globalThis);
  clearInterval = globalThis.clearInterval.bind(globalThis);
  setTimeout = globalThis.setTimeout.bind(globalThis);
  clearTimeout = globalThis.clearTimeout.bind(globalThis);
}

function getReactProps(el: MiniEl | null): Record<string, unknown> {
  if (!el) return {};
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
}

function invokeReactProp(el: MiniEl | null, propName: string, ...args: unknown[]): unknown {
  const fn = getReactProps(el)[propName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected React prop ${propName} on ${el?.tagName ?? 'null'}`);
  }
  return (fn as (...a: unknown[]) => unknown)(...args);
}

function installMiniDom() {
  const storage = new Map<string, string>();
  const localStorageMock = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  const win = new MiniWin();
  const doc = new MiniDoc(win);
  win.document = doc;
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    localStorage: (globalThis as Record<string, unknown>).localStorage,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
    HTMLTextAreaElement: (globalThis as Record<string, unknown>).HTMLTextAreaElement,
    HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage: localStorageMock,
    HTMLElement: MiniEl,
    HTMLInputElement: MiniInputEl,
    HTMLTextAreaElement: MiniTextAreaEl,
    HTMLSelectElement: MiniSelectEl,
    Element: MiniEl,
    Node: MiniNode,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    win,
    doc,
    container,
    storage,
    cleanup() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = v;
      }
    },
  };
}

function makeLayer(id: string, name: string, type: LayerItem['type'] = 'raster', parentId: string | null = null): LayerItem {
  return {
    id, name, type, visible: true, opacity: 1, blendMode: 'normal',
    locked: false, collapsed: false, parentId,
  };
}

describe('M4 Desktop UI: Unassign, Reuse, Hold-before Move, Assign Layers, Zoom & Thumb Size', () => {
  let dom: ReturnType<typeof installMiniDom>;
  let root: Root | null = null;

  beforeEach(() => {
    dom = installMiniDom();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    dom.cleanup();
  });

  const layers: LayerItem[] = [
    makeLayer('pose-1', 'Pose 1'),
    makeLayer('pose-2', 'Pose 2'),
    makeLayer('pose-3', 'Pose 3'),
  ];

  function mountTimeline(
    initial: TimelineData,
    opts?: {
      layers?: LayerItem[];
      onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
    }
  ) {
    let latest = initial;
    const commits: Array<{ timeline: TimelineData; label?: string }> = [];
    const Harness: React.FC = () => {
      const [tl, setTl] = useState<TimelineData>(initial);
      latest = tl;
      return (
        <AnimationTimeline
          timeline={tl}
          onChangeTimeline={(next, label) => {
            latest = next;
            commits.push({ timeline: next, label });
            setTl(next);
          }}
          layers={opts?.layers ?? layers}
          dimensions={{ width: 800, height: 600 }}
          onAddCel={() => {}}
          onCelAction={opts?.onCelAction}
        />
      );
    };
    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(<Harness />);
    });
    return {
      getLatest: () => latest,
      commits,
      find: (tid: string) => dom.container.findByTestId(tid),
    };
  }

  it('Item 1: Trash button and Delete key unassign last exposure, show Delete drawing second action, and list unassigned drawings', () => {
    const start: TimelineData = {
      ...createDefaultAnimationTimeline(layers),
      totalFrames: 12,
      currentFrame: 0,
      cels: { 0: 'pose-1', 1: 'pose-1', 4: 'pose-2' },
    };
    const ui = mountTimeline(start);

    // Click the trash button at frame 0 (last exposure of pose-1)
    const trashBtn = ui.find('animation-delete-cel-btn');
    expect(trashBtn).not.toBeNull();
    act(() => { invokeReactProp(trashBtn, 'onClick'); });

    expect(ui.getLatest().cels[0]).toBeUndefined();
    expect(ui.getLatest().cels[1]).toBeUndefined();
    expect(ui.getLatest().unassignedCels).toEqual(['pose-1']);

    // Notice shows "Delete drawing" second action
    const notice = ui.find('animation-unassigned-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('Pose 1');
    const deleteActionBtn = ui.find('animation-unassigned-delete-drawing');
    expect(deleteActionBtn).not.toBeNull();

    // Unassigned list button appears and lets artist assign the drawing back at frame 2
    const unassignedBtn = ui.find('animation-unassigned-btn');
    expect(unassignedBtn).not.toBeNull();
    act(() => { invokeReactProp(unassignedBtn, 'onClick'); });
    const assignBtn = ui.find('animation-unassigned-assign-pose-1');
    expect(assignBtn).not.toBeNull();
    act(() => { invokeReactProp(assignBtn, 'onClick'); });
    expect(ui.getLatest().cels[0]).toBe('pose-1');
    expect(ui.getLatest().unassignedCels).toBeUndefined();

    // Focus timeline and press Delete key on pose-1 again -> unassigns, then click "Delete drawing" -> permanently removes
    const rootEl = ui.find('animation-timeline')!;
    const stopPropagation = vi.fn();
    act(() => { invokeReactProp(rootEl, 'onKeyDown', { key: 'Delete', code: 'Delete', target: rootEl, preventDefault() {}, stopPropagation }); });
    // The app's own Delete clears the active layer: it must never see this one.
    expect(stopPropagation).toHaveBeenCalled();
    expect(ui.getLatest().unassignedCels).toEqual(['pose-1']);
    const deleteActionBtn2 = ui.find('animation-unassigned-delete-drawing');
    expect(deleteActionBtn2).not.toBeNull();
    act(() => { invokeReactProp(deleteActionBtn2, 'onClick'); });
    expect(ui.getLatest().unassignedCels).toBeUndefined();
    expect(Object.values(ui.getLatest().cels)).not.toContain('pose-1');
  });

  it('Item 2: Reuse Drawing Here on an empty frame warns edits apply everywhere, and Make Independent works on reused spans', () => {
    const onCelAction = vi.fn();
    const start: TimelineData = {
      ...createDefaultAnimationTimeline(layers),
      totalFrames: 12,
      currentFrame: 6, // empty frame!
      cels: { 0: 'pose-1', 1: 'pose-1', 3: 'pose-2' },
    };
    const ui = mountTimeline(start, { onCelAction });

    // Cel actions button must be enabled on empty frame because reusable drawings exist
    const menuBtn = ui.find('animation-cel-actions-btn')!;
    expect(menuBtn.disabled).toBe(false);
    act(() => { invokeReactProp(menuBtn, 'onClick'); });

    const menu = ui.find('animation-cel-actions-menu');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toMatch(/every exposure|everywhere/i);

    // Click Pose 1 in Reuse Drawing Here picker
    const reuseBtn = ui.find('animation-reuse-drawing-pose-1');
    expect(reuseBtn).not.toBeNull();
    act(() => { invokeReactProp(reuseBtn, 'onClick'); });

    expect(ui.getLatest().cels[6]).toBe('pose-1');
    expect(getCelSpans(ui.getLatest()).filter((s) => s.layerId === 'pose-1')).toHaveLength(2);

    // Now on frame 6 (reused exposure of pose-1), Make Independent is enabled
    act(() => { invokeReactProp(ui.find('animation-cel-actions-btn'), 'onClick'); });
    const makeIndepBtn = ui.find('animation-cel-action-make-independent')!;
    expect(makeIndepBtn).not.toBeNull();
    expect(makeIndepBtn.disabled).toBe(false);
    act(() => { invokeReactProp(makeIndepBtn, 'onClick'); });
    expect(onCelAction).toHaveBeenCalledWith('make-independent', 6);
  });

  it('Item 3: Move gap mode defaults to hold, remembers toggle, drags cel 6 without holes (5-9 & 10-24), and Alt flips mode', () => {
    const cels: Record<number, string> = {};
    for (let f = 0; f < 4; f++) cels[f] = 'pose-1';
    for (let f = 4; f < 8; f++) cels[f] = 'pose-2';
    for (let f = 8; f < 24; f++) cels[f] = 'pose-3';
    const start: TimelineData = {
      ...createDefaultAnimationTimeline(layers),
      totalFrames: 24,
      currentFrame: 8,
      cels,
    };
    const ui = mountTimeline(start);

    // Default toggle is hold
    const gapToggle = ui.find('animation-move-gap-toggle')!;
    expect(gapToggle).not.toBeNull();
    expect(gapToggle.getAttribute('aria-pressed')).toBe('true');

    // Drag cel at frame 8 (pose-3) right by 1 frame -> clientX: 8/24 * 720 = 240 -> 9/24 * 720 = 275
    const cel8 = ui.find('animation-cel-span-8')!;
    act(() => {
      invokeReactProp(cel8, 'onPointerDown', {
        button: 0, clientX: 245, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        preventDefault() {}, stopPropagation() {},
      });
    });
    act(() => {
      dom.win.dispatchEvent({ type: 'pointermove', clientX: 275, altKey: false });
      dom.win.dispatchEvent({ type: 'pointerup', clientX: 275, altKey: false });
    });

    // Audit example: pose-2 is now 4..8 (F5-F9, 5 frames) and pose-3 is 9..23 (F10-F24, 15 frames), totalFrames = 24!
    expect(ui.getLatest().totalFrames).toBe(24);
    expect(getCelSpans(ui.getLatest()).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['pose-1', 0, 4],
      ['pose-2', 4, 5],
      ['pose-3', 9, 15],
    ]);

    // Hold Alt while dragging pose-3 (now at frame 9) right by 1 frame -> flips to 'leave', leaving frame 9 empty!
    const cel9 = ui.find('animation-cel-span-9')!;
    act(() => {
      invokeReactProp(cel9, 'onPointerDown', {
        button: 0, clientX: 275, ctrlKey: false, metaKey: false, shiftKey: false, altKey: true,
        preventDefault() {}, stopPropagation() {},
      });
    });
    act(() => {
      dom.win.dispatchEvent({ type: 'pointermove', clientX: 305, altKey: true });
      dom.win.dispatchEvent({ type: 'pointerup', clientX: 305, altKey: true });
    });
    expect(ui.getLatest().cels[9]).toBeUndefined();
    expect(ui.getLatest().cels[10]).toBe('pose-3');

    // Toggle to 'leave' and check persistence
    act(() => { invokeReactProp(ui.find('animation-move-gap-toggle'), 'onClick'); });
    expect(ui.find('animation-move-gap-toggle')!.getAttribute('aria-pressed')).toBe('false');
    expect(dom.storage.get('aniframe:timeline:moveGapMode')).toBe('leave');
  });

  it('Item 5: AssignLayersToFramesModal configures order/start/frames/track and applies in one commit; multi-layer offer helper works', () => {
    const psdLayers: LayerItem[] = [
      makeLayer('top', 'Pose 3'),
      makeLayer('mid', 'Pose 2'),
      makeLayer('bot', 'Pose 1'),
      makeLayer('bg', 'Background'),
    ];
    expect(shouldOfferAssignLayersToFrames(psdLayers)).toBe(true);
    expect(shouldOfferAssignLayersToFrames([makeLayer('only', 'Layer 1'), makeLayer('bg', 'Background')])).toBe(false);

    const tl = createDefaultAnimationTimeline(psdLayers);
    const onApply = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root = createRoot(dom.container as unknown as Element);
      root.render(
        <AssignLayersToFramesModal
          isOpen={true}
          layers={psdLayers}
          timeline={tl}
          onApply={onApply}
          onClose={onClose}
        />
      );
    });

    // Bottom-first default assigns bot -> F1, mid -> F2, top -> F3; change framesPerLayer to 2 & startFrame to 3 (1-based)
    const startInput = dom.container.findByTestId('assign-layers-start-frame')!;
    const framesInput = dom.container.findByTestId('assign-layers-frames-each')!;
    act(() => {
      invokeReactProp(startInput, 'onChange', { target: { value: '3' } });
      invokeReactProp(framesInput, 'onChange', { target: { value: '2' } });
    });

    // Uncheck 'mid'
    const midCheck = dom.container.findByTestId('assign-layers-check-mid')!;
    act(() => { invokeReactProp(midCheck, 'onChange', { target: { checked: false } }); });

    // Confirm
    const applyBtn = dom.container.findByTestId('assign-layers-apply')!;
    act(() => { invokeReactProp(applyBtn, 'onClick'); });

    expect(onApply).toHaveBeenCalledTimes(1);
    const nextTl: TimelineData = onApply.mock.calls[0][0];
    expect(nextTl.cels[2]).toBe('bot');
    expect(nextTl.cels[3]).toBe('bot');
    expect(nextTl.cels[4]).toBe('top');
    expect(nextTl.cels[5]).toBe('top');
    expect(Object.values(nextTl.cels)).not.toContain('mid');
  });

  it('Item 6: Timeline zoom (slider + Ctrl+wheel at pointer, remembered) and cel thumbnail size (small/medium/large, remembered)', () => {
    // Pure pointer-anchor math check:
    // At scrollLeft=100, pointerOffsetX=200 (contentX=300, frame 10 at 30px/f), doubling zoom to 60px/f keeps frame 10 at pointerOffsetX=200 -> scrollLeft=400!
    expect(computeZoomedScrollLeft(100, 200, 30, 60)).toBe(400);

    const start: TimelineData = {
      ...createDefaultAnimationTimeline(layers),
      totalFrames: 24,
      currentFrame: 0,
      cels: { 0: 'pose-1', 2: 'pose-2' },
    };
    const ui = mountTimeline(start);

    // Zoom slider adjusts minWidth and persists
    const zoomSlider = ui.find('animation-zoom-slider')!;
    expect(zoomSlider).not.toBeNull();
    act(() => { invokeReactProp(zoomSlider, 'onChange', { target: { value: '60' } }); });
    const scrubber = ui.find('animation-scrubber')!;
    expect(scrubber.style.minWidth).toBe(`${24 * 60}px`);
    expect(dom.storage.get('aniframe:timeline:zoomPx')).toBe('60');

    // Ctrl+wheel on scroll container zooms in around pointer
    const scrollBox = ui.find('animation-timeline-scroll')!;
    scrollBox.scrollLeft = 120;
    const preventZoom = vi.fn();
    act(() => {
      scrollBox.dispatchEvent({
        type: 'wheel', ctrlKey: true, metaKey: false, deltaY: -100, clientX: 200,
        preventDefault: preventZoom, stopPropagation() {},
      } as unknown as Parameters<typeof scrollBox.dispatchEvent>[0]);
    });
    // Without this the whole window would zoom.
    expect(preventZoom).toHaveBeenCalled();
    expect(Number(dom.storage.get('aniframe:timeline:zoomPx'))).toBeGreaterThan(60);

    // Thumbnail size selector (small / medium / large) updates track height and persists
    const largeBtn = ui.find('animation-thumb-size-large')!;
    expect(largeBtn).not.toBeNull();
    act(() => { invokeReactProp(largeBtn, 'onClick'); });
    expect(dom.storage.get('aniframe:timeline:thumbSize')).toBe('large');
    expect(ui.find('animation-cel-track')!.getAttribute('data-thumb-size')).toBe('large');

    const smallBtn = ui.find('animation-thumb-size-small')!;
    act(() => { invokeReactProp(smallBtn, 'onClick'); });
    expect(dom.storage.get('aniframe:timeline:thumbSize')).toBe('small');
    expect(ui.find('animation-cel-track')!.getAttribute('data-thumb-size')).toBe('small');
  });
});
