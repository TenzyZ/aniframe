import { useLayoutEffect, useRef } from 'react';
import { MousePointer2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { CURSOR_IDS, type CursorId } from '../../services/mcp/batchTransaction';
import { isLiveRequest, subscribeNib } from '../../services/mcp/liveInk';
import { mcpSession, useMcpSessionStore } from '../../services/mcp/mcpSession';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { canvasToScreen } from '../../utils/canvasUtils';
import { createMultiCursorPlayback } from './agentCursorPlayback';
import type { CanvasArtboardOverlaysProps } from './CanvasArtboardOverlays';

/** Four cursor colours differing in both hue and lightness, each >= 4.5:1 against white text. */
export const CURSOR_PALETTE: Record<CursorId, { fill: string; badge: string }> = {
  1: { fill: '#1677FF', badge: '#135CC4' },
  2: { fill: '#F09400', badge: '#A86000' },
  3: { fill: '#0A6E5E', badge: '#085247' },
  4: { fill: '#56166B', badge: '#3B0E4A' },
};

export const actions: Record<string, string> = {
  layer_style: 'Layer Styles', layer_mask: 'Edit Layer Mask', layer_tone: 'Screentone', adjustment_layer: 'Update Adjustment',
  layer_color: 'Color', layer_rasterize: 'Rasterize Layer', layer_merge: 'Merge Folder', text_update: 'Text',
  liquify_stroke: 'Liquify', layer_warp: 'Transform', comic_panels: 'Create Frame Folder', fill_enclosed: 'Fill',
  aniframe_guide: 'Guide', canvas_new: 'New canvas', canvas_state: 'Canvas',
  canvas_preview: 'Preview', draw_strokes: 'Drawing', draw_shape: 'Shape', fill_area: 'Fill',
  layer_create: 'New layer', layer_select: 'Select layer', layer_update: 'Update layer',
  layer_transform: 'Transform', frame_select: 'Select frame', cel_create: 'Add cel',
  cel_assign: 'Assign cel', cel_duplicate: 'Duplicate cel', cel_hold: 'Hold cel', cel_move: 'Move cel',
  timeline_set_fps: 'Frame rate', timeline_set_length: 'Length', onion_skin_set: 'Onion skin',
  color_state: 'Colors', color_set: 'Color', color_pick: 'Pick color', palette_create: 'New palette',
  brush_list: 'Brushes', draw_path: 'Path', fill_polygon: 'Fill', gradient_fill: 'Gradient',
  retouch_stroke: 'Retouch', region_edit: 'Edit area', layer_adjust: 'Adjust color',
  layer_duplicate: 'Duplicate layer', layer_move: 'Move layer', layer_merge_down: 'Merge Down',
  layer_clear: 'Clear layer', layer_delete: 'Delete layer', cel_delete: 'Delete cel', agent_undo: 'Undo',
  text_add: 'Text', batch_edit: 'Drawing',
  storyboard_create: 'Storyboard', animation_preview: 'Preview', canvas_resize: 'Resize canvas',
  canvas_setup: 'Canvas setup', ruler_set: 'Rulers',
  scene3d_state: '3D view', scene3d_open: '3D view', scene3d_set: 'Pose 3D', scene3d_preview: 'Preview',
  scene3d_to_layer: '3D to layer', studio3d_state: '3D Studio', studio3d_set: '3D Studio',
  document_list: 'Documents', document_open: 'Open document', document_save: 'Save a copy',
  image_import: 'Import picture', image_export: 'Export picture', animation_export: 'Export animation',
  checkpoint_create: 'Make restore point', checkpoint_list: 'Restore points', checkpoint_restore: 'Open restore point',
  raster_read: 'Read pixels', raster_write: 'Replace pixels', cel_import: 'Import into cel',
  ink_extract: 'Extract line art', full_preview: 'Preview',
  guide_set: 'Tracing guide', guide_clear: 'Remove tracing guide',
  reference_list: 'References', reference_view: 'References', reference_color: 'Pick color',
  reference_place: 'Place reference',
  export_status: 'Export status',
  track_create: 'Add track', track_update: 'Update track', track_delete: 'Delete track',
  vector_draw: 'Draw vector strokes', vector_list: 'Read vector strokes', vector_edit: 'Edit vector strokes',
  svg_import: 'Import SVG', line_trace: 'Trace into lines', layer_copy_region: 'Copy area',
  regions_find: 'Find areas', regions_fill: 'Color areas', sketch_lock: 'Protect sketch',
  ink_over: 'Ink over sketch', view_set: 'Move view',
  stroke_live: 'Drawing', gaps_find: 'Find gaps', reference_pin: 'Pin reference',
  video_pin: 'Pin video', video_control: 'Reference video', video_view: 'Reference video',
  motion_plan: 'Motion plan', animation_play: 'Play', compare_guide: 'Compare proportions',
  light_table: 'Light table',
  light_table_set: 'Light table',
  light_table_clear: 'Light table',
};

export function viewportCursor(x: number, y: number, width: number, height: number) {
  return {
    x: Math.max(5, Math.min(width - 20, x)),
    y: Math.max(5, Math.min(height - 20, y)),
    leftLabel: x > width / 2,
    aboveLabel: y > height - 42,
  };
}

export function formatCursorLabel(
  cursor: CursorId,
  multi: boolean,
  action: string | null | undefined,
  t: (key: string) => string,
  frame?: number
): string {
  const who = multi ? `${t('Agent')} ${cursor}` : t('Agent');
  const what = action && actions[action] ? ` · ${t(actions[action])}` : '';
  const when = frame !== undefined ? ` · ${frame + 1}` : '';
  return `${who}${what}${when}`;
}

export function AgentCursorOverlay({
  canvasProps: { navigation, animationTimeline, dimensions },
  livePan, liveZoom, liveRotation, liveFlipX, liveFlipY,
}: Omit<CanvasArtboardOverlaysProps, 'artboardRef'>) {
  const { t } = useI18n();
  const docId = useDocumentStore(s => s.activeDocumentId);
  const session = useMcpSessionStore(s => s.status === 'on' && s.docId === docId ? s.sessionId : null);
  const pointers = useRef<Partial<Record<CursorId, HTMLDivElement | null>>>({});
  const labels = useRef<Partial<Record<CursorId, HTMLSpanElement | null>>>({});
  const active = animationTimeline?.isPlaying ? null : session;
  const camera = useRef({ pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY });
  const frameRef = useRef(animationTimeline?.currentFrame);
  const translateRef = useRef(t);
  const reposition = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    camera.current = navigation?.getCameraState() ??
      { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY };
    frameRef.current = animationTimeline?.currentFrame;
    translateRef.current = t;
    reposition.current?.();
  }, [navigation, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY, animationTimeline?.currentFrame, t]);

  useLayoutEffect(() => {
    const firstNode = pointers.current[1];
    const viewport = firstNode?.parentElement;
    if (!active || !viewport) return;
    const points: Partial<Record<CursorId, { x: number; y: number }>> = {};
    const lastAction: Partial<Record<CursorId, string>> = {};
    const cancelled = new Set<CursorId>();
    let width = viewport.clientWidth;
    let height = viewport.clientHeight;

    const place = () => {
      const store = useMcpSessionStore.getState();
      const perCursor = store.cursorActions;
      const fallbackAction = store.cursorAction ?? store.activity[0]?.tool;
      const visible: CursorId[] = [];
      for (const id of CURSOR_IDS) {
        const live = perCursor?.[id];
        if (live) {
          lastAction[id] = live;
          cancelled.delete(id);
        }
        if (points[id] !== undefined || Boolean(live)) visible.push(id);
      }
      if (!visible.length && !cancelled.has(1)) visible.push(1);
      const multi = visible.length > 1;
      const { pan, zoom, rotation, flipX, flipY } = camera.current;
      const frame = frameRef.current;
      const tr = translateRef.current;
      for (const id of CURSOR_IDS) {
        const node = pointers.current[id];
        const badge = labels.current[id];
        if (!node || !badge) continue;
        if (!visible.includes(id)) {
          node.style.display = 'none';
          continue;
        }
        node.style.display = 'block';
        const pt = points[id];
        const pos = pt
          ? canvasToScreen(pt.x, pt.y, pan, zoom, rotation, dimensions, flipX, flipY)
          : { x: 24, y: 24 + (id - 1) * 28 };
        const p = viewportCursor(pos.x, pos.y, width, height);
        node.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
        badge.style.transform = `translate(${p.leftLabel ? 'calc(-100% - 6px)' : '15px'}, ${p.aboveLabel ? '-22px' : '13px'})`;
        const action = perCursor?.[id] ?? lastAction[id] ?? (id === 1 ? fallbackAction : undefined);
        badge.textContent = formatCursorLabel(id, multi, action, tr, frame);
      }
    };

    reposition.current = place;
    place();
    const unsubscribeCamera = navigation?.subscribeCamera(next => { camera.current = next; place(); });
    const unsubscribeStore = useMcpSessionStore.subscribe(place);
    const resize = new ResizeObserver(() => {
      width = viewport.clientWidth;
      height = viewport.clientHeight;
      place();
    });
    resize.observe(viewport);
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const player = createMultiCursorPlayback(
      (id, next, wasCancelled) => {
        if (next) {
          points[id] = next;
          cancelled.delete(id);
        } else {
          points[id] = undefined;
          lastAction[id] = undefined;
          if (wasCancelled) cancelled.add(id);
        }
        place();
      },
      () => motion.matches || document.hidden,
      (id) => Boolean(useMcpSessionStore.getState().cursorActions?.[id])
    );
    // A call shown live moves its nib itself; replaying its path would show it twice.
    const unsubscribeCursor = mcpSession.subscribeCursor((batch) => {
      if (batch.steps.length === 0 || !isLiveRequest(batch.requestId)) player.push(batch);
    });
    const unsubscribeNib = subscribeNib((nib) => player.set(nib.cursor, nib.requestId, nib.point));
    return () => {
      reposition.current = null;
      unsubscribeCursor();
      unsubscribeNib();
      unsubscribeStore();
      unsubscribeCamera?.();
      resize.disconnect();
      player.clear();
    };
  }, [active, navigation, dimensions.width, dimensions.height]);

  if (!active) return null;
  return (
    <>
      {CURSOR_IDS.map((id) => (
        <div
          key={id}
          ref={(el) => { pointers.current[id] = el; }}
          aria-hidden="true"
          data-testid={id === 1 ? 'agent-cursor' : `agent-cursor-${id}`}
          data-cursor={id}
          style={{ display: 'none' }}
          className="absolute top-0 left-0 z-40 pointer-events-none select-none"
        >
          <MousePointer2
            size={22}
            fill={CURSOR_PALETTE[id].fill}
            stroke="white"
            strokeWidth={1.5}
            className="-translate-x-1 -translate-y-1 drop-shadow-sm"
          />
          <span
            ref={(el) => { labels.current[id] = el; }}
            style={{ backgroundColor: CURSOR_PALETTE[id].badge }}
            className="absolute top-0 left-0 whitespace-nowrap rounded-ui-sm px-1.5 py-0.5 text-[10px] text-white shadow-sm"
          />
        </div>
      ))}
    </>
  );
}
