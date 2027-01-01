import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogModal } from '../ConfirmDialogModal';
import { DeleteDocumentModal } from '../DeleteDocumentModal';
import { FirstTimeNameModal } from '../FirstTimeNameModal';
import { LTExtractionModal } from '../LTExtractionModal';
import { AutoActionPanel } from '../AutoActionPanel';
import { AnimationTimeline } from '../AnimationTimeline';
import { TrackName } from '../AnimationTrackRows';
import { RightSidebar } from '../RightSidebar';
import { IconButton, SegmentedControl } from '../ui';

const REPO_ROOT = path.resolve(
  (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? '.'
);
import { autoActionStoreActions, uiStoreActions, useAutoActionStore, useUiStore } from '../../stores';
import { createDefaultAnimationTimeline } from '../../utils/animationEngine';
import type { LayerItem } from '../../types/editor';

class MiniNode extends EventTarget {
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;
  static COMMENT_NODE = 8;
  static DOCUMENT_NODE = 9;
}

class MiniText extends MiniNode {
  nodeType = 3;
  nodeName = '#text';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {
    super();
  }
}

class MiniComment extends MiniNode {
  nodeType = 8;
  nodeName = '#comment';
  parentNode: MiniEl | null = null;
  constructor(public nodeValue: string, public ownerDocument: MiniDoc) {
    super();
  }
}

class MiniEl extends MiniNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniEl | null = null;
  childNodes: Array<MiniEl | MiniText | MiniComment> = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  className = '';
  disabled = false;
  type = '';
  id = '';
  tabIndex = -1;
  private _value = '';

  constructor(tag: string, public ownerDocument: MiniDoc) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
  }

  get options(): MiniEl[] {
    return this.children.filter((c) => c.tagName === 'OPTION');
  }

  get selectedIndex(): number {
    const idx = this.options.findIndex((o) => o.value === this._value);
    return idx >= 0 ? idx : 0;
  }
  set selectedIndex(_idx: number) {}

  get isConnected(): boolean {
    let cur: MiniEl | null = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get children(): MiniEl[] {
    return this.childNodes.filter((c): c is MiniEl => c instanceof MiniEl);
  }
  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof MiniText ? c.nodeValue : c instanceof MiniEl ? c.textContent : ''))
      .join('');
  }
  set textContent(v: string) {
    this.childNodes = v ? [new MiniText(v, this.ownerDocument)] : [];
  }

  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event('focus', { bubbles: false }));
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  select() {}

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const c of this.childNodes) {
      if (c === target) return true;
      if (c instanceof MiniEl && c.contains(target)) return true;
    }
    return false;
  }

  appendChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniEl | MiniText | MiniComment>(
    child: T,
    ref: MiniEl | MiniText | MiniComment | null
  ): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniEl | MiniText | MiniComment>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'id') this.id = String(v);
    if (k === 'tabindex') this.tabIndex = Number(v);
    if (k === 'disabled') this.disabled = true;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }

  getAttribute(k: string): string | null {
    if (k === 'class') return this.className || this.attrs.get(k) || null;
    if (k === 'id') return this.id || this.attrs.get(k) || null;
    return this.attrs.get(k) ?? null;
  }

  hasAttribute(k: string): boolean {
    return this.attrs.has(k) || (k === 'disabled' && this.disabled);
  }

  override dispatchEvent(ev: Event): boolean {
    const chain: EventTarget[] = [];
    let cur: MiniEl | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    chain.push(this.ownerDocument);
    Object.defineProperty(ev, 'target', { value: this, configurable: true });
    for (let i = chain.length - 1; i >= 0; i--) {
      Object.defineProperty(ev, 'currentTarget', { value: chain[i], configurable: true });
      EventTarget.prototype.dispatchEvent.call(chain[i], ev);
    }
    return !ev.defaultPrevented;
  }
}

class MiniDoc extends EventTarget {
  nodeType = 9;
  documentElement: MiniEl;
  body: MiniEl;
  activeElement: MiniEl;
  defaultView: unknown = null;

  constructor() {
    super();
    this.documentElement = new MiniEl('html', this);
    this.body = new MiniEl('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string) {
    return new MiniEl(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniEl(tag, this);
  }
  createTextNode(text: string) {
    return new MiniText(text, this);
  }
  createComment(text: string) {
    return new MiniComment(text, this);
  }
}

function walkEls(root: MiniEl): MiniEl[] {
  const out: MiniEl[] = [];
  const visit = (el: MiniEl) => {
    out.push(el);
    for (const c of el.children) visit(c);
  };
  visit(root);
  return out;
}

function makeLayer(id: string, name: string, overrides: Partial<LayerItem> = {}): LayerItem {
  return {
    id,
    name,
    type: 'raster',
    parentId: null,
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    alphaLocked: false,
    clipped: false,
    ...overrides,
  };
}

function makeKeyEvent(key: string): Event {
  return Object.assign(new Event('keydown', { cancelable: true }), { key, isComposing: false });
}

describe('UI/UX Accessibility Audit — dialogs, ARIA, targets, feedback, text sizes', () => {
  let doc: MiniDoc;
  let win: EventTarget;
  let root: Root | null = null;
  let host: MiniEl;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDoc();
    win = new EventTarget();
    const MiniIFrame = class MiniIFrame {};
    (win as unknown as Record<string, unknown>).document = doc;
    (win as unknown as Record<string, unknown>).HTMLIFrameElement = MiniIFrame;
    doc.defaultView = win;
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Node', { value: MiniNode, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Element', { value: MiniEl, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLElement', { value: MiniEl, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'HTMLIFrameElement', { value: MiniIFrame, configurable: true, writable: true });
    host = doc.createElement('div');
    doc.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    uiStoreActions.resolveAppDialog(false);
  });

  it('LTExtractionModal exposes dialog ARIA, aria-pressed toggles, and returns focus to trigger on close', () => {
    const trigger = doc.createElement('button');
    doc.body.appendChild(trigger);
    trigger.focus();
    expect(doc.activeElement).toBe(trigger);

    const onClose = vi.fn();
    root = createRoot(host as unknown as Element);

    act(() => {
      root!.render(
        <LTExtractionModal
          isOpen
          modelName="Robot.glb"
          dimensions={{ width: 800, height: 600 }}
          isExtracting={false}
          onRenderPreview={async () => null}
          onExtract={() => {}}
          onClose={onClose}
        />
      );
    });

    const els = walkEls(host);
    const dialog = els.find((el) => el.getAttribute('data-testid') === 'lt-extraction-modal');
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('aria-labelledby')).toBeTruthy();

    const modeBtn = els.find((el) => el.tagName === 'BUTTON' && el.textContent.includes('Line + Tone'));
    expect(modeBtn?.getAttribute('aria-pressed')).toBe('true');

    expect(doc.activeElement === trigger).toBe(false);
    expect(dialog?.contains(doc.activeElement)).toBe(true);

    act(() => {
      root!.render(
        <LTExtractionModal
          isOpen={false}
          modelName="Robot.glb"
          dimensions={{ width: 800, height: 600 }}
          isExtracting={false}
          onRenderPreview={async () => null}
          onExtract={() => {}}
          onClose={onClose}
        />
      );
    });
    expect(doc.activeElement === trigger).toBe(true);
  });

  it('FirstTimeNameModal dismisses with default name on Escape and restores focus', () => {
    const trigger = doc.createElement('button');
    doc.body.appendChild(trigger);
    trigger.focus();

    const onSaveName = vi.fn();
    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(<FirstTimeNameModal isOpen onSaveName={onSaveName} />);
    });

    act(() => {
      win.dispatchEvent(makeKeyEvent('Escape'));
    });
    expect(onSaveName).toHaveBeenCalledWith('Artist');

    act(() => {
      root!.render(<FirstTimeNameModal isOpen={false} onSaveName={onSaveName} />);
    });
    expect(doc.activeElement === trigger).toBe(true);
  });

  it('ConfirmDialogModal and DeleteDocumentModal return focus to their trigger on Escape close', () => {
    const trigger = doc.createElement('button');
    doc.body.appendChild(trigger);
    trigger.focus();

    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(<ConfirmDialogModal />);
    });

    act(() => {
      void uiStoreActions.confirmDialog({
        title: 'Delete Action',
        message: 'Delete this action?',
        variant: 'danger',
      });
    });

    const dialog = walkEls(host).find((el) => el.getAttribute('data-testid') === 'app-confirm-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog?.contains(doc.activeElement)).toBe(true);

    act(() => {
      win.dispatchEvent(makeKeyEvent('Escape'));
    });
    expect(doc.activeElement === trigger).toBe(true);

    const onClose = vi.fn();
    act(() => {
      root!.render(
        <DeleteDocumentModal
          isOpen
          document={{
            id: 'doc-1',
            title: 'Walk Cycle',
            path: 'C:/walk.ink',
            size: 1024,
            lastOpened: Date.now(),
            isStarred: false,
          }}
          onClose={onClose}
          onHideFromApp={() => {}}
          onPermanentlyDelete={() => {}}
        />
      );
    });
    expect(doc.activeElement === trigger).toBe(false);

    act(() => {
      root!.render(
        <DeleteDocumentModal
          isOpen={false}
          document={null}
          onClose={onClose}
          onHideFromApp={() => {}}
          onPermanentlyDelete={() => {}}
        />
      );
    });
    expect(doc.activeElement === trigger).toBe(true);
  });

  it('AutoActionPanel exposes expand button ARIA, explains disabled play reason, and confirms action deletion', () => {
    const created = autoActionStoreActions.createAction('Clean Ink');
    const id = created.id;
    const getActiveActions = () => {
      const state = useAutoActionStore.getState();
      const set = state.sets.find((s) => s.id === state.activeSetId) ?? state.sets[0];
      return set?.actions ?? [];
    };
    expect(getActiveActions().some((a) => a.id === id)).toBe(true);

    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(
        <AutoActionPanel
          hasOpenDocument={false}
          onPlayAction={() => {}}
        />
      );
    });

    const buttons = walkEls(host).filter((el) => el.tagName === 'BUTTON');
    const expandBtn = buttons.find((b) => b.getAttribute('aria-expanded') !== null);
    expect(expandBtn?.getAttribute('aria-label')).toBeTruthy();
    expect(expandBtn?.className).toContain('w-6');
    expect(expandBtn?.className).toContain('h-6');

    const playBtn = buttons.find((b) => (b.getAttribute('aria-label') || '').includes('Play'));
    expect(playBtn?.disabled).toBe(true);
    expect(playBtn?.getAttribute('title')).toMatch(/Open a document/i);

    const deleteBtn = buttons.find((b) => (b.getAttribute('aria-label') || b.getAttribute('title') || '').includes('Delete Action'));
    expect(deleteBtn?.getAttribute('aria-label')).toBeTruthy();
    act(() => {
      deleteBtn?.dispatchEvent(new Event('click', { bubbles: true }));
    });

    // Must ask for confirmation rather than deleting silently
    expect(useUiStore.getState().appDialog.isOpen).toBe(true);
    expect(getActiveActions().some((a) => a.id === id)).toBe(true);

    // Clean up store action
    act(() => {
      uiStoreActions.resolveAppDialog(false);
    });
    autoActionStoreActions.deleteAction(id);
  });

  it('IconButton xs and SegmentedControl xs meet 24px target size and >=10px text without focus:outline-none', () => {
    const iconHtml = renderToStaticMarkup(<IconButton size="xs" title="Add Layer" icon={<span />} />);
    expect(iconHtml).toContain('w-6 h-6');
    expect(iconHtml).not.toContain('focus:outline-none');

    const segHtml = renderToStaticMarkup(
      <SegmentedControl
        size="xs"
        aria-label="Mode"
        value="a"
        onChange={() => {}}
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ]}
      />
    );
    expect(segHtml).toContain('h-6');
    expect(segHtml).toContain('text-[10px]');
    expect(segHtml).not.toContain('text-[9.5px]');
    expect(segHtml).not.toContain('focus:outline-none');
  });

  it('TrackName buttons and AnimationTimeline transport & cel controls meet 24px target size with accessible names', () => {
    const trackHtml = renderToStaticMarkup(
      <TrackName
        trackId="t1"
        name="Ink"
        draft={null}
        active
        tall={false}
        hidden={false}
        canDelete
        handlers={{
          onActivate: () => {},
          onStartRename: () => {},
          onRenameDraft: () => {},
          onFinishRename: () => {},
          onToggleHidden: () => {},
          onDelete: () => {},
        }}
      />
    );
    expect(trackHtml).toContain('data-testid="animation-track-rename-t1"');
    expect(trackHtml).toContain('w-6 h-6');

    const layer = makeLayer('cel-1', 'Cel 1');
    const timeline = { ...createDefaultAnimationTimeline([layer]), totalFrames: 12 };
    const tlHtml = renderToStaticMarkup(
      <AnimationTimeline
        timeline={timeline}
        onChangeTimeline={() => {}}
        layers={[layer]}
        dimensions={{ width: 800, height: 600 }}
        onAddCel={() => {}}
        onSelectCelLayer={() => {}}
        activeLayerId={layer.id}
        onClose={() => {}}
      />
    );
    expect(tlHtml).toContain('aria-label="First Frame"');
    expect(tlHtml).toContain('aria-label="Previous Frame"');
    expect(tlHtml).toContain('aria-label="Next Frame"');
    expect(tlHtml).toContain('aria-label="Close Timeline Dock"');
    expect(tlHtml).not.toMatch(/data-testid="animation-cel-(?:duration|move)[^"]*"[^>]*class="[^"]*w-4 h-4/);
    expect(tlHtml).not.toContain('text-[9px]');
  });

  it('RightSidebar exposes folder expand ARIA and explains disabled Mask/Styles buttons on folders', () => {
    const folder = makeLayer('folder-1', 'Sketch Folder', { type: 'folder', collapsed: false });
    const html = renderToStaticMarkup(
      <RightSidebar
        primaryColor="#000000"
        secondaryColor="#ffffff"
        onPrimaryColorChange={() => {}}
        onSecondaryColorChange={() => {}}
        onSwapColors={() => {}}
        recentColors={[]}
        historyList={[]}
        historyIndex={-1}
        onJumpToHistory={() => {}}
        canUndo={false}
        canRedo={false}
        onUndo={() => {}}
        onRedo={() => {}}
        layers={[folder]}
        activeLayerId={folder.id}
        onSelectLayer={() => {}}
        onAddLayer={() => {}}
        onDuplicateLayer={() => {}}
        onDeleteLayer={() => {}}
        onToggleVisibility={() => {}}
        onSetOpacity={() => {}}
        onSetBlendMode={() => {}}
        onToggleLock={() => {}}
        onToggleAlphaLock={() => {}}
        onToggleClipping={() => {}}
        onToggleCollapse={() => {}}
        onRenameLayer={() => {}}
        onMoveLayerToFolder={() => {}}
        onReorderLayers={() => {}}
        onAddLayerMask={() => {}}
        onOpenLayerStylesModal={() => {}}
        dockedMode="layers"
      />
    );
    expect(html).toContain('aria-label="Collapse folder"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('Masks can only be added to non-folder layers'); // folders take masks
    expect(html).toContain('Layer styles are not available on folders or adjustment layers');
    expect(html).not.toContain('text-[9px]');
    expect(html).not.toContain('text-[9.5px]');
  });

  it('uses only theme colours that exist', () => {
    // A misspelt name makes no CSS rule, so the text keeps the colour it inherits, such as pale on yellow.
    const css = fs.readFileSync(path.resolve(REPO_ROOT, 'src/index.css'), 'utf8') as string;
    const known = new Set([...css.matchAll(/--color-(ui-[a-z-]+)\s*:/g)].map((match) => match[1]));
    expect(known.has('ui-accent-contrast')).toBe(true);
    const unknown: string[] = [];
    const scan = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') scan(full);
        } else if (entry.name.endsWith('.tsx')) {
          const src = fs.readFileSync(full, 'utf8') as string;
          for (const match of src.matchAll(/(?<![\w-])(?:bg|text|border|ring|fill|stroke|accent|outline|placeholder)-(ui-[a-z-]+)/g)) {
            if (!known.has(match[1])) unknown.push(`${path.relative(REPO_ROOT, full)}: ${match[0]}`);
          }
        }
      }
    };
    scan(path.resolve(REPO_ROOT, 'src'));
    expect(unknown).toEqual([]);
  });

  it('has zero <=8.5px text across all owned components and zero <10px text in priority panels and dialogs', () => {
    const rootDir = path.resolve(REPO_ROOT, 'src/components');
    const tinyHits: string[] = [];

    const walkFiles = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === '__tests__') continue;
          walkFiles(full);
        } else if (entry.name.endsWith('.tsx') && entry.name !== 'AgentCursorOverlay.tsx') {
          const src = fs.readFileSync(full, 'utf8');
          for (const match of src.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
            if (Number(match[1]) <= 8.5) {
              tinyHits.push(`${path.relative(REPO_ROOT, full)}: ${match[0]}`);
            }
          }
        }
      }
    };
    walkFiles(rootDir);
    expect(tinyHits).toEqual([]);

    const priorityFiles = [
      'src/components/AgentAccessControl.tsx',
      'src/components/AnimationTimeline.tsx',
      'src/components/AnimationTrackRows.tsx',
      'src/components/AnimationDrawingStrip.tsx',
      'src/components/RightSidebar.tsx',
      'src/components/AutoActionPanel.tsx',
      'src/components/SettingsModal.tsx',
      'src/components/PerformanceSettingsTab.tsx',
      'src/components/ConfirmDialogModal.tsx',
      'src/components/DeleteDocumentModal.tsx',
      'src/components/CloseConfirmModal.tsx',
      'src/components/FirstTimeNameModal.tsx',
      'src/components/LTExtractionModal.tsx',
      'src/components/NewCanvasModal.tsx',
      'src/components/ResizeCanvasModal.tsx',
      'src/components/TimelapseExportModal.tsx',
      'src/components/SimpleToneModal.tsx',
      'src/components/HostModal.tsx',
    ];
    const subTenPriority: string[] = [];
    for (const rel of priorityFiles) {
      const src = fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
      for (const match of src.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
        if (Number(match[1]) < 10) {
          subTenPriority.push(`${rel}: ${match[0]}`);
        }
      }
    }
    expect(subTenPriority).toEqual([]);

    const subViewSrc = fs.readFileSync(path.resolve(REPO_ROOT, 'src/components/SubViewPanel.tsx'), 'utf8');
    expect(subViewSrc).toContain('role="alert"');
    expect(subViewSrc).toContain("aria-label={t('Dismiss error')}");
  });
});
