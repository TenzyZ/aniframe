/**
 * Connects the agent camera to the editor: the canvas camera, what the artist does with it, and
 * the calls of agents. See `services/mcp/agentCamera.ts` for what it does with them.
 */
import { useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import { createAgentCamera, type AgentCamera } from '../services/mcp/agentCamera';
import { mcpSession } from '../services/mcp/mcpSession';
import { recoveryService } from '../services/recoveryService';
import { useDocumentStore, useUiStore } from '../stores';
import { subscribeNativeCamera } from '../utils/nativeEngineBridge';
import { classifyWheelGesture, type CanvasNavigationHandle } from './useCanvasNavigation';

const INPUT_EVENTS = ['wheel', 'pointerdown', 'pointerup', 'pointermove', 'keydown'];

/** Returns the agent camera of this canvas, and how to disconnect it. */
export function connectAgentCamera(
  navigation: CanvasNavigationHandle,
  setCameraLive: NonNullable<CanvasNavigationHandle['setCameraLive']>,
  viewportRef: RefObject<HTMLDivElement | null>
): { controller: AgentCamera; disconnect: () => void } {
  const controller = createAgentCamera({
    getCamera: navigation.getCameraState,
    setCamera: (next, commit) => setCameraLive(next, commit, 'programmatic'),
    viewport: () => {
      const element = viewportRef.current;
      return element && element.clientWidth > 0 && element.clientHeight > 0
        ? { width: element.clientWidth, height: element.clientHeight }
        : null;
    },
    document: () => {
      const { activeDocumentId, dimensions } = useDocumentStore.getState();
      return activeDocumentId ? { id: activeDocumentId, width: dimensions.width, height: dimensions.height } : null;
    },
    now: () => performance.now(),
    requestFrame: (run) => requestAnimationFrame(run),
    cancelFrame: (id) => cancelAnimationFrame(id),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    instant: () => document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    following: () => {
      const { status, follow, followPaused } = mcpSession.getState();
      return status === 'on' && follow === true && !followPaused;
    },
    pauseFollow: () => mcpSession.pauseFollow(),
    drawing: () => recoveryService.isStrokeInProgress(),
  });

  const onInput = (event: Event) => {
    // A pointer that only hovers moves nothing.
    if (event.type === 'pointermove' && !(event as PointerEvent).buttons) return;
    const target = event.target as Element | null;
    const zoomsCanvas =
      event.type === 'wheel' &&
      Boolean(viewportRef.current?.contains(target)) &&
      !target?.closest?.('[data-native-occluder="true"]') &&
      classifyWheelGesture(event as WheelEvent, useUiStore.getState().appSettings.modifierKeys.mouseWheel).kind !== 'brush-size';
    if (zoomsCanvas) controller.canvasWheel();
    else controller.input();
  };
  // Capture, so the glide stops before the editor acts on the same event.
  const capture = { capture: true, passive: true };
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, capture);

  const offs = [
    navigation.subscribeCamera((next, meta) => controller.cameraChanged(next, meta?.source ?? 'user')),
    // Heard directly too: a gesture in the same frame as a glide step is reported as ours.
    subscribeNativeCamera((ev) =>
      controller.cameraChanged(
        { pan: { x: ev.panX, y: ev.panY }, zoom: ev.zoom, rotation: ev.rotation, flipX: ev.flipX, flipY: ev.flipY },
        'native'
      )
    ),
    // Only the artist's strokes: agent edits never mark a stroke in progress.
    recoveryService.subscribeStrokeInProgress((active) => {
      if (active) controller.takeover(false);
    }),
    useDocumentStore.subscribe(() => controller.documentChanged()),
    mcpSession.subscribeCursor((batch) => controller.cursor(batch)),
    mcpSession.subscribeCall((event) => {
      if (event.phase === 'start') controller.callStarted(event.requestId, event.docId);
      else controller.callEnded(event.requestId, event.changed);
    }),
  ];

  return {
    controller,
    disconnect: () => {
      for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, capture);
      for (const off of offs) off();
      controller.dispose();
    },
  };
}

export function useAgentCamera(
  navigation: CanvasNavigationHandle | undefined,
  viewportRef: RefObject<HTMLDivElement | null> | undefined
): MutableRefObject<AgentCamera | null> {
  const camera = useRef<AgentCamera | null>(null);

  useEffect(() => {
    if (!navigation?.setCameraLive || !viewportRef) return;
    const { controller, disconnect } = connectAgentCamera(navigation, navigation.setCameraLive, viewportRef);
    camera.current = controller;
    return () => {
      disconnect();
      camera.current = null;
    };
  }, [navigation, viewportRef]);

  // The canvas element is replaced when the artist leaves the workspace and comes back.
  const observed = useRef<{ element: Element; observer: ResizeObserver } | null>(null);
  useEffect(() => {
    const element = viewportRef?.current ?? null;
    if (observed.current?.element === element || typeof ResizeObserver === 'undefined') return;
    observed.current?.observer.disconnect();
    observed.current = null;
    if (!element) return;
    const observer = new ResizeObserver(() => camera.current?.resized());
    observer.observe(element);
    observed.current = { element, observer };
  });
  useEffect(
    () => () => {
      observed.current?.observer.disconnect();
      observed.current = null;
    },
    []
  );

  return camera;
}
