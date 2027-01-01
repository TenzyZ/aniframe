import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectAgentCamera } from '../../../hooks/useAgentCamera';
import {
  clampPanToViewport,
  MAX_ZOOM,
  VIEWPORT_FIT_PADDING,
  type CameraSubscriber,
  type CameraTransformState,
  type CanvasNavigationHandle,
} from '../../../hooks/useCanvasNavigation';
import { useDocumentStore } from '../../../stores';
import { recoveryService } from '../../recoveryService';
import {
  cameraForArea,
  cameraForRequest,
  createAgentCamera,
  visibleArea,
  type AgentCameraDeps,
} from '../agentCamera';
import { mcpSession, useMcpSessionStore } from '../mcpSession';
import { ToolError, type McpCrop } from '../mcpToolKit';

const VP = { width: 1000, height: 800 };
const DOC = { width: 2000, height: 1000 };
const START: CameraTransformState = { pan: { x: 500, y: 400 }, zoom: 0.45, rotation: 0, flipX: false, flipY: false };

/** Where a document point lands on screen, worked out apart from the code under test. */
function toScreen(cam: CameraTransformState, x: number, y: number, doc = DOC) {
  const dx = (x - doc.width / 2) * (cam.flipX ? -1 : 1);
  const dy = (y - doc.height / 2) * (cam.flipY ? -1 : 1);
  const a = (cam.rotation * Math.PI) / 180;
  return {
    x: cam.pan.x + cam.zoom * (dx * Math.cos(a) - dy * Math.sin(a)),
    y: cam.pan.y + cam.zoom * (dx * Math.sin(a) + dy * Math.cos(a)),
  };
}

const corners = (r: McpCrop) => [
  [r.x, r.y], [r.x + r.width, r.y], [r.x, r.y + r.height], [r.x + r.width, r.y + r.height],
];

/** The box of an area on screen. */
function onScreen(cam: CameraTransformState, area: McpCrop, doc = DOC) {
  const points = corners(area).map(([x, y]) => toScreen(cam, x, y, doc));
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

function expectInWindow(cam: CameraTransformState, area: McpCrop, vp = VP) {
  const box = onScreen(cam, area);
  expect(box.left).toBeGreaterThanOrEqual(-0.5);
  expect(box.top).toBeGreaterThanOrEqual(-0.5);
  expect(box.right).toBeLessThanOrEqual(vp.width + 0.5);
  expect(box.bottom).toBeLessThanOrEqual(vp.height + 0.5);
}

/** The zoom at which the whole canvas fits the window. */
const FIT_ZOOM = Math.min((VP.width - VIEWPORT_FIT_PADDING) / DOC.width, (VP.height - VIEWPORT_FIT_PADDING) / DOC.height);

describe('view maths', () => {
  const area = { x: 1500, y: 100, width: 200, height: 400 };

  it('fits an area in the window with a little margin, as large as it goes', () => {
    const cam = cameraForArea(area, VP, DOC, START);
    expectInWindow(cam, area);
    const box = onScreen(cam, area);
    expect(box.bottom - box.top).toBeCloseTo(VP.height - VIEWPORT_FIT_PADDING, 3);
    expect((box.left + box.right) / 2).toBeCloseTo(VP.width / 2, 3);
    expect((box.top + box.bottom) / 2).toBeCloseTo(VP.height / 2, 3);
  });

  it('keeps the rotation and flip, and fits the rotated box of the area', () => {
    const turned = { ...START, rotation: 30, flipX: true };
    const cam = cameraForArea(area, VP, DOC, turned);
    expect(cam).toMatchObject({ rotation: 30, flipX: true, flipY: false });
    expectInWindow(cam, area);
    const box = onScreen(cam, area);
    const fills = Math.max(
      (box.right - box.left) / (VP.width - VIEWPORT_FIT_PADDING),
      (box.bottom - box.top) / (VP.height - VIEWPORT_FIT_PADDING),
    );
    expect(fills).toBeCloseTo(1, 3);
  });

  it('keeps the zoom inside its limits', () => {
    expect(cameraForArea({ x: 10, y: 10, width: 1, height: 1 }, VP, DOC, START).zoom).toBe(MAX_ZOOM);
  });

  it('keeps the centre when only the zoom is given, and the zoom when only the centre is', () => {
    const zoomed = cameraForRequest({ zoom: 2 }, VP, DOC, START);
    expect(zoomed.zoom).toBe(2);
    expect(toScreen(zoomed, 1000, 500)).toEqual({ x: 500, y: 400 });

    const moved = cameraForRequest({ center: { x: 300, y: 200 } }, VP, DOC, START);
    expect(moved.zoom).toBe(START.zoom);
    expect(toScreen(moved, 300, 200).x).toBeCloseTo(500);
    expect(toScreen(moved, 300, 200).y).toBeCloseTo(400);
  });

  it('turns and flips about the middle of the window when nothing else is given', () => {
    const looking = cameraForRequest({ zoom: 2, center: { x: 300, y: 200 } }, VP, DOC, START);
    const turned = cameraForRequest({ rotation: 90, flipY: true }, VP, DOC, looking);
    expect(turned).toMatchObject({ zoom: 2, rotation: 90, flipY: true, flipX: false });
    expect(toScreen(turned, 300, 200).x).toBeCloseTo(500);
    expect(toScreen(turned, 300, 200).y).toBeCloseTo(400);
  });

  it('shows the whole canvas for fit, turned and flipped as asked', () => {
    const cam = cameraForRequest({ fit: true, rotation: 30, flipX: true }, VP, DOC, { ...START, zoom: 8 });
    expect(cam).toMatchObject({ rotation: 30, flipX: true });
    expectInWindow(cam, { x: 0, y: 0, ...DOC });
  });

  it('reports the part in view as whole document pixels inside the canvas', () => {
    const all = visibleArea(cameraForRequest({ fit: true }, VP, DOC, START), VP, DOC);
    expect(all).toEqual({ x: 0, y: 0, width: 2000, height: 1000 });

    const part = visibleArea(cameraForRequest({ zoom: 3, center: { x: 1000, y: 500 } }, VP, DOC, START), VP, DOC);
    expect(part).toEqual({ x: 833, y: 367, width: 334, height: 266 });

    const turned = visibleArea(cameraForRequest({ zoom: 3, center: { x: 1000, y: 500 }, rotation: 90 }, VP, DOC, START), VP, DOC);
    expect(turned).toEqual({ x: 867, y: 333, width: 266, height: 334 });
  });
});

/** A window, a document and a clock, with the camera clamped as the editor clamps it. */
function world() {
  const state = {
    camera: { ...START, pan: { ...START.pan } } as CameraTransformState,
    viewport: { ...VP },
    doc: { id: 'doc-1', ...DOC },
    time: 10_000,
    follow: true,
    instant: false,
    drawing: false,
    /** Stands for a clamp that keeps the camera from reaching where it is sent. */
    wall: Infinity,
  };
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { at: number; run: () => void }>();
  let ids = 0;
  const sets: CameraTransformState[] = [];
  const pauseFollow = vi.fn(() => { state.follow = false; });
  const deps: AgentCameraDeps = {
    getCamera: () => ({ ...state.camera, pan: { ...state.camera.pan } }),
    setCamera: (cam) => {
      const pan = clampPanToViewport(cam.pan, cam.zoom, cam.rotation, state.doc, state.viewport.width, state.viewport.height);
      state.camera = { ...cam, pan: { x: Math.min(pan.x, state.wall), y: pan.y } };
      sets.push(state.camera);
    },
    viewport: () => ({ ...state.viewport }),
    document: () => ({ ...state.doc }),
    now: () => state.time,
    requestFrame: (run) => { frames.set(++ids, run); return ids; },
    cancelFrame: (id) => { frames.delete(id as number); },
    setTimer: (run, ms) => { timers.set(++ids, { at: state.time + ms, run }); return ids; },
    clearTimer: (id) => { timers.delete(id as number); },
    instant: () => state.instant,
    following: () => state.follow,
    pauseFollow,
    drawing: () => state.drawing,
  };
  const controller = createAgentCamera(deps);
  const tick = () => {
    state.time += 16;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= state.time) { timers.delete(id); timer.run(); }
    }
    for (const [id, run] of [...frames]) { frames.delete(id); run(); }
  };
  const advance = (ms: number) => { for (let t = 0; t < ms; t += 16) tick(); };
  /** A call that draws over `area`, with its two paths as the cursor gets them. */
  const started = new Set<string>();
  const draw = (id: string, area: McpCrop, cursor: 1 | 2 = 1) => {
    if (!started.has(id)) controller.callStarted(id, state.doc.id);
    started.add(id);
    controller.cursor({
      requestId: id,
      cursor,
      steps: [
        [{ x: area.x, y: area.y }, { x: area.x + area.width, y: area.y }],
        [{ x: area.x, y: area.y + area.height }, { x: area.x + area.width, y: area.y + area.height }],
      ],
    });
  };
  /** The artist moves the view by their own input: the camera changes, then says so. */
  const artistPans = () => {
    controller.input();
    state.camera = { ...state.camera, pan: { x: state.camera.pan.x + 40, y: state.camera.pan.y } };
    controller.cameraChanged(deps.getCamera(), 'user');
  };
  return { state, controller, deps, sets, frames, timers, pauseFollow, advance, tick, draw, artistPans };
}

const PART = { x: 200, y: 200, width: 200, height: 160 };
const OTHER = { x: 1500, y: 600, width: 200, height: 160 };
const wholeShown = (cam: CameraTransformState) => Math.abs(cam.zoom - FIT_ZOOM) < 1e-3;

describe('Follow agent', () => {
  it('glides in to the drawn part, holds, then glides out to the whole canvas', () => {
    const w = world();
    w.draw('r1', PART);
    expect(w.sets).toHaveLength(0);
    w.tick();
    const first = w.state.camera.zoom;
    w.advance(1600);
    const close = w.state.camera;
    expect(first).toBeGreaterThan(START.zoom);
    expect(first).toBeLessThan(close.zoom);
    // The part with a quarter of itself around it.
    expectInWindow(close, { x: 150, y: 160, width: 300, height: 240 });
    expect(close.zoom).toBeCloseTo((VP.height - VIEWPORT_FIT_PADDING) / 240, 3);

    w.controller.callEnded('r1');
    w.advance(1100);
    expect(w.state.camera).toEqual(close);
    w.advance(2000);
    expect(wholeShown(w.state.camera)).toBe(true);
    expect(w.frames.size).toBe(0);
  });

  it('goes straight to a second part without going out between', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(1000);
    w.controller.callEnded('r1');
    w.advance(600);
    const from = w.sets.length;
    w.draw('r2', OTHER);
    w.advance(1600);
    expect(Math.min(...w.sets.slice(from).map((c) => c.zoom))).toBeGreaterThan(FIT_ZOOM * 2);
    expectInWindow(w.state.camera, OTHER);
    // The first call's hold must not send it out now.
    w.advance(1000);
    expectInWindow(w.state.camera, OTHER);
  });

  it('frames all paths in flight together', () => {
    const w = world();
    w.draw('r1', PART, 1);
    w.draw('r1', { x: 600, y: 500, width: 100, height: 100 }, 2);
    w.advance(1600);
    expectInWindow(w.state.camera, PART);
    expectInWindow(w.state.camera, { x: 600, y: 500, width: 100, height: 100 });
  });

  it('shows the whole canvas for a part that covers most of it, and never passes 800 %', () => {
    const big = world();
    big.draw('r1', { x: 100, y: 100, width: 1200, height: 600 });
    big.advance(1600);
    expect(wholeShown(big.state.camera)).toBe(true);

    const dot = world();
    dot.draw('r1', { x: 900, y: 500, width: 2, height: 2 });
    dot.advance(1600);
    expect(dot.state.camera.zoom).toBeLessThanOrEqual(8);
    // 24 px of canvas on every side.
    expectInWindow(dot.state.camera, { x: 876, y: 476, width: 50, height: 50 });
  });

  it('goes back out at once when the call was refused', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(300);
    w.controller.cursor({ requestId: 'r1', cursor: 1, steps: [] });
    w.controller.callEnded('r1');
    w.advance(900);
    expect(wholeShown(w.state.camera)).toBe(true);
  });

  it('uses the changed box of a tool that draws without a path', () => {
    const w = world();
    w.controller.callStarted('r1', 'doc-1');
    w.controller.cursor({ requestId: 'r1', cursor: 1, steps: [] });
    w.controller.callEnded('r1', OTHER);
    w.advance(900);
    expectInWindow(w.state.camera, OTHER);
    expect(w.state.camera.zoom).toBeGreaterThan(2);
    w.advance(1600);
    expect(wholeShown(w.state.camera)).toBe(true);
  });

  it('keeps the rotation and flip on the way in and out', () => {
    const w = world();
    w.state.camera = { ...w.state.camera, rotation: 30, flipX: true };
    w.draw('r1', PART);
    w.advance(1600);
    expect(w.state.camera).toMatchObject({ rotation: 30, flipX: true });
    expectInWindow(w.state.camera, PART);
    w.controller.callEnded('r1');
    w.advance(3000);
    expect(w.state.camera).toMatchObject({ rotation: 30, flipX: true });
    expectInWindow(w.state.camera, { x: 0, y: 0, ...DOC });
  });

  it('moves nothing while off or paused, or for a document that is not on screen', () => {
    const off = world();
    off.state.follow = false;
    off.draw('r1', PART);
    off.advance(500);
    off.controller.callEnded('r1', PART);
    off.advance(3000);
    expect(off.sets).toHaveLength(0);

    const other = world();
    other.controller.callStarted('r1', 'doc-2');
    other.controller.cursor({ requestId: 'r1', cursor: 1, steps: [[{ x: 1, y: 1 }]] });
    other.controller.callEnded('r1', PART);
    other.advance(3000);
    expect(other.sets).toHaveLength(0);
  });

  it('does not go out after the switch was turned off during the hold', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(1000);
    w.controller.callEnded('r1');
    w.state.follow = false;
    const close = w.state.camera;
    w.advance(3000);
    expect(w.state.camera).toEqual(close);
  });

  it('jumps instead of gliding when motion is reduced or the page is hidden', () => {
    const w = world();
    w.state.instant = true;
    w.draw('r1', PART);
    expect(w.sets).toHaveLength(1);
    expectInWindow(w.state.camera, PART);
    expect(w.frames.size).toBe(0);
  });

  it('ends a glide that can never arrive', () => {
    const w = world();
    w.state.wall = 450;
    w.draw('r1', PART);
    w.advance(1400);
    expect(w.frames.size).toBe(1);
    w.advance(300);
    expect(w.frames.size).toBe(0);
  });
});

describe('the artist takes over', () => {
  const takeovers: Array<[string, (w: ReturnType<typeof world>) => void]> = [
    ['the wheel on the canvas', (w) => w.controller.canvasWheel()],
    ['a pen gesture in the engine', (w) => w.controller.cameraChanged({ ...w.state.camera, zoom: 3 }, 'native')],
    ['drawing', (w) => w.controller.takeover(false)],
    ['a zoom button or the Navigator', (w) => w.artistPans()],
  ];

  it.each(takeovers)('%s stops the very next frame, and it stays stopped', (_name, act) => {
    const w = world();
    w.draw('r1', PART);
    w.advance(64);
    act(w);
    const stopped = w.sets.length;
    w.advance(64);
    expect(w.sets).toHaveLength(stopped);
    expect(w.pauseFollow).toHaveBeenCalled();
    w.draw('r2', OTHER);
    w.controller.callEnded('r1');
    w.controller.callEnded('r2', OTHER);
    w.advance(3000);
    expect(w.sets).toHaveLength(stopped);
    expect(w.timers.size).toBe(0);
  });

  it('cancels the way back out', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(1000);
    w.controller.callEnded('r1');
    expect(w.timers.size).toBe(1);
    w.controller.canvasWheel();
    expect(w.timers.size).toBe(0);
  });

  it('pauses while the agent thinks between calls, but not when no agent has been at work', () => {
    const w = world();
    w.controller.canvasWheel();
    w.controller.takeover(false);
    expect(w.pauseFollow).not.toHaveBeenCalled();
    w.draw('r1', PART);
    w.controller.callEnded('r1');
    w.advance(30_000);
    w.controller.canvasWheel();
    expect(w.pauseFollow).toHaveBeenCalledTimes(1);
    w.advance(120_000);
    w.controller.canvasWheel();
    expect(w.pauseFollow).toHaveBeenCalledTimes(1);
  });

  it('is noticed even before the camera has said so', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(64);
    w.controller.input();
    w.state.camera = { ...w.state.camera, pan: { x: 10, y: 10 } };
    w.tick();
    expect(w.state.camera.pan).toEqual({ x: 10, y: 10 });
    expect(w.pauseFollow).toHaveBeenCalled();
  });

  it('is not a camera change without input, as when a document opens', () => {
    const w = world();
    w.state.time += 60_000;
    w.state.camera = { ...w.state.camera, zoom: 1 };
    w.controller.cameraChanged(w.deps.getCamera(), 'user');
    expect(w.pauseFollow).not.toHaveBeenCalled();
  });

  it('is not the view resetting after a click opened another document or resized one', () => {
    const w = world();
    w.controller.input();
    w.state.doc = { id: 'doc-2', width: 500, height: 500 };
    w.controller.documentChanged();
    w.state.camera = { ...w.state.camera, zoom: 1 };
    w.controller.cameraChanged(w.deps.getCamera(), 'user');
    expect(w.pauseFollow).not.toHaveBeenCalled();
  });

  it('is not the window changing size after a click', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(64);
    w.controller.input();
    w.state.viewport = { width: 800, height: 800 };
    w.controller.resized();
    w.state.camera = { ...w.state.camera, pan: { x: w.state.camera.pan.x - 100, y: w.state.camera.pan.y } };
    w.controller.cameraChanged(w.deps.getCamera(), 'resize');
    w.advance(1600);
    expect(w.pauseFollow).not.toHaveBeenCalled();
    expectInWindow(w.state.camera, PART, w.state.viewport);
  });

  it('is not an agent moving its own view or its own camera events', () => {
    const w = world();
    w.controller.input();
    w.draw('r1', PART);
    w.advance(64);
    w.controller.cameraChanged(w.deps.getCamera(), 'programmatic');
    w.controller.cameraChanged(w.deps.getCamera(), 'user');
    w.advance(1600);
    expect(w.pauseFollow).not.toHaveBeenCalled();
    expectInWindow(w.state.camera, PART);
  });

  it('follows nothing while the artist has a stroke on the canvas', () => {
    const w = world();
    w.state.drawing = true;
    w.draw('r1', PART);
    w.advance(500);
    expect(w.sets).toHaveLength(0);
    expect(w.pauseFollow).toHaveBeenCalled();
  });
});

describe('view_set', () => {
  it('glides with Follow off and answers with where it ends', () => {
    const w = world();
    w.state.follow = false;
    const view = w.controller.viewSet({ area: OTHER });
    expect(view).toMatchObject({ rotation: 0, flipX: false, flipY: false });
    w.advance(1600);
    expect(w.state.camera.zoom).toBeCloseTo(view.zoom, 6);
    expectInWindow(w.state.camera, OTHER);
    expect(view.area).toEqual(visibleArea(w.state.camera, VP, DOC));
  });

  it('stops when the artist takes over', () => {
    const w = world();
    w.state.follow = false;
    w.controller.viewSet({ area: OTHER });
    w.advance(64);
    w.controller.canvasWheel();
    const stopped = w.sets.length;
    w.advance(500);
    expect(w.sets).toHaveLength(stopped);
  });

  it('leaves the view alone for 3 s after the artist moved it', () => {
    const w = world();
    w.artistPans();
    w.state.time += 2900;
    let refused: unknown;
    try {
      w.controller.viewSet({ fit: true });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(ToolError);
    expect((refused as ToolError).details).toMatchObject({ retryable: true });
    expect(w.sets).toHaveLength(0);
    w.state.time += 200;
    expect(() => w.controller.viewSet({ fit: true })).not.toThrow();
  });

  it('is not sent back out by an earlier follow hold', () => {
    const w = world();
    w.draw('r1', PART);
    w.advance(500);
    w.controller.callEnded('r1');
    w.controller.callStarted('r2', 'doc-1');
    w.controller.viewSet({ area: OTHER });
    w.controller.callEnded('r2');
    w.advance(4000);
    expectInWindow(w.state.camera, OTHER);
    expect(w.state.camera.zoom).toBeGreaterThan(2);
  });
});

describe('the editor wiring', () => {
  let disconnect = () => {};
  beforeEach(() => {
    useDocumentStore.setState({ activeDocumentId: 'doc-1', dimensions: { ...DOC } });
    useMcpSessionStore.setState({ status: 'on', follow: true, followPaused: false });
  });
  afterEach(() => {
    disconnect();
    recoveryService.setDrawingActive(false);
    useDocumentStore.setState({ activeDocumentId: null });
    useMcpSessionStore.setState({ status: 'off', follow: false, followPaused: false });
    vi.unstubAllGlobals();
  });

  function connect() {
    const win = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false }) });
    const frames: Array<() => void> = [];
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames[id - 1] = () => {}; });
    let camera = START;
    const listeners = new Set<CameraSubscriber>();
    const set = vi.fn((next: Partial<CameraTransformState>) => { camera = { ...camera, ...next }; });
    const navigation = {
      getCameraState: () => camera,
      subscribeCamera: (listener: CameraSubscriber) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as CanvasNavigationHandle;
    const element = { clientWidth: VP.width, clientHeight: VP.height, contains: () => true } as unknown as HTMLDivElement;
    const connected = connectAgentCamera(navigation, set, { current: element });
    disconnect = connected.disconnect;
    const frame = () => { for (const run of frames.splice(0)) run(); };
    connected.controller.callStarted('r1', 'doc-1');
    connected.controller.viewSet({ area: PART });
    frame();
    expect(set).toHaveBeenCalledTimes(1);
    return { win, set, frame, listeners, ...connected };
  }

  const paused = () => mcpSession.getState().followPaused;

  it('takes the artist drawing as a takeover', () => {
    const w = connect();
    recoveryService.notifyNativeStrokeStart();
    w.frame();
    expect(w.set).toHaveBeenCalledTimes(1);
    expect(paused()).toBe(true);
  });

  it('does not take an agent edit for one', () => {
    const w = connect();
    recoveryService.notifyExternalEdit('doc-1');
    w.frame();
    expect(w.set).toHaveBeenCalledTimes(2);
    expect(paused()).toBe(false);
  });

  it('takes the wheel on the canvas as one, in the same event', () => {
    const w = connect();
    const wheel = Object.assign(new Event('wheel'), { deltaX: 0, deltaY: 120, deltaMode: 0, ctrlKey: false });
    w.win.dispatchEvent(wheel);
    expect(paused()).toBe(true);
    w.frame();
    expect(w.set).toHaveBeenCalledTimes(1);
  });

  it('lets go of everything on disconnect', () => {
    const w = connect();
    w.disconnect();
    w.frame();
    expect(w.set).toHaveBeenCalledTimes(1);
    expect(w.listeners.size).toBe(0);
  });
});
