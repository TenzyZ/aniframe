/**
 * Moves the artist's screen for agents: `view_set`, and "Follow agent", which glides in to the
 * part an agent draws and back out for the check. The artist can take over at any moment.
 * Nothing here reaches the drawing.
 */
import {
  clampPanToViewport,
  MAX_ZOOM,
  MIN_ZOOM,
  VIEWPORT_FIT_PADDING,
  type CameraChangeSource,
  type CameraTransformState,
} from '../../hooks/useCanvasNavigation';
import {
  buildCameraSyncSnapshot,
  computeFollowedCameraTransform,
  computePanForDocumentPoint,
  stepInterpolatedFollowCamera,
} from '../../utils/collabFeatures';
import type { CursorId } from './batchTransaction';
import type { CursorBatch } from './mcpSession';
import { ToolError, type DocPoint, type McpCrop } from './mcpToolKit';
import type { ViewRequest, ViewState } from './tools/view';

/** How long the screen stays in after the last call, so that a next part needs no way out and in. */
const HOLD_MS = 1200;
/** The editor clamps the pan, so a glide may never arrive exactly. */
const GLIDE_LIMIT_MS = 1500;
/** A `user` camera change further from real input than this is the app's own, such as a fit. */
const INPUT_RECENT_MS = 1500;
/** Agents think between calls: this long after the last one they still count as at work. */
const RUN_MS = 120_000;
/** `view_set` does not pull the view away this soon after the artist put it there. */
const ARTIST_MOVED_MS = 3000;
/** Opening a document or resizing the window re-centres the canvas, which is not the artist. */
const DOCUMENT_SETTLE_MS = 1000;
const RESIZE_SETTLE_MS = 300;

const FOLLOW_MAX_ZOOM = 8;
const FOLLOW_MAX_COVER = 0.6;
const FOLLOW_PAD = 0.25;
const FOLLOW_MIN_PAD = 24;

interface Size {
  width: number;
  height: number;
}

type Orientation = Pick<CameraTransformState, 'rotation' | 'flipX' | 'flipY'>;

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/** The camera with `center` in the middle of the window, as far as the editor lets the pan go. */
function cameraAt(center: DocPoint, zoom: number, turn: Orientation, viewport: Size, doc: Size): CameraTransformState {
  const { rotation, flipX, flipY } = turn;
  const cam = { zoom: clampZoom(zoom), rotation, flipX, flipY };
  const pan = computePanForDocumentPoint(center.x, center.y, viewport.width, viewport.height, cam, doc);
  return { ...cam, pan: clampPanToViewport(pan, cam.zoom, rotation, doc, viewport.width, viewport.height) };
}

const middleOf = (area: McpCrop): DocPoint => ({ x: area.x + area.width / 2, y: area.y + area.height / 2 });

/** Fits the area in the window with a little margin, turned and flipped as `current` is. */
export function cameraForArea(area: McpCrop, viewport: Size, doc: Size, current: Orientation): CameraTransformState {
  const rad = (current.rotation * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const zoom = Math.min(
    Math.max(20, viewport.width - VIEWPORT_FIT_PADDING) / (area.width * cos + area.height * sin),
    Math.max(20, viewport.height - VIEWPORT_FIT_PADDING) / (area.width * sin + area.height * cos)
  );
  return cameraAt(middleOf(area), zoom, current, viewport, doc);
}

const wholeOf = (doc: Size): McpCrop => ({ x: 0, y: 0, width: doc.width, height: doc.height });

/** Where `view_set` ends up. */
export function cameraForRequest(
  request: ViewRequest,
  viewport: Size,
  doc: Size,
  current: CameraTransformState
): CameraTransformState {
  const turn = {
    rotation: request.rotation ?? current.rotation,
    flipX: request.flipX ?? current.flipX,
    flipY: request.flipY ?? current.flipY,
  };
  if (request.area) return cameraForArea(request.area, viewport, doc, turn);
  if (request.fit) return cameraForArea(wholeOf(doc), viewport, doc, turn);
  const now = buildCameraSyncSnapshot(current, viewport.width, viewport.height, doc);
  const center = request.center ?? { x: now.centerX, y: now.centerY };
  return cameraAt(center, request.zoom ?? current.zoom, turn, viewport, doc);
}

/** The document rectangle in view (its box when turned), kept inside the canvas. */
export function visibleArea(camera: CameraTransformState, viewport: Size, doc: Size): McpCrop {
  const rad = (camera.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners = [[0, 0], [viewport.width, 0], [0, viewport.height], [viewport.width, viewport.height]].map(([x, y]) => {
    const rx = x - camera.pan.x;
    const ry = y - camera.pan.y;
    return {
      x: doc.width / 2 + ((camera.flipX ? -1 : 1) * (rx * cos + ry * sin)) / camera.zoom,
      y: doc.height / 2 + ((camera.flipY ? -1 : 1) * (ry * cos - rx * sin)) / camera.zoom,
    };
  });
  const inside = (value: number, max: number) => Math.round(Math.min(max, Math.max(0, value)));
  const left = inside(Math.min(...corners.map((c) => c.x)), doc.width);
  const top = inside(Math.min(...corners.map((c) => c.y)), doc.height);
  return {
    x: left,
    y: top,
    width: inside(Math.max(...corners.map((c) => c.x)), doc.width) - left,
    height: inside(Math.max(...corners.map((c) => c.y)), doc.height) - top,
  };
}

function boundsOf(points: DocPoint[]): McpCrop | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { x, y } of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return left > right ? null : { x: left, y: top, width: right - left, height: bottom - top };
}

function union(boxes: McpCrop[]): McpCrop | null {
  return boundsOf(boxes.flatMap((b) => [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y + b.height }]));
}

/** What Follow shows for a drawn part: the part with room around it, or the whole canvas. */
function followCamera(part: McpCrop, viewport: Size, doc: Size, current: CameraTransformState): CameraTransformState {
  const padX = Math.max(FOLLOW_MIN_PAD, part.width * FOLLOW_PAD);
  const padY = Math.max(FOLLOW_MIN_PAD, part.height * FOLLOW_PAD);
  const x = Math.max(0, part.x - padX);
  const y = Math.max(0, part.y - padY);
  const area = {
    x,
    y,
    width: Math.min(doc.width, part.x + part.width + padX) - x,
    height: Math.min(doc.height, part.y + part.height + padY) - y,
  };
  const most = area.width * area.height > FOLLOW_MAX_COVER * doc.width * doc.height;
  if (area.width <= 0 || area.height <= 0 || most) return cameraForArea(wholeOf(doc), viewport, doc, current);
  const fitted = cameraForArea(area, viewport, doc, current);
  return fitted.zoom > FOLLOW_MAX_ZOOM ? cameraAt(middleOf(area), FOLLOW_MAX_ZOOM, current, viewport, doc) : fitted;
}

const sameCamera = (a: CameraTransformState, b: CameraTransformState) =>
  Math.abs(a.pan.x - b.pan.x) < 0.5 &&
  Math.abs(a.pan.y - b.pan.y) < 0.5 &&
  Math.abs(a.zoom - b.zoom) <= a.zoom * 0.001 &&
  Math.abs(a.rotation - b.rotation) < 0.05 &&
  a.flipX === b.flipX &&
  a.flipY === b.flipY;

export interface AgentCameraDeps {
  getCamera(): CameraTransformState;
  /** `commit` also brings the editor's own view state up to date. */
  setCamera(camera: CameraTransformState, commit: boolean): void;
  viewport(): Size | null;
  /** The document on screen. */
  document(): (Size & { id: string }) | null;
  now(): number;
  requestFrame(step: () => void): number;
  cancelFrame(id: number): void;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  /** Motion is reduced or the page is hidden: move without gliding. */
  instant(): boolean;
  /** "Follow agent" is on, not paused, and agents have access. */
  following(): boolean;
  pauseFollow(): void;
  /** The artist has a stroke on the canvas. */
  drawing(): boolean;
}

interface Glide {
  target: ReturnType<typeof buildCameraSyncSnapshot>;
  docId: string;
  follow: boolean;
  started: number;
  last: number;
}

interface Call {
  docId: string;
  /** The paths of each cursor that has not been refused. */
  boxes: Map<CursorId, McpCrop>;
  refused: boolean;
}

export function createAgentCamera(deps: AgentCameraDeps) {
  const calls = new Map<string, Call>();
  let glide: Glide | null = null;
  let frame: number | null = null;
  let hold: unknown = null;
  /** The document Follow moved in on, until it has gone back out. */
  let movedInOn: string | null = null;
  /** The camera as last set or reported here, to tell when somebody else moved it. */
  let known = deps.getCamera();
  let size = deps.viewport();
  const keyOf = () => {
    const doc = deps.document();
    return doc ? `${doc.id} ${doc.width}x${doc.height}` : '';
  };
  let docKey = keyOf();
  let inputAt = -Infinity;
  let artistMovedAt = -Infinity;
  let calledAt = -Infinity;
  let settledAt = -Infinity;

  const sameSize = (other: Size | null) => other?.width === size?.width && other?.height === size?.height;
  const settle = (ms: number) => {
    settledAt = Math.max(settledAt, deps.now() + ms);
  };
  /** Whether a camera that changed without saying who did it was moved by the artist. */
  const byArtist = () => deps.now() - inputAt <= INPUT_RECENT_MS && deps.now() >= settledAt && sameSize(deps.viewport());

  const stopGlide = () => {
    if (frame !== null) deps.cancelFrame(frame);
    frame = null;
    glide = null;
  };
  const clearHold = () => {
    if (hold !== null) deps.clearTimer(hold);
    hold = null;
  };

  const takeover = (movedView: boolean) => {
    if (movedView) artistMovedAt = deps.now();
    stopGlide();
    clearHold();
    movedInOn = null;
    // With no agent at work there is nothing to stop, and Follow should be ready for the next one.
    if (calls.size > 0 || deps.now() - calledAt < RUN_MS) deps.pauseFollow();
  };

  const apply = (camera: CameraTransformState, commit: boolean) => {
    deps.setCamera(camera, commit);
    known = deps.getCamera();
    size = deps.viewport();
  };

  const step = () => {
    frame = null;
    const running = glide;
    if (!running) return;
    const doc = deps.document();
    const viewport = deps.viewport();
    if (!viewport || doc?.id !== running.docId || (running.follow && !deps.following())) {
      glide = null;
      return;
    }
    const current = deps.getCamera();
    // Some changes are reported a frame late; never draw over what the artist just did.
    if (!sameCamera(current, known) && byArtist()) {
      takeover(true);
      return;
    }
    if (!sameSize(viewport)) settle(RESIZE_SETTLE_MS);
    const now = deps.now();
    let next: CameraTransformState;
    let done = now - running.started >= GLIDE_LIMIT_MS;
    if (done) {
      next = computeFollowedCameraTransform(running.target, viewport.width, viewport.height, doc);
    } else {
      const dt = (now - running.last) / 1000;
      ({ next, settled: done } = stepInterpolatedFollowCamera(current, running.target, viewport.width, viewport.height, doc, dt));
    }
    running.last = now;
    apply(next, done);
    if (done) glide = null;
    else frame = deps.requestFrame(step);
  };

  const glideTo = (camera: CameraTransformState, follow: boolean) => {
    const doc = deps.document();
    const viewport = deps.viewport();
    if (!doc || !viewport) return;
    stopGlide();
    known = deps.getCamera();
    size = viewport;
    if (deps.instant()) {
      apply(camera, true);
      return;
    }
    const now = deps.now();
    const target = buildCameraSyncSnapshot(camera, viewport.width, viewport.height, doc);
    glide = { target, docId: doc.id, follow, started: now, last: now };
    frame = deps.requestFrame(step);
  };

  /** Glides to a drawn part of the document on screen. */
  const moveIn = (part: McpCrop) => {
    if (deps.drawing()) {
      takeover(false);
      return;
    }
    const doc = deps.document();
    const viewport = deps.viewport();
    if (!doc || !viewport) return;
    clearHold();
    movedInOn = doc.id;
    glideTo(followCamera(part, viewport, doc, deps.getCamera()), true);
  };

  const moveOut = () => {
    hold = null;
    const from = movedInOn;
    movedInOn = null;
    const doc = deps.document();
    const viewport = deps.viewport();
    if (!from || doc?.id !== from || !viewport || !deps.following()) return;
    if (deps.drawing()) takeover(false);
    else glideTo(cameraForArea(wholeOf(doc), viewport, doc, deps.getCamera()), true);
  };

  return {
    takeover,

    /** A real wheel, pointer or key event, anywhere in the window. */
    input(): void {
      inputAt = deps.now();
    },

    /** Wheel or trackpad over the canvas: stops before the editor starts zooming or panning. */
    canvasWheel(): void {
      inputAt = deps.now();
      takeover(true);
    },

    cameraChanged(camera: CameraTransformState, source: CameraChangeSource): void {
      const viewport = deps.viewport();
      if (!sameSize(viewport)) {
        size = viewport;
        settle(RESIZE_SETTLE_MS);
      }
      const moved = !sameCamera(camera, known);
      known = camera;
      if (!moved) return;
      // The engine only reports the artist's own pen and touch gestures.
      if (source === 'native' || (source === 'user' && byArtist())) takeover(true);
    },

    resized(): void {
      size = deps.viewport();
      settle(RESIZE_SETTLE_MS);
    },

    /** Call on every change of the document store; only another document or size counts. */
    documentChanged(): void {
      const key = keyOf();
      if (key === docKey) return;
      docKey = key;
      stopGlide();
      clearHold();
      movedInOn = null;
      settle(DOCUMENT_SETTLE_MS);
    },

    callStarted(requestId: string, docId: string): void {
      clearHold();
      calls.set(requestId, { docId, boxes: new Map(), refused: false });
    },

    /** The paths a call is about to draw; none means the cursor's part was refused. */
    cursor({ requestId, cursor, steps }: CursorBatch): void {
      const call = calls.get(requestId);
      if (!call) return;
      if (steps.length === 0) {
        if (call.boxes.delete(cursor) && call.boxes.size === 0) call.refused = true;
        return;
      }
      const before = call.boxes.get(cursor);
      const added = boundsOf(steps.flat());
      const box = union([before, added].filter((b): b is McpCrop => Boolean(b)));
      if (!box) return;
      call.boxes.set(cursor, box);
      call.refused = false;
      const docId = deps.document()?.id;
      if (call.docId !== docId || !deps.following()) return;
      const part = union([...calls.values()].filter((c) => c.docId === docId).flatMap((c) => [...c.boxes.values()]));
      if (part) moveIn(part);
    },

    /** `changed` is what the result says it changed, for tools that draw without a path. */
    callEnded(requestId: string, changed?: McpCrop): void {
      const call = calls.get(requestId);
      if (!call) return;
      calls.delete(requestId);
      calledAt = deps.now();
      const pathless = !call.refused && call.boxes.size === 0;
      if (changed && pathless && call.docId === deps.document()?.id && deps.following()) moveIn(changed);
      if (calls.size > 0 || !movedInOn) return;
      clearHold();
      if (call.refused) moveOut();
      else hold = deps.setTimer(moveOut, HOLD_MS);
    },

    viewSet(request: ViewRequest): ViewState {
      const doc = deps.document();
      const viewport = deps.viewport();
      if (!doc || !viewport || viewport.width <= 0 || viewport.height <= 0) {
        throw new ToolError('The canvas is not on screen. The view did not move.', { retryable: true });
      }
      if (deps.drawing() || deps.now() - artistMovedAt < ARTIST_MOVED_MS) {
        throw new ToolError('The artist is using the view, so it was left where they put it. Try again in a moment.', {
          retryable: true,
        });
      }
      const target = cameraForRequest(request, viewport, doc, deps.getCamera());
      // The agent chose this view, so Follow no longer owes a way back.
      clearHold();
      movedInOn = null;
      glideTo(target, false);
      const { zoom, rotation, flipX, flipY } = target;
      return { zoom, rotation, flipX, flipY, area: visibleArea(target, viewport, doc) };
    },

    dispose(): void {
      stopGlide();
      clearHold();
      calls.clear();
    },
  };
}

export type AgentCamera = ReturnType<typeof createAgentCamera>;
