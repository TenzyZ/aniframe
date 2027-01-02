import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpClientStatus } from '../../services/mcp/mcpClients';
import { mcpSession, useMcpSessionStore, type McpSessionState } from '../../services/mcp/mcpSession';
import {
  AgentAccessControl,
  AgentAccessPanel,
  AiAppList,
  linkSetups,
  type AgentAccessPanelProps,
  type AiAppListProps,
} from '../AgentAccessControl';

const linkCommand = { command: 'C:\\Apps\\Aniframe\\aniframe.exe', args: ['--mcp'] };

const apps: McpClientStatus[] = [
  { id: 'devin', name: 'Devin', installed: true, state: 'missing' },
  { id: 'claude', name: 'Claude Code', installed: true, state: 'outdated' },
  { id: 'codex', name: 'Codex', installed: true, state: 'connected' },
];

function list(props: Partial<AiAppListProps> = {}) {
  return renderToStaticMarkup(
    React.createElement(AiAppList, {
      apps, connecting: null, failed: null, connected: null, onConnect() {}, ...props,
    }),
  );
}

/** The markup of one app's row. */
const row = (html: string, id: string) =>
  html.split(`data-testid="agent-app-${id}"`)[1].split('</li>')[0];

function panel(state: Partial<McpSessionState>, props: Partial<AgentAccessPanelProps> = {}) {
  const off: McpSessionState = {
    status: 'off', link: false, linkCommand: null, docId: null, docName: null, pendingCanvas: null,
    url: null, token: null, sessionId: null, activity: [], cursorAction: null, lastEnded: null,
    error: null, agentEditsSinceCheckpoint: false,
  };
  return renderToStaticMarkup(
    React.createElement(AgentAccessPanel, {
      state: { ...off, ...state }, activeDocName: 'Walk cycle',
      onStart() {}, onStop() {}, onClose() {}, onKeepConnected() {},
      ...props,
    }),
  );
}

describe('AI app list', () => {
  it('offers Connect, Update or a quiet Connected label', () => {
    const html = list();
    expect(row(html, 'devin')).toMatch(/<button[^>]*>Connect<\/button>/);
    expect(row(html, 'claude')).toMatch(/<button[^>]*>Update<\/button>/);
    expect(row(html, 'codex')).toContain('Connected');
    expect(row(html, 'codex')).not.toContain('<button');
    expect(html).toContain('Your AI apps');
    expect(html).not.toContain('Start a new chat');
  });

  it('leaves out apps that are not installed', () => {
    const html = list({ apps: [apps[0], { ...apps[1], installed: false }] });
    expect(html).not.toContain('Claude Code');
    expect(list({ apps: apps.map((app) => ({ ...app, installed: false })) })).toBe('');
  });

  it('shows progress and lets only one app be set up at a time', () => {
    const html = list({ connecting: 'devin' });
    expect(row(html, 'devin')).toContain('Connecting...');
    expect(row(html, 'claude')).toContain('disabled=""');
  });

  it('shows a failure in its row and keeps the button', () => {
    const html = list({ failed: { id: 'devin', error: 'Error: access denied' } });
    expect(row(html, 'devin')).toContain('role="alert"');
    expect(row(html, 'devin')).toContain('Could not connect: Error: access denied');
    expect(row(html, 'devin')).toContain('<button');
    expect(row(html, 'claude')).not.toContain('role="alert"');
  });

  it('says to start a new chat after connecting', () => {
    expect(list({ connected: 'codex' })).toContain('Start a new chat in Codex to use it.');
  });
});

describe('sharing the References panel', () => {
  it('says where the pictures go, off by default, on the panel in every state', () => {
    const toggle = (html: string) => html.split('data-testid="agent-share-references"')[0].split('<').pop()! +
      html.split('data-testid="agent-share-references"')[1].split('>')[0];
    for (const state of [{}, { status: 'on' as const, link: true }, { status: 'on' as const, url: 'u', token: 't' }]) {
      const html = panel(state);
      expect(html).toContain('Share References with agents');
      expect(html).toContain('provider');
      expect(toggle(html)).toContain('aria-checked="false"');
    }
    expect(toggle(panel({ references: true }))).toContain('aria-checked="true"');
  });
});

describe('manual setup', () => {
  it('is collapsed and includes Devin', () => {
    const html = panel({ status: 'on', link: true, linkCommand, sessionId: 's' });
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('Set up another app by hand');
    expect(html).toContain('Copy for Devin');
    expect(html).toContain('agent-link-command');
    expect(linkSetups(linkCommand).devin).toBe(
      'devin mcp add --scope user aniframe "--" "C:\\Apps\\Aniframe\\aniframe.exe" --mcp',
    );
  });

  it('says that one-time HTTP access is temporary', () => {
    const html = panel({
      status: 'on', docId: 'doc-1', url: 'http://127.0.0.1:4321/mcp', token: 'secret', sessionId: 's',
    });
    expect(html).toContain('stops working when access ends');
    expect(html).toContain('Keep agents connected');
  });
});

describe('allowing agents to copy pictures into the drawing', () => {
  const toggle = (html: string) => html.split('data-testid="agent-allow-pictures"')[0].split('<').pop()! +
    html.split('data-testid="agent-allow-pictures"')[1].split('>')[0];

  it('sits below Share References with help text, off by default, in every state', () => {
    for (const state of [{}, { status: 'on' as const, link: true }, { status: 'on' as const, url: 'u', token: 't' }]) {
      const html = panel(state, { onShareReferences() {}, onAllowPictures() {} });
      expect(html).toContain('Let agents copy pictures into the drawing');
      expect(html).toContain('Off: agents look at a picture and draw it themselves. On: they may also place or copy it.');
      expect(html.indexOf('agent-share-references')).toBeGreaterThan(-1);
      expect(html.indexOf('agent-allow-pictures')).toBeGreaterThan(html.indexOf('agent-share-references'));
      expect(toggle(html)).toContain('aria-checked="false"');
      expect(toggle(html)).not.toContain('disabled=""');
    }
    expect(toggle(panel({ pictures: true }, { onAllowPictures() {} }))).toContain('aria-checked="true"');
    expect(toggle(panel({}, {}))).toContain('disabled=""');
  });
});

describe('AgentAccessPanel readability, state feedback, and hierarchy', () => {
  it('uses valid accent contrast token and makes active document primary when a doc is open', () => {
    const withDoc = panel({}, { activeDocName: 'Walk cycle', onStartNew() {} });
    expect(withDoc).not.toContain('text-ui-on-accent');
    expect(withDoc).toContain('text-ui-accent-contrast');
    expect(withDoc.indexOf('agent-access-start')).toBeLessThan(withDoc.indexOf('agent-access-new'));

    const onHome = panel({}, { activeDocName: null, onStartNew() {} });
    expect(onHome).not.toContain('text-ui-on-accent');
    expect(onHome).toContain('text-ui-accent-contrast');
  });

  it('shows errors in permanent-link state and shows starting progress when link is starting', () => {
    const linkError = panel({ status: 'off', link: true, error: 'Port busy' });
    expect(linkError).toContain('role="alert"');
    expect(linkError).toContain('Port busy');

    const linkStarting = panel({ status: 'starting', link: true });
    expect(linkStarting).toContain('role="status"');
    expect(linkStarting).toContain('Starting...');
  });

  it('shows refused activity reason inline, keeps text at least 11px, and uses accessible control markup', () => {
    const grantHtml = panel({
      status: 'on',
      docId: 'doc-1',
      docName: 'Walk cycle',
      url: 'http://127.0.0.1:4321/mcp',
      token: 'secret-token',
      sessionId: 's',
      activity: [
        { id: 1, at: Date.UTC(2026, 0, 1, 12, 0, 0), tool: 'image_import', ok: false, message: 'Copying pictures is turned off.' },
      ],
    });
    expect(grantHtml).toContain('>Copying pictures is turned off.<');
    expect(grantHtml).toContain('aria-pressed="false"');
    expect(grantHtml).not.toMatch(/text-\[(?:[0-9]|10(?:\.\d+)?)px\]/);

    const linkHtml = panel({ status: 'on', link: true, linkCommand, docId: 'doc-1', docName: 'Walk cycle', sessionId: 's' });
    expect(linkHtml).not.toMatch(/text-\[(?:[0-9]|10(?:\.\d+)?)px\]/);
  });
});

describe('Follow agent', () => {
  const on = { status: 'on' as const, link: true, sessionId: 's' };
  const handlers = { onFollow() {}, onFollowAgain() {} };
  const toggle = (html: string) => html.split('data-testid="agent-follow"')[0].split('<').pop()! +
    html.split('data-testid="agent-follow"')[1].split('>')[0];

  it('is offered with its explanation while agents have access, off by default', () => {
    for (const state of [on, { status: 'on' as const, url: 'u', token: 't', sessionId: 's' }]) {
      const html = panel(state, handlers);
      expect(html).toContain('Follow agent');
      expect(html).toContain('The screen moves in to the part an agent draws, then back out. It stops when you move the canvas or draw.');
      expect(toggle(html)).toContain('aria-checked="false"');
      expect(html).not.toContain('agent-follow-again');
      // Above the lasting settings, so it is in view without scrolling.
      expect(html.indexOf('agent-follow')).toBeLessThan(html.indexOf('agent-share-references'));
    }
    expect(panel({}, handlers)).not.toContain('data-testid="agent-follow"');
    expect(toggle(panel({ ...on, follow: true }, handlers))).toContain('aria-checked="true"');
  });

  it('says why it paused and offers to follow again, only while on', () => {
    const html = panel({ ...on, follow: true, followPaused: true }, handlers);
    expect(html).toMatch(/<p role="status"[^>]*>Paused because you moved the canvas or drew\.<\/p>/);
    expect(html).toContain('agent-follow-again');
    expect(html).toContain('Follow again');
    const off = panel({ ...on, follow: false, followPaused: true }, handlers);
    expect(off).not.toContain('Paused because');
    expect(off).not.toContain('agent-follow-again');
  });
});

class MiniNode extends EventTarget {
  nodeType = 1;
  nodeName = 'DIV';
  tagName = 'DIV';
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attrs = new Map<string, string>();
  className = '';
  disabled = false;
  type = '';
  tabIndex = -1;
  focused = false;
  ownerDocument: MiniDoc;
  style = { setProperty() {}, removeProperty() {} };

  constructor(tag: string, doc: MiniDoc) {
    super();
    this.nodeName = tag.toUpperCase();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(v, this.ownerDocument)] : []; }
  appendChild(c: MiniNode) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore(c: MiniNode, ref: MiniNode | null) {
    if (!ref) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = this.childNodes.indexOf(ref);
    c.parentNode = this;
    this.childNodes.splice(i >= 0 ? i : this.childNodes.length, 0, c);
    return c;
  }
  removeChild(c: MiniNode) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'class') this.className = String(v);
    if (k === 'disabled') this.disabled = true;
    if (k === 'tabindex') this.tabIndex = Number(v);
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  contains(node: MiniNode | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }
  override dispatchEvent(event: Event): boolean {
    if (!event.target) {
      Object.defineProperty(event, 'target', { value: this, configurable: true });
    }
    let cur: MiniNode | null = this;
    while (cur) {
      Object.defineProperty(event, 'currentTarget', { value: cur, configurable: true });
      EventTarget.prototype.dispatchEvent.call(cur, event);
      if (!event.bubbles || event.cancelBubble) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }
  findByTestId(id: string): MiniNode | null {
    if (this.attrs.get('data-testid') === id) return this;
    for (const c of this.childNodes) {
      const hit = c.findByTestId(id);
      if (hit) return hit;
    }
    return null;
  }
}

class MiniText extends MiniNode {
  nodeType = 3;
  nodeName = '#text';
  constructor(public nodeValue: string, doc: MiniDoc) { super('#text', doc); }
  get textContent() { return this.nodeValue; }
  set textContent(v: string) { this.nodeValue = v; }
}

class MiniDoc extends MiniNode {
  nodeType = 9;
  nodeName = '#document';
  body: MiniNode;
  activeElement: MiniNode | null = null;
  defaultView: unknown;
  constructor() {
    super('#document', null as unknown as MiniDoc);
    this.ownerDocument = this;
    this.body = new MiniNode('body', this);
    this.appendChild(this.body);
  }
  createElement(tag: string) { return new MiniNode(tag, this); }
  createElementNS(_ns: string, tag: string) { return new MiniNode(tag, this); }
  createTextNode(text: string) { return new MiniText(text, this); }
}

describe('AgentAccessControl wiring and keyboard focus', () => {
  let root: Root | null = null;
  afterEach(() => {
    if (root) {
      act(() => { root!.unmount(); });
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('wires the pictures switch to mcpSession.setPicturesAllowed and returns focus on Escape', () => {
    const follow = vi.spyOn(mcpSession, 'setFollow').mockImplementation(() => {});
    const again = vi.spyOn(mcpSession, 'resumeFollow').mockImplementation(() => {});
    useMcpSessionStore.setState({ status: 'on', sessionId: 's', follow: true, followPaused: true });
    const doc = new MiniDoc();
    const win = Object.assign(new EventTarget(), {
      document: doc,
      __TAURI_INTERNALS__: {},
      Node: MiniNode,
      Element: MiniNode,
      HTMLElement: MiniNode,
      HTMLIFrameElement: class {},
    });
    doc.defaultView = win;
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('Node', MiniNode);
    vi.stubGlobal('Element', MiniNode);
    vi.stubGlobal('HTMLElement', MiniNode);
    vi.stubGlobal('HTMLIFrameElement', win.HTMLIFrameElement);
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

    const spy = vi.spyOn(mcpSession, 'setPicturesAllowed').mockImplementation(() => {});
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
    act(() => {
      root!.render(React.createElement(AgentAccessControl));
    });

    const trigger = host.findByTestId('agent-access-button')!;
    act(() => {
      trigger.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const dialog = host.findByTestId('agent-access-panel');
    expect(dialog).not.toBeNull();
    expect(doc.activeElement).toBe(dialog);

    const picturesToggle = host.findByTestId('agent-allow-pictures');
    expect(picturesToggle).not.toBeNull();
    act(() => {
      picturesToggle!.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(spy).toHaveBeenCalledWith(true);
    act(() => {
      host.findByTestId('agent-follow-again')!.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(again).toHaveBeenCalled();
    act(() => {
      host.findByTestId('agent-follow')!.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(follow).toHaveBeenCalledWith(false);

    act(() => {
      const esc = Object.assign(new Event('keydown', { bubbles: true }), { key: 'Escape' });
      win.dispatchEvent(esc);
    });
    expect(host.findByTestId('agent-access-panel')).toBeNull();
    expect(doc.activeElement).toBe(trigger);
  });
});
