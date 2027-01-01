import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  FlipHorizontal,
  Maximize,
  RotateCcw,
  RotateCw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { CanvasDimensions, LayerItem, ToolType } from '../types/editor';
import type { ThemePreset } from '../types/settings';
import {
  flattenNativeDocument,
  isNativeCanvasActive,
  pushNativeViewSamples,
  subscribeNativeCanvasActive,
  subscribeNativeDocPixelsChanged,
  subscribeNativeHistory,
  subscribeNativeStrokeCommitted,
  type NativeWebviewViewSample,
} from '../utils/nativeEngineBridge';
import { buildCelVisibilityOverrides } from '../utils/animationEngine';
import { formatRotationDegrees } from '../utils/canvasUtils';
import { formatZoomPercent } from '../hooks/useCanvasNavigation';
import { recoveryService } from '../services/recoveryService';
import { useDocumentStore, useToolStore, useWorkspaceStore } from '../stores';
import { getEffectivePhysicalDpr } from '../utils/interfaceScale';
import { IconButton } from './ui';
import { isImeComposing, useI18n } from '../i18n';

export const SECOND_VIEW_MIN_ZOOM = 0.05;
export const SECOND_VIEW_MAX_ZOOM = 32;
export const SECOND_VIEW_STAGE_PADDING = 10;
export const SECOND_VIEW_MAX_RENDER_DIM = 1024;
/** Debounce after a stroke ends, undo, frame change, or layer edit (target <= 100 ms). */
export const SECOND_VIEW_POST_STROKE_DEBOUNCE_MS = 40;
/** Lower refresh rate while an active stroke is in progress on the main canvas. */
export const SECOND_VIEW_DURING_STROKE_THROTTLE_MS = 450;
/** Faster live refresh cadence when drawing from Second View if native flatten is cheap. */
export const SECOND_VIEW_LOCAL_STROKE_MIN_THROTTLE_MS = 120;
/** Debounce for fetching a new crop after independent pan/zoom changes. */
export const SECOND_VIEW_NAV_DEBOUNCE_MS = 80;

export interface SecondViewTransform {
  /** Document pixel coordinate displayed at the center of the Second View stage. */
  centerX: number;
  centerY: number;
  /** CSS pixels per document pixel. */
  zoom: number;
  /** Rotation in degrees (-180..180). */
  rotation: number;
  /** Independent horizontal mirror. */
  flipX: boolean;
}

export interface SecondViewCropRequest {
  region: { x: number; y: number; width: number; height: number };
  maxDim: number;
}

export interface SecondViewPanelProps {
  dimensions: CanvasDimensions;
  layers: LayerItem[];
  showCheckerboard: boolean;
  themePreset?: ThemePreset;
}

interface LocalTracePoint {
  x: number;
  y: number;
  pressure: number;
}

interface LocalTraceState {
  points: LocalTracePoint[];
  color: string;
  size: number;
  isEraser: boolean;
  usePressure: boolean;
  pendingClearAfterRefresh: boolean;
}

interface ActiveViewStroke {
  pointerId: number;
  pointerType: string;
  lastDocX: number;
  lastDocY: number;
  isEraser: boolean;
}

interface PointerSampleSource {
  clientX: number;
  clientY: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  timeStamp?: number;
  pointerType?: string;
  button?: number;
  buttons?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
}

// Stable per-object ids so structural layer sub-objects trigger refreshes without serialization.
const svObjectIds = new WeakMap<object, number>();
let nextSvObjectId = 1;
function svObjectSig(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  let id = svObjectIds.get(value);
  if (id === undefined) {
    id = nextSvObjectId++;
    svObjectIds.set(value, id);
  }
  return `#${id}`;
}

export function isSecondViewStrokeTool(tool: ToolType): boolean {
  return (
    tool === 'brush' ||
    tool === 'decoration' ||
    tool === 'eraser' ||
    tool === 'select-pen' ||
    tool === 'select-eraser'
  );
}

/**
 * Mirrors Rust `transform_screen_tilt_twist_to_doc` for Second View's independent rotation and flipX,
 * producing document-space tilt (`-90..90`) and barrel twist (`0..360`).
 */
export function transformSecondViewTiltTwistToDoc(
  tiltX: number,
  tiltY: number,
  twist: number,
  tf: Pick<SecondViewTransform, 'rotation' | 'flipX'>
): { tiltX: number; tiltY: number; twist: number } {
  const tx = Number.isFinite(tiltX) ? Math.max(-90, Math.min(90, tiltX)) : 0;
  const ty = Number.isFinite(tiltY) ? Math.max(-90, Math.min(90, tiltY)) : 0;
  const tw = Number.isFinite(twist) ? ((twist % 360) + 360) % 360 : 0;
  const fx = tf.flipX ? -1 : 1;
  const rad = (-tf.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  let docTx = 0;
  let docTy = 0;
  if (Math.abs(tx) > 1e-5 || Math.abs(ty) > 1e-5) {
    docTx = Math.max(-90, Math.min(90, (tx * cos - ty * sin) * fx));
    docTy = Math.max(-90, Math.min(90, tx * sin + ty * cos));
  }
  const docTwist =
    Math.abs(tw) > 1e-4 ? (((fx * (tw - tf.rotation)) % 360) + 360) % 360 : 0;
  return { tiltX: docTx, tiltY: docTy, twist: docTwist };
}

function normalizeSecondViewPressure(
  pointerType: string,
  rawPressure: number | undefined,
  phase: 1 | 2 | 3 | 4
): number {
  if (phase === 3 || phase === 4) return 0;
  const p = typeof rawPressure === 'number' && Number.isFinite(rawPressure) ? rawPressure : 0;
  if (pointerType === 'mouse') return 1;
  if (pointerType === 'touch') {
    if (p <= 0 || Math.abs(p - 0.5) < 0.002) return 1;
    return Math.max(0.006, Math.min(1, p));
  }
  return p > 0 ? Math.max(0.006, Math.min(1, p)) : 0.5;
}

function nowPerfMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  const tag = (el.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

export function clampSecondViewZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(SECOND_VIEW_MIN_ZOOM, Math.min(SECOND_VIEW_MAX_ZOOM, zoom));
}

export function normalizeSecondViewRotation(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let r = ((deg % 360) + 360) % 360;
  if (r > 180) r -= 360;
  return Math.abs(r) < 1e-4 ? 0 : Math.round(r * 10) / 10;
}

export function computeSecondViewFitTransform(
  stageW: number,
  stageH: number,
  dimensions: CanvasDimensions,
  preserveOrientation?: Pick<SecondViewTransform, 'rotation' | 'flipX'>
): SecondViewTransform {
  const docW = Math.max(1, Number.isFinite(dimensions?.width) ? dimensions.width : 1920);
  const docH = Math.max(1, Number.isFinite(dimensions?.height) ? dimensions.height : 1080);
  const availW = Math.max(16, (Number.isFinite(stageW) ? stageW : 320) - SECOND_VIEW_STAGE_PADDING * 2);
  const availH = Math.max(16, (Number.isFinite(stageH) ? stageH : 240) - SECOND_VIEW_STAGE_PADDING * 2);
  const rotation = preserveOrientation ? normalizeSecondViewRotation(preserveOrientation.rotation) : 0;
  const flipX = preserveOrientation ? Boolean(preserveOrientation.flipX) : false;
  const rad = (rotation * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  const rotW = docW * absCos + docH * absSin;
  const rotH = docW * absSin + docH * absCos;
  const zoom = clampSecondViewZoom(Math.min(availW / Math.max(1, rotW), availH / Math.max(1, rotH)));
  return {
    centerX: docW / 2,
    centerY: docH / 2,
    zoom,
    rotation,
    flipX,
  };
}

export function secondViewStageToDoc(
  sx: number,
  sy: number,
  stageW: number,
  stageH: number,
  tf: SecondViewTransform
): { x: number; y: number } {
  const safeZoom = Math.max(0.0001, clampSecondViewZoom(tf.zoom));
  const dx = sx - stageW / 2;
  const dy = sy - stageH / 2;
  const rad = (tf.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const unrotX = dx * cos + dy * sin;
  const unrotY = -dx * sin + dy * cos;
  const fx = tf.flipX ? -1 : 1;
  return {
    x: tf.centerX + (fx * unrotX) / safeZoom,
    y: tf.centerY + unrotY / safeZoom,
  };
}

export function secondViewDocToStage(
  docX: number,
  docY: number,
  stageW: number,
  stageH: number,
  tf: SecondViewTransform
): { x: number; y: number } {
  const safeZoom = Math.max(0.0001, clampSecondViewZoom(tf.zoom));
  const fx = tf.flipX ? -1 : 1;
  const lx = (docX - tf.centerX) * fx * safeZoom;
  const ly = (docY - tf.centerY) * safeZoom;
  const rad = (tf.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: stageW / 2 + lx * cos - ly * sin,
    y: stageH / 2 + lx * sin + ly * cos,
  };
}

export function panSecondViewByStageDelta(
  tf: SecondViewTransform,
  deltaStageX: number,
  deltaStageY: number
): SecondViewTransform {
  const safeZoom = Math.max(0.0001, clampSecondViewZoom(tf.zoom));
  const rad = (tf.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const unrotX = deltaStageX * cos + deltaStageY * sin;
  const unrotY = -deltaStageX * sin + deltaStageY * cos;
  const fx = tf.flipX ? -1 : 1;
  return {
    ...tf,
    centerX: tf.centerX - (fx * unrotX) / safeZoom,
    centerY: tf.centerY - unrotY / safeZoom,
  };
}

export function zoomSecondViewAtStagePoint(
  tf: SecondViewTransform,
  sx: number,
  sy: number,
  stageW: number,
  stageH: number,
  nextZoomRaw: number
): SecondViewTransform {
  const anchor = secondViewStageToDoc(sx, sy, stageW, stageH, tf);
  const nextZoom = clampSecondViewZoom(nextZoomRaw);
  const dx = sx - stageW / 2;
  const dy = sy - stageH / 2;
  const rad = (tf.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const unrotX = dx * cos + dy * sin;
  const unrotY = -dx * sin + dy * cos;
  const fx = tf.flipX ? -1 : 1;
  return {
    ...tf,
    zoom: nextZoom,
    centerX: anchor.x - (fx * unrotX) / nextZoom,
    centerY: anchor.y - unrotY / nextZoom,
  };
}

/**
 * Computes the minimal document-pixel crop region and target `maxDim` needed to render
 * the visible portion of the document inside the Second View stage.
 * Returns `null` when the view is panned completely off-canvas.
 */
export function computeSecondViewCropRequest(
  stageW: number,
  stageH: number,
  dpr: number,
  dimensions: CanvasDimensions,
  tf: SecondViewTransform
): SecondViewCropRequest | null {
  if (stageW <= 0 || stageH <= 0) return null;
  const docW = Math.max(1, Math.round(dimensions.width));
  const docH = Math.max(1, Math.round(dimensions.height));

  const corners = [
    secondViewStageToDoc(0, 0, stageW, stageH, tf),
    secondViewStageToDoc(stageW, 0, stageW, stageH, tf),
    secondViewStageToDoc(stageW, stageH, stageW, stageH, tf),
    secondViewStageToDoc(0, stageH, stageW, stageH, tf),
  ];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) return null;
    if (c.x < minX) minX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.x > maxX) maxX = c.x;
    if (c.y > maxY) maxY = c.y;
  }

  // 2-doc-px margin avoids clipping anti-aliased edge pixels during subpixel draws.
  const x0 = Math.max(0, Math.floor(minX) - 2);
  const y0 = Math.max(0, Math.floor(minY) - 2);
  const x1 = Math.min(docW, Math.ceil(maxX) + 2);
  const y1 = Math.min(docH, Math.ceil(maxY) + 2);

  if (x1 <= x0 || y1 <= y0) return null;

  const region = {
    x: x0,
    y: y0,
    width: x1 - x0,
    height: y1 - y0,
  };
  const longestRegion = Math.max(region.width, region.height);
  const safeDpr = Math.min(2, Math.max(1, Number.isFinite(dpr) ? dpr : 1));
  const desiredPx = Math.ceil(longestRegion * clampSecondViewZoom(tf.zoom) * safeDpr);
  const maxDim = Math.max(
    1,
    Math.min(longestRegion, SECOND_VIEW_MAX_RENDER_DIM, Math.max(64, desiredPx))
  );

  return { region, maxDim };
}

/**
 * Returns true when an already-rendered crop buffer covers `needed.region` at sufficient
 * resolution, avoiding redundant GPU readbacks during smooth pan/rotate/flip gestures.
 */
export function isCropCoveredByBuffer(
  cached: SecondViewCropRequest | null,
  needed: SecondViewCropRequest | null
): boolean {
  if (!cached || !needed) return false;
  const c = cached.region;
  const n = needed.region;
  const contained =
    c.x <= n.x &&
    c.y <= n.y &&
    c.x + c.width >= n.x + n.width &&
    c.y + c.height >= n.y + n.height;
  if (!contained) return false;
  const cachedScale = cached.maxDim / Math.max(1, c.width, c.height);
  const neededScale = needed.maxDim / Math.max(1, n.width, n.height);
  return cachedScale >= neededScale * 0.8;
}

export const SecondViewPanel: React.FC<SecondViewPanelProps> = React.memo(
  ({ dimensions, layers, showCheckerboard }) => {
    const { t } = useI18n();
    const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
    const animationTimeline = useDocumentStore((s) => {
      const own = s.documents.find((d) => d.id === s.activeDocumentId)?.animation;
      return own === undefined ? s.animationTimeline : own;
    });
    const valueCheckEnabled = useDocumentStore((s) => s.valueCheckEnabled);
    const canvasTexture = useDocumentStore((s) => s.canvasTexture);
    const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
    const activeTool = useToolStore((s) => s.tool);
    const brushSize = useToolStore((s) => s.brushSettings.size);
    const isSpaceDownGlobal = useToolStore((s) => s.quickModifiers.isSpaceDown);

    const canvasTextureSig = canvasTexture
      ? `${canvasTexture.textureId}:${canvasTexture.strength.toFixed(3)}:${canvasTexture.scale.toFixed(3)}`
      : '';

    const stageRef = useRef<HTMLDivElement>(null);
    const displayCanvasRef = useRef<HTMLCanvasElement>(null);
    const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
    const brushRingRef = useRef<HTMLDivElement>(null);
    const bufferCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const bufferedCropRef = useRef<SecondViewCropRequest | null>(null);

    const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
      width: 320,
      height: 240,
    });
    const [transform, setTransform] = useState<SecondViewTransform>(() =>
      computeSecondViewFitTransform(320, 240, dimensions)
    );
    const [isPanning, setIsPanning] = useState(false);
    const [nativeActive, setNativeActive] = useState<boolean>(() => isNativeCanvasActive());
    const [viewDrawSupported, setViewDrawSupported] = useState<boolean>(() =>
      isNativeCanvasActive()
    );
    const [localSpaceHeld, setLocalSpaceHeld] = useState(false);

    const stageSizeRef = useRef(stageSize);
    stageSizeRef.current = stageSize;
    const transformRef = useRef(transform);
    transformRef.current = transform;
    const palettesHiddenRef = useRef(palettesHidden);
    palettesHiddenRef.current = palettesHidden;
    const wasStageZeroRef = useRef(false);
    const isPanningRef = useRef(false);
    const localSpaceHeldRef = useRef(false);
    const hoverStagePosRef = useRef<{ x: number; y: number } | null>(null);

    const activeStrokeRef = useRef<ActiveViewStroke | null>(null);
    const localTraceRef = useRef<LocalTraceState | null>(null);
    const viewBridgeInFlightRef = useRef(false);
    const viewBridgeQueueRef = useRef<NativeWebviewViewSample[]>([]);
    const avgFlattenMsRef = useRef(16);

    const canDrawInView = nativeActive && viewDrawSupported;
    const canDrawInViewRef = useRef(canDrawInView);
    canDrawInViewRef.current = canDrawInView;

    const strokeToolActive = isSecondViewStrokeTool(activeTool);
    const spacePanActive = localSpaceHeld || isSpaceDownGlobal;
    const canDrawRightNow = canDrawInView && strokeToolActive && !spacePanActive;

    const viewOnlyReason = !nativeActive
      ? t('Native drawing engine is not active.')
      : !viewDrawSupported
        ? t('Drawing from the second view is not available on this platform.')
        : null;

    const celOverrides = useMemo(() => {
      if (!animationTimeline) return undefined;
      const validIds = new Set(layers.map((l) => l.id));
      return buildCelVisibilityOverrides(animationTimeline, animationTimeline.currentFrame, validIds);
    }, [animationTimeline, layers]);

    const celOverridesSig = useMemo(() => {
      if (!celOverrides) return '';
      return Object.entries(celOverrides)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}:${v ? 1 : 0}`)
        .join(',');
    }, [celOverrides]);

    const layersVisualSig = useMemo(() => {
      if (!Array.isArray(layers)) return '';
      return layers
        .map(
          (l) =>
            `${l.id}:${l.visible ? 1 : 0}:${l.opacity}:${l.blendMode}:${l.clipped ? 1 : 0}:${l.maskEnabled ? 1 : 0}:${l.maskLinked ? 1 : 0}:${l.parentId ?? ''}:${l.type}` +
            `:${l.hasMask ? 1 : 0}:${l.maskVersion ?? ''}` +
            `:${l.toneEnabled ? 1 : 0}:${l.isToneLayer ? 1 : 0}:${l.toneFrequency ?? ''}:${l.toneAngle ?? ''}` +
            `:${l.toneDotShape ?? ''}:${l.toneDensity ?? ''}:${l.toneDensityType ?? ''}` +
            `:${l.toneTextureId ?? ''}:${l.toneTextureScale ?? ''}:${l.toneTextureMix ?? ''}` +
            `:${l.layerColorEnabled ? 1 : 0}:${l.layerColor ?? ''}:${l.layerSubColor ?? ''}` +
            `:${l.expressionColor ?? ''}:${l.monoThreshold ?? ''}` +
            `:${svObjectSig(l.adjustmentData)}:${svObjectSig(l.styles)}` +
            `:${svObjectSig(l.textData)}:${svObjectSig(l.vectorStrokes)}` +
            `:${svObjectSig(l.comicFrames)}`
        )
        .join('|');
    }, [layers]);

    const latestSceneRef = useRef({
      dimensions,
      showCheckerboard,
      valueCheckEnabled,
      activeDocumentId,
      celOverrides,
    });
    latestSceneRef.current = {
      dimensions,
      showCheckerboard,
      valueCheckEnabled,
      activeDocumentId,
      celOverrides,
    };

    const isSecondViewHidden = useCallback((): boolean => {
      if (useWorkspaceStore.getState().palettesHidden || palettesHiddenRef.current) return true;
      if (typeof document !== 'undefined' && document.hidden) return true;
      if (wasStageZeroRef.current) return true;
      return false;
    }, []);

    const updateBrushRing = useCallback((overrideTransform?: SecondViewTransform) => {
      const ring = brushRingRef.current;
      if (!ring) return;
      const pos = hoverStagePosRef.current;
      const toolState = useToolStore.getState();
      const showRing =
        pos !== null &&
        canDrawInViewRef.current &&
        isSecondViewStrokeTool(toolState.tool) &&
        !isPanningRef.current &&
        !localSpaceHeldRef.current &&
        !toolState.quickModifiers.isSpaceDown;

      if (!showRing || !pos) {
        ring.style.display = 'none';
        return;
      }

      const tf = overrideTransform ?? transformRef.current;
      const rawSize = Number.isFinite(toolState.brushSettings.size)
        ? Math.max(1, toolState.brushSettings.size)
        : 12;
      const diameter = Math.max(4, Math.min(2048, rawSize * tf.zoom));
      const radius = diameter / 2;
      ring.style.display = 'block';
      ring.style.width = `${diameter.toFixed(1)}px`;
      ring.style.height = `${diameter.toFixed(1)}px`;
      ring.style.transform = `translate(${(pos.x - radius).toFixed(1)}px, ${(pos.y - radius).toFixed(1)}px)`;
    }, []);

    const presentOverlayCanvas = useCallback((overrideTransform?: SecondViewTransform) => {
      const overlay = overlayCanvasRef.current;
      if (!overlay) return;
      const ctx = overlay.getContext('2d');
      if (!ctx) return;

      const { width: stageW, height: stageH } = stageSizeRef.current;
      if (stageW <= 0 || stageH <= 0) return;
      const dpr = Math.min(2, getEffectivePhysicalDpr());
      const targetW = Math.max(1, Math.round(stageW * dpr));
      const targetH = Math.max(1, Math.round(stageH * dpr));
      if (overlay.width !== targetW) overlay.width = targetW;
      if (overlay.height !== targetH) overlay.height = targetH;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, stageW, stageH);

      const trace = localTraceRef.current;
      if (trace && trace.points.length > 0) {
        const tf = overrideTransform ?? transformRef.current;
        ctx.translate(stageW / 2, stageH / 2);
        ctx.rotate((tf.rotation * Math.PI) / 180);
        ctx.scale(tf.flipX ? -tf.zoom : tf.zoom, tf.zoom);
        ctx.translate(-tf.centerX, -tf.centerY);

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = trace.isEraser ? 'rgba(255, 255, 255, 0.55)' : trace.color;
        ctx.fillStyle = trace.isEraser ? 'rgba(255, 255, 255, 0.55)' : trace.color;
        ctx.globalAlpha = trace.isEraser ? 0.55 : 0.72;

        const pts = trace.points;
        if (pts.length === 1) {
          const p = pts[0];
          const r = Math.max(
            0.5,
            (trace.size * (trace.usePressure ? Math.max(0.2, p.pressure) : 1)) / 2
          );
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const p = (a.pressure + b.pressure) * 0.5;
            ctx.lineWidth = Math.max(
              0.75,
              trace.size * (trace.usePressure ? Math.max(0.2, p) : 1)
            );
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }

      ctx.restore();
    }, []);

    const presentBufferToCanvas = useCallback((overrideTransform?: SecondViewTransform) => {
      const display = displayCanvasRef.current;
      if (!display) return;
      const ctx = display.getContext('2d');
      if (!ctx) return;

      const { width: stageW, height: stageH } = stageSizeRef.current;
      if (stageW <= 0 || stageH <= 0) return;
      const dpr = Math.min(2, getEffectivePhysicalDpr());
      const targetW = Math.max(1, Math.round(stageW * dpr));
      const targetH = Math.max(1, Math.round(stageH * dpr));
      if (display.width !== targetW) display.width = targetW;
      if (display.height !== targetH) display.height = targetH;

      const tf = overrideTransform ?? transformRef.current;
      const { dimensions: curDims, showCheckerboard: curCheck } = latestSceneRef.current;
      const docW = Math.max(1, curDims.width);
      const docH = Math.max(1, curDims.height);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, stageW, stageH);

      ctx.translate(stageW / 2, stageH / 2);
      ctx.rotate((tf.rotation * Math.PI) / 180);
      ctx.scale(tf.flipX ? -tf.zoom : tf.zoom, tf.zoom);
      ctx.translate(-tf.centerX, -tf.centerY);

      // Document backdrop
      ctx.fillStyle = curCheck ? '#2a2a2e' : '#ffffff';
      ctx.fillRect(0, 0, docW, docH);

      const buf = bufferCanvasRef.current;
      const crop = bufferedCropRef.current;
      if (buf && crop && buf.width > 0 && buf.height > 0) {
        ctx.imageSmoothingEnabled = tf.zoom < 2;
        ctx.drawImage(buf, crop.region.x, crop.region.y, crop.region.width, crop.region.height);
      }

      // Crisp 1-screen-px document outline
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.lineWidth = 1 / Math.max(0.05, tf.zoom);
      ctx.strokeRect(0, 0, docW, docH);

      ctx.restore();
    }, []);

    const reqIdRef = useRef(0);
    const inFlightRef = useRef(false);
    const rerunAfterFlightRef = useRef(false);
    const lastRenderTsRef = useRef(0);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingWhileHiddenRef = useRef(false);
    const hasInitialRenderRef = useRef(false);
    const scheduleRefreshRef = useRef<
      ((reason: 'init' | 'edit' | 'nav' | 'stroke-end' | 'local-stroke') => void) | null
    >(null);

    const renderNow = useCallback(() => {
      if (isSecondViewHidden()) {
        pendingWhileHiddenRef.current = true;
        return;
      }
      if (inFlightRef.current) {
        rerunAfterFlightRef.current = true;
        return;
      }

      const { width: stageW, height: stageH } = stageSizeRef.current;
      const dpr = Math.min(2, getEffectivePhysicalDpr());
      const {
        dimensions: curDims,
        showCheckerboard: curCheck,
        valueCheckEnabled: curValCheck,
        activeDocumentId: docId,
        celOverrides: curCelOverrides,
      } = latestSceneRef.current;

      const req = computeSecondViewCropRequest(stageW, stageH, dpr, curDims, transformRef.current);
      if (!req) {
        bufferedCropRef.current = null;
        presentBufferToCanvas();
        return;
      }

      lastRenderTsRef.current = Date.now();
      hasInitialRenderRef.current = true;

      if (isNativeCanvasActive()) {
        const myReqId = ++reqIdRef.current;
        const traceSnap = localTraceRef.current;
        const bakedPointCount = traceSnap ? traceSnap.points.length : 0;
        const startedAtMs = nowPerfMs();
        inFlightRef.current = true;
        void flattenNativeDocument(docId, {
          maxDim: req.maxDim,
          region: req.region,
          fillWhiteBackground: !curCheck,
          showCheckerboard: curCheck,
          applyValueCheck: curValCheck,
          ...(curCelOverrides && Object.keys(curCelOverrides).length > 0
            ? { celVisibilityOverrides: curCelOverrides }
            : {}),
        })
          .then((img) => {
            const elapsedMs = Math.max(0, nowPerfMs() - startedAtMs);
            avgFlattenMsRef.current = avgFlattenMsRef.current * 0.7 + elapsedMs * 0.3;

            if (myReqId !== reqIdRef.current || !img) return;
            if (typeof document === 'undefined') return;
            if (!bufferCanvasRef.current) {
              bufferCanvasRef.current = document.createElement('canvas');
            }
            const buf = bufferCanvasRef.current;
            if (buf.width !== img.width) buf.width = img.width;
            if (buf.height !== img.height) buf.height = img.height;
            const bCtx = buf.getContext('2d');
            if (!bCtx) return;
            if (typeof ImageData !== 'undefined') {
              bCtx.putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
            } else if (typeof bCtx.createImageData === 'function') {
              const imgData = bCtx.createImageData(img.width, img.height);
              imgData.data.set(img.rgba);
              bCtx.putImageData(imgData, 0, 0);
            }
            bufferedCropRef.current = req;
            presentBufferToCanvas();

            // Replace baked local trace with the fresh native pixels.
            const curTrace = localTraceRef.current;
            if (curTrace && curTrace === traceSnap) {
              if (curTrace.pendingClearAfterRefresh) {
                localTraceRef.current = null;
                presentOverlayCanvas();
              } else if (bakedPointCount > 1 && curTrace.points.length >= bakedPointCount) {
                curTrace.points = curTrace.points.slice(bakedPointCount - 1);
                presentOverlayCanvas();
              }
            }
          })
          .catch((err) => {
            console.warn('[SecondViewPanel] flattenNativeDocument failed:', err);
          })
          .finally(() => {
            if (myReqId === reqIdRef.current) {
              inFlightRef.current = false;
              if (rerunAfterFlightRef.current) {
                rerunAfterFlightRef.current = false;
                scheduleRefreshRef.current?.(activeStrokeRef.current ? 'local-stroke' : 'edit');
              }
            }
          });
        return;
      }

      // Headless / non-native fallback
      if (typeof document !== 'undefined') {
        if (!bufferCanvasRef.current) {
          bufferCanvasRef.current = document.createElement('canvas');
        }
        const buf = bufferCanvasRef.current;
        const w = Math.max(1, Math.min(req.maxDim, req.region.width));
        const h = Math.max(1, Math.min(req.maxDim, req.region.height));
        if (buf.width !== w) buf.width = w;
        if (buf.height !== h) buf.height = h;
        const bCtx = buf.getContext('2d');
        if (bCtx) {
          bCtx.fillStyle = curCheck ? '#2a2a2e' : '#ffffff';
          bCtx.fillRect(0, 0, w, h);
        }
        bufferedCropRef.current = req;
      }
      presentBufferToCanvas();
      if (localTraceRef.current?.pendingClearAfterRefresh) {
        localTraceRef.current = null;
        presentOverlayCanvas();
      }
    }, [isSecondViewHidden, presentBufferToCanvas, presentOverlayCanvas]);

    const scheduleRefresh = useCallback(
      (reason: 'init' | 'edit' | 'nav' | 'stroke-end' | 'local-stroke') => {
        if (isSecondViewHidden()) {
          pendingWhileHiddenRef.current = true;
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          return;
        }

        if (reason === 'init') {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          pendingWhileHiddenRef.current = false;
          renderNow();
          return;
        }

        // Drawing from Second View: refresh faster than 450 ms when native flatten is cheap,
        // scaling adaptively up to 450 ms if flattening a huge document gets expensive.
        if (
          (reason === 'local-stroke' || activeStrokeRef.current !== null) &&
          reason !== 'stroke-end'
        ) {
          const adaptiveThrottle = Math.max(
            SECOND_VIEW_LOCAL_STROKE_MIN_THROTTLE_MS,
            Math.min(SECOND_VIEW_DURING_STROKE_THROTTLE_MS, Math.round(avgFlattenMsRef.current * 4))
          );
          const elapsed = Date.now() - lastRenderTsRef.current;
          if (elapsed >= adaptiveThrottle && !inFlightRef.current) {
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            pendingWhileHiddenRef.current = false;
            renderNow();
            return;
          }
          if (timerRef.current === null) {
            const wait = Math.max(16, adaptiveThrottle - elapsed);
            timerRef.current = setTimeout(() => {
              timerRef.current = null;
              pendingWhileHiddenRef.current = false;
              renderNow();
            }, wait);
          }
          return;
        }

        // During an active stroke on the main canvas, throttle at a lower rate without starving updates.
        if (recoveryService.isStrokeInProgress() && reason !== 'stroke-end') {
          const elapsed = Date.now() - lastRenderTsRef.current;
          if (elapsed >= SECOND_VIEW_DURING_STROKE_THROTTLE_MS && !inFlightRef.current) {
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            pendingWhileHiddenRef.current = false;
            renderNow();
            return;
          }
          if (timerRef.current === null) {
            const wait = Math.max(16, SECOND_VIEW_DURING_STROKE_THROTTLE_MS - elapsed);
            timerRef.current = setTimeout(() => {
              timerRef.current = null;
              pendingWhileHiddenRef.current = false;
              renderNow();
            }, wait);
          }
          return;
        }

        // Post-stroke, undo, frame change, layer edit, or nav: short trailing debounce (<= 100 ms).
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        const delay =
          reason === 'nav' ? SECOND_VIEW_NAV_DEBOUNCE_MS : SECOND_VIEW_POST_STROKE_DEBOUNCE_MS;
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          pendingWhileHiddenRef.current = false;
          renderNow();
        }, delay);
      },
      [isSecondViewHidden, renderNow]
    );
    scheduleRefreshRef.current = scheduleRefresh;

    // Pure state update: compute next transform and run canvas/refresh side effects outside setTransform.
    const applyTransform = useCallback(
      (updater: (prev: SecondViewTransform) => SecondViewTransform) => {
        const next = updater(transformRef.current);
        transformRef.current = next;
        setTransform(next);
        presentBufferToCanvas(next);
        presentOverlayCanvas(next);
        updateBrushRing(next);
        const { width: stageW, height: stageH } = stageSizeRef.current;
        const dpr = Math.min(2, getEffectivePhysicalDpr());
        const needed = computeSecondViewCropRequest(
          stageW,
          stageH,
          dpr,
          latestSceneRef.current.dimensions,
          next
        );
        if (!isCropCoveredByBuffer(bufferedCropRef.current, needed)) {
          scheduleRefresh('nav');
        }
      },
      [presentBufferToCanvas, presentOverlayCanvas, scheduleRefresh, updateBrushRing]
    );

    // Strictly serialized FIFO batch dispatcher (never two batches in flight concurrently).
    const dispatchViewBatch = useCallback((batch: NativeWebviewViewSample[]) => {
      if (batch.length === 0) return;
      viewBridgeInFlightRef.current = true;
      void pushNativeViewSamples(batch)
        .then((accepted) => {
          if (!accepted && !isNativeCanvasActive()) {
            setNativeActive(false);
            setViewDrawSupported(false);
          }
        })
        .catch(() => {
          // Ignore transient IPC errors; queue continues draining any stroke-end sample cleanly.
        })
        .finally(() => {
          viewBridgeInFlightRef.current = false;
          if (viewBridgeQueueRef.current.length > 0) {
            const nextBatch = viewBridgeQueueRef.current;
            viewBridgeQueueRef.current = [];
            dispatchViewBatch(nextBatch);
          }
        });
    }, []);

    const enqueueViewSamples = useCallback(
      (samples: NativeWebviewViewSample[]) => {
        if (samples.length === 0) return;
        if (viewBridgeInFlightRef.current) {
          for (let i = 0; i < samples.length; i++) {
            viewBridgeQueueRef.current.push(samples[i]);
          }
          return;
        }
        dispatchViewBatch(samples);
      },
      [dispatchViewBatch]
    );

    const buildSampleFromPointer = useCallback(
      (
        ev: PointerSampleSource,
        phase: 1 | 2 | 3 | 4,
        isEraser: boolean,
        rect: { left: number; top: number; width: number; height: number }
      ): NativeWebviewViewSample => {
        const stageW = rect.width || stageSizeRef.current.width;
        const stageH = rect.height || stageSizeRef.current.height;
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        const tf = transformRef.current;
        const docPt = secondViewStageToDoc(sx, sy, stageW, stageH, tf);
        const pointerType = ev.pointerType ?? 'mouse';
        const isPen = pointerType === 'pen';
        const { tiltX, tiltY, twist } = isPen
          ? transformSecondViewTiltTwistToDoc(ev.tiltX ?? 0, ev.tiltY ?? 0, ev.twist ?? 0, tf)
          : { tiltX: 0, tiltY: 0, twist: 0 };
        const ts =
          typeof ev.timeStamp === 'number' && Number.isFinite(ev.timeStamp) && ev.timeStamp >= 0
            ? ev.timeStamp
            : nowPerfMs();
        const sample: NativeWebviewViewSample = {
          docX: docPt.x,
          docY: docPt.y,
          pressure: normalizeSecondViewPressure(pointerType, ev.pressure, phase),
          tiltX,
          tiltY,
          twist,
          timestampMs: ts,
          phase,
          isEraser,
        };
        if (ev.shiftKey) sample.shiftKey = true;
        if (ev.altKey) sample.altKey = true;
        if (ev.ctrlKey) sample.ctrlKey = true;
        return sample;
      },
      []
    );

    const endActiveStroke = useCallback(
      (phase: 3 | 4, ev?: PointerSampleSource) => {
        const active = activeStrokeRef.current;
        if (!active) return;
        activeStrokeRef.current = null;

        const stageEl = stageRef.current;
        if (stageEl && stageEl.hasPointerCapture?.(active.pointerId)) {
          stageEl.releasePointerCapture?.(active.pointerId);
        }

        let endSample: NativeWebviewViewSample;
        if (ev && stageEl) {
          const rect = stageEl.getBoundingClientRect();
          endSample = buildSampleFromPointer(ev, phase, active.isEraser, rect);
        } else {
          endSample = {
            docX: active.lastDocX,
            docY: active.lastDocY,
            pressure: 0,
            tiltX: 0,
            tiltY: 0,
            twist: 0,
            timestampMs: nowPerfMs(),
            phase,
            isEraser: active.isEraser,
          };
        }

        enqueueViewSamples([endSample]);
        if (localTraceRef.current) {
          localTraceRef.current.pendingClearAfterRefresh = true;
        }
        scheduleRefresh('stroke-end');
      },
      [buildSampleFromPointer, enqueueViewSamples, scheduleRefresh]
    );

    // Probe platform/runtime availability for Second View drawing whenever native status changes.
    useEffect(() => {
      let cancelled = false;
      const probeAvailability = () => {
        const isActive = isNativeCanvasActive();
        setNativeActive(isActive);
        if (!isActive) {
          setViewDrawSupported(false);
          return;
        }
        void pushNativeViewSamples([]).then((supported) => {
          if (!cancelled) {
            setViewDrawSupported(Boolean(supported));
          }
        });
      };
      probeAvailability();
      const unsub = subscribeNativeCanvasActive((active) => {
        if (cancelled) return;
        setNativeActive(active);
        if (!active) {
          setViewDrawSupported(false);
          endActiveStroke(4);
        } else {
          void pushNativeViewSamples([]).then((supported) => {
            if (!cancelled) {
              setViewDrawSupported(Boolean(supported));
            }
          });
        }
      });
      return () => {
        cancelled = true;
        unsub();
      };
    }, [endActiveStroke]);

    // End any open stroke if the user switches away from a stroke tool mid-stroke.
    useEffect(() => {
      if (!strokeToolActive) {
        endActiveStroke(4);
      }
      updateBrushRing();
    }, [strokeToolActive, brushSize, spacePanActive, canDrawInView, endActiveStroke, updateBrushRing]);

    // Track stage size via ResizeObserver; zero-size means collapsed/hidden tab.
    useEffect(() => {
      const el = stageRef.current;
      if (!el) return;
      const syncSize = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const becameVisible = wasStageZeroRef.current;
          wasStageZeroRef.current = false;
          const nextW = Math.round(rect.width);
          const nextH = Math.round(rect.height);
          setStageSize((prev) => {
            if (Math.abs(prev.width - nextW) < 1 && Math.abs(prev.height - nextH) < 1) {
              return prev;
            }
            stageSizeRef.current = { width: nextW, height: nextH };
            return { width: nextW, height: nextH };
          });
          if (becameVisible && pendingWhileHiddenRef.current) {
            scheduleRefresh('edit');
          }
        } else {
          wasStageZeroRef.current = true;
          endActiveStroke(4);
        }
      };
      syncSize();
      const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
      ro?.observe(el);
      return () => ro?.disconnect();
    }, [endActiveStroke, scheduleRefresh]);

    // End active stroke cleanly on document switch and refit view when doc/dimensions change.
    const lastDocKeyRef = useRef<string>('');
    const lastActiveDocIdRef = useRef<string | null>(activeDocumentId);
    useEffect(() => {
      if (lastActiveDocIdRef.current !== activeDocumentId) {
        endActiveStroke(4);
        localTraceRef.current = null;
        presentOverlayCanvas();
        lastActiveDocIdRef.current = activeDocumentId;
      }
      const docKey = `${activeDocumentId ?? ''}:${dimensions.width}x${dimensions.height}`;
      if (lastDocKeyRef.current && lastDocKeyRef.current !== docKey) {
        const { width: stageW, height: stageH } = stageSizeRef.current;
        const fitted = computeSecondViewFitTransform(stageW, stageH, dimensions);
        bufferedCropRef.current = null;
        transformRef.current = fitted;
        setTransform(fitted);
      }
      lastDocKeyRef.current = docKey;
    }, [activeDocumentId, dimensions, endActiveStroke, presentOverlayCanvas]);

    // Redraw display & overlay canvases whenever stage size changes.
    useEffect(() => {
      presentBufferToCanvas();
      presentOverlayCanvas();
      updateBrushRing();
      const dpr = Math.min(2, getEffectivePhysicalDpr());
      const needed = computeSecondViewCropRequest(
        stageSize.width,
        stageSize.height,
        dpr,
        latestSceneRef.current.dimensions,
        transformRef.current
      );
      if (hasInitialRenderRef.current && !isCropCoveredByBuffer(bufferedCropRef.current, needed)) {
        scheduleRefresh('nav');
      }
    }, [stageSize.width, stageSize.height, presentBufferToCanvas, presentOverlayCanvas, scheduleRefresh, updateBrushRing]);

    // Initial render and refreshes on structural edits, frame changes, or display mode changes.
    useEffect(() => {
      if (!hasInitialRenderRef.current) {
        scheduleRefresh('init');
      } else {
        scheduleRefresh('edit');
      }
    }, [
      layersVisualSig,
      celOverridesSig,
      dimensions.width,
      dimensions.height,
      showCheckerboard,
      valueCheckEnabled,
      canvasTextureSig,
      activeDocumentId,
      scheduleRefresh,
    ]);

    // End active stroke when palettes are hidden; flush skipped refresh once unhidden.
    useEffect(() => {
      if (palettesHidden) {
        endActiveStroke(4);
      } else if (pendingWhileHiddenRef.current) {
        scheduleRefresh('edit');
      }
    }, [palettesHidden, endActiveStroke, scheduleRefresh]);

    // Subscribe to native stroke commits, history (undo/redo), pixel changes, blur, visibility, and Space key.
    useEffect(() => {
      const unsubStroke = subscribeNativeStrokeCommitted(() => {
        scheduleRefresh('stroke-end');
      });
      const unsubHistory = subscribeNativeHistory(() => {
        scheduleRefresh('edit');
      });
      const unsubPixels = subscribeNativeDocPixelsChanged((ev) => {
        const activeId = useDocumentStore.getState().activeDocumentId;
        if (!ev?.docId || !activeId || ev.docId === activeId) {
          scheduleRefresh('edit');
        }
      });
      const unsubDrawing = recoveryService.subscribeStrokeInProgress((inProgress) => {
        if (!inProgress) {
          scheduleRefresh('stroke-end');
        }
      });
      const unsubNativeActive = subscribeNativeCanvasActive((active) => {
        if (active) {
          scheduleRefresh('init');
        }
      });
      const handleVisibility = () => {
        if (typeof document !== 'undefined' && document.hidden) {
          endActiveStroke(4);
          return;
        }
        if (typeof document !== 'undefined' && !document.hidden && pendingWhileHiddenRef.current) {
          scheduleRefresh('edit');
        }
      };
      const handleWindowBlur = () => {
        endActiveStroke(4);
        if (localSpaceHeldRef.current) {
          localSpaceHeldRef.current = false;
          setLocalSpaceHeld(false);
        }
        updateBrushRing();
      };
      const handleGlobalKeyDown = (e: KeyboardEvent) => {
        if (e.code === 'Space' && !e.repeat && !isEditableTarget(e.target)) {
          localSpaceHeldRef.current = true;
          setLocalSpaceHeld(true);
          updateBrushRing();
        }
      };
      const handleGlobalKeyUp = (e: KeyboardEvent) => {
        if (e.code === 'Space' && localSpaceHeldRef.current) {
          localSpaceHeldRef.current = false;
          setLocalSpaceHeld(false);
          updateBrushRing();
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibility);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('blur', handleWindowBlur);
        window.addEventListener('keydown', handleGlobalKeyDown);
        window.addEventListener('keyup', handleGlobalKeyUp);
      }

      return () => {
        unsubStroke();
        unsubHistory();
        unsubPixels();
        unsubDrawing();
        unsubNativeActive();
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibility);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('blur', handleWindowBlur);
          window.removeEventListener('keydown', handleGlobalKeyDown);
          window.removeEventListener('keyup', handleGlobalKeyUp);
        }
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      };
    }, [endActiveStroke, scheduleRefresh, updateBrushRing]);

    // Cleanly terminate any open stroke and release canvas backing stores on unmount.
    useEffect(() => {
      const displayEl = displayCanvasRef.current;
      const overlayEl = overlayCanvasRef.current;
      return () => {
        endActiveStroke(4);
        localTraceRef.current = null;
        reqIdRef.current += 1;
        inFlightRef.current = false;
        rerunAfterFlightRef.current = false;
        hasInitialRenderRef.current = false;
        if (bufferCanvasRef.current) {
          bufferCanvasRef.current.width = 0;
          bufferCanvasRef.current.height = 0;
          bufferCanvasRef.current = null;
        }
        bufferedCropRef.current = null;
        if (displayEl) {
          displayEl.width = 0;
          displayEl.height = 0;
        }
        if (overlayEl) {
          overlayEl.width = 0;
          overlayEl.height = 0;
        }
      };
    }, [endActiveStroke]);

    // Independent pan & draw interaction on the Second View stage.
    const panDragRef = useRef<{
      active: boolean;
      pointerId: number | null;
      lastX: number;
      lastY: number;
    }>({ active: false, pointerId: null, lastX: 0, lastY: 0 });

    const handleStagePointerDown = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 && e.button !== 1 && e.button !== 5) return;
        e.preventDefault();

        const toolState = useToolStore.getState();
        const isMiddle = e.button === 1;
        const isSpace = localSpaceHeldRef.current || toolState.quickModifiers.isSpaceDown;
        const isStrokeTool = isSecondViewStrokeTool(toolState.tool);
        const shouldDraw = !isMiddle && !isSpace && isStrokeTool && canDrawInViewRef.current;

        if (shouldDraw) {
          if (activeStrokeRef.current) {
            endActiveStroke(4);
          }
          e.currentTarget.setPointerCapture?.(e.pointerId);
          const rect = e.currentTarget.getBoundingClientRect();
          const isEraser =
            toolState.tool === 'eraser' ||
            toolState.tool === 'select-eraser' ||
            e.button === 5 ||
            (e.buttons & 32) !== 0;
          const nativeEv = (e.nativeEvent ?? e) as unknown as PointerSampleSource;
          const sample = buildSampleFromPointer(nativeEv, 1, isEraser, rect);

          activeStrokeRef.current = {
            pointerId: e.pointerId,
            pointerType: e.pointerType ?? 'mouse',
            lastDocX: sample.docX,
            lastDocY: sample.docY,
            isEraser,
          };

          hoverStagePosRef.current = {
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          };
          updateBrushRing();

          localTraceRef.current = {
            points: [{ x: sample.docX, y: sample.docY, pressure: sample.pressure }],
            color: toolState.primaryColor || '#000000',
            size: Math.max(1, toolState.brushSettings.size || 12),
            isEraser,
            usePressure: Boolean(toolState.brushSettings.usePressure) && e.pointerType === 'pen',
            pendingClearAfterRefresh: false,
          };
          presentOverlayCanvas();
          enqueueViewSamples([sample]);
          scheduleRefresh('local-stroke');
          return;
        }

        if (e.button !== 0 && e.button !== 1) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        panDragRef.current = {
          active: true,
          pointerId: e.pointerId,
          lastX: e.clientX,
          lastY: e.clientY,
        };
        isPanningRef.current = true;
        setIsPanning(true);
        updateBrushRing();
      },
      [
        buildSampleFromPointer,
        endActiveStroke,
        enqueueViewSamples,
        presentOverlayCanvas,
        scheduleRefresh,
        updateBrushRing,
      ]
    );

    const handleStagePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        hoverStagePosRef.current = {
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        };
        updateBrushRing();

        const stroke = activeStrokeRef.current;
        if (stroke && stroke.pointerId === e.pointerId) {
          const nativeEv = e.nativeEvent as PointerEvent | undefined;
          const coalesced =
            nativeEv && typeof nativeEv.getCoalescedEvents === 'function'
              ? nativeEv.getCoalescedEvents()
              : [];
          const sources: PointerSampleSource[] =
            coalesced.length > 0
              ? (coalesced as unknown as PointerSampleSource[])
              : [(nativeEv ?? e) as unknown as PointerSampleSource];

          const batch: NativeWebviewViewSample[] = [];
          const trace = localTraceRef.current;
          for (let i = 0; i < sources.length; i++) {
            const sample = buildSampleFromPointer(sources[i], 2, stroke.isEraser, rect);
            stroke.lastDocX = sample.docX;
            stroke.lastDocY = sample.docY;
            batch.push(sample);
            if (trace) {
              trace.points.push({ x: sample.docX, y: sample.docY, pressure: sample.pressure });
            }
          }
          if (trace) {
            presentOverlayCanvas();
          }
          enqueueViewSamples(batch);
          scheduleRefresh('local-stroke');
          return;
        }

        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== e.pointerId) return;
        const dx = e.clientX - drag.lastX;
        const dy = e.clientY - drag.lastY;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        if (dx === 0 && dy === 0) return;
        applyTransform((prev) => panSecondViewByStageDelta(prev, dx, dy));
      },
      [
        applyTransform,
        buildSampleFromPointer,
        enqueueViewSamples,
        presentOverlayCanvas,
        scheduleRefresh,
        updateBrushRing,
      ]
    );

    const handleStagePointerUp = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (activeStrokeRef.current && activeStrokeRef.current.pointerId === e.pointerId) {
          endActiveStroke(3, (e.nativeEvent ?? e) as unknown as PointerSampleSource);
          return;
        }
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== e.pointerId) return;
        drag.active = false;
        drag.pointerId = null;
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }
        isPanningRef.current = false;
        setIsPanning(false);
        updateBrushRing();
      },
      [endActiveStroke, updateBrushRing]
    );

    const handleStagePointerCancel = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (activeStrokeRef.current && activeStrokeRef.current.pointerId === e.pointerId) {
          endActiveStroke(4, (e.nativeEvent ?? e) as unknown as PointerSampleSource);
          return;
        }
        const drag = panDragRef.current;
        if (!drag.active || drag.pointerId !== e.pointerId) return;
        drag.active = false;
        drag.pointerId = null;
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }
        isPanningRef.current = false;
        setIsPanning(false);
        updateBrushRing();
      },
      [endActiveStroke, updateBrushRing]
    );

    const handleStagePointerLeave = useCallback(() => {
      hoverStagePosRef.current = null;
      updateBrushRing();
    }, [updateBrushRing]);

    const handleZoomIn = useCallback(() => {
      applyTransform((prev) => ({ ...prev, zoom: clampSecondViewZoom(prev.zoom * 1.25) }));
    }, [applyTransform]);

    const handleZoomOut = useCallback(() => {
      applyTransform((prev) => ({ ...prev, zoom: clampSecondViewZoom(prev.zoom / 1.25) }));
    }, [applyTransform]);

    const handleFit = useCallback(() => {
      const { width, height } = stageSizeRef.current;
      applyTransform((prev) =>
        computeSecondViewFitTransform(width, height, latestSceneRef.current.dimensions, {
          rotation: prev.rotation,
          flipX: prev.flipX,
        })
      );
    }, [applyTransform]);

    const handleZoom100 = useCallback(() => {
      applyTransform((prev) => ({ ...prev, zoom: 1 }));
    }, [applyTransform]);

    const handleRotateLeft = useCallback(() => {
      applyTransform((prev) => ({
        ...prev,
        rotation: normalizeSecondViewRotation(prev.rotation - 15),
      }));
    }, [applyTransform]);

    const handleRotateRight = useCallback(() => {
      applyTransform((prev) => ({
        ...prev,
        rotation: normalizeSecondViewRotation(prev.rotation + 15),
      }));
    }, [applyTransform]);

    const handleResetRotation = useCallback(() => {
      applyTransform((prev) => ({ ...prev, rotation: 0 }));
    }, [applyTransform]);

    const handleToggleFlipH = useCallback(() => {
      applyTransform((prev) => ({ ...prev, flipX: !prev.flipX }));
    }, [applyTransform]);

    const handleResetAll = useCallback(() => {
      const { width, height } = stageSizeRef.current;
      applyTransform(() =>
        computeSecondViewFitTransform(width, height, latestSceneRef.current.dimensions)
      );
    }, [applyTransform]);

    // Native non-passive wheel listener + native stage keydown (stops propagation ONLY for handled keys)
    // + native lostpointercapture guard so a stroke is never left open.
    useEffect(() => {
      const el = stageRef.current;
      if (!el) return;

      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const rect = el.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        applyTransform((prev) =>
          zoomSecondViewAtStagePoint(
            prev,
            sx,
            sy,
            rect.width || stageSizeRef.current.width,
            rect.height || stageSizeRef.current.height,
            prev.zoom * factor
          )
        );
      };

      const onKeyDown = (e: KeyboardEvent) => {
        if (isImeComposing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
        let handled = true;
        if (e.key === '+' || e.key === '=') {
          handleZoomIn();
        } else if (e.key === '-') {
          handleZoomOut();
        } else if (e.key === '0') {
          handleFit();
        } else if (e.key === '1') {
          handleZoom100();
        } else if (e.key === 'h' || e.key === 'H') {
          handleToggleFlipH();
        } else if (e.key === '[') {
          handleRotateLeft();
        } else if (e.key === ']') {
          handleRotateRight();
        } else {
          handled = false;
        }
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
      };

      const onLostPointerCapture = (e: Event) => {
        const pe = e as PointerEvent;
        if (
          activeStrokeRef.current &&
          (pe.pointerId === undefined || activeStrokeRef.current.pointerId === pe.pointerId)
        ) {
          endActiveStroke(4);
        }
        const drag = panDragRef.current;
        if (drag.active && (pe.pointerId === undefined || drag.pointerId === pe.pointerId)) {
          drag.active = false;
          drag.pointerId = null;
          isPanningRef.current = false;
          setIsPanning(false);
          updateBrushRing();
        }
      };

      el.addEventListener('wheel', onWheel, { passive: false });
      el.addEventListener('keydown', onKeyDown);
      el.addEventListener('lostpointercapture', onLostPointerCapture);
      return () => {
        el.removeEventListener('wheel', onWheel);
        el.removeEventListener('keydown', onKeyDown);
        el.removeEventListener('lostpointercapture', onLostPointerCapture);
      };
    }, [
      applyTransform,
      endActiveStroke,
      handleFit,
      handleRotateLeft,
      handleRotateRight,
      handleToggleFlipH,
      handleZoom100,
      handleZoomIn,
      handleZoomOut,
      updateBrushRing,
    ]);

    const stageCursorClass = isPanning
      ? 'cursor-grabbing'
      : canDrawRightNow
        ? 'cursor-crosshair'
        : 'cursor-grab';

    return (
      <div
        data-testid="second-view-panel"
        className="flex flex-col w-full h-full min-h-0 bg-ui-panel text-ui-primary select-none"
      >
        {/* Top bar: View-only badge (only when drawing is truly unavailable) + rotation & horizontal flip */}
        <div className="flex items-center justify-between gap-1 px-2 py-1 border-b border-ui-subtle shrink-0">
          {viewOnlyReason ? (
            <span
              data-testid="second-view-only-badge"
              title={viewOnlyReason}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ui-sm bg-ui-elevated/80 border border-ui-subtle text-[10px] font-medium text-ui-secondary shrink-0"
            >
              <Eye className="w-3 h-3 text-ui-muted" />
              {t('View only')}
            </span>
          ) : (
            <span className="shrink-0" />
          )}

          <div className="flex items-center gap-0.5">
            <IconButton
              data-testid="second-view-rotate-left"
              size="xs"
              icon={<RotateCcw className="w-3 h-3" />}
              onClick={handleRotateLeft}
              title={t('Rotate Left 15°')}
            />
            <button
              type="button"
              data-testid="second-view-rotation-reset"
              onClick={handleResetRotation}
              title={t('Reset Rotation')}
              className="px-1 h-5 rounded-ui-sm text-[10px] font-mono text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover transition-colors"
            >
              {formatRotationDegrees(transform.rotation)}
            </button>
            <IconButton
              data-testid="second-view-rotate-right"
              size="xs"
              icon={<RotateCw className="w-3 h-3" />}
              onClick={handleRotateRight}
              title={t('Rotate Right 15°')}
            />
            <IconButton
              data-testid="second-view-flip-h"
              size="xs"
              icon={<FlipHorizontal className="w-3 h-3" />}
              active={transform.flipX}
              aria-pressed={transform.flipX}
              onClick={handleToggleFlipH}
              title={t('Flip Horizontal')}
            />
          </div>
        </div>

        {/* Independent pan/zoom/rotate/flip + direct drawing stage */}
        <div
          ref={stageRef}
          data-testid="second-view-stage"
          tabIndex={0}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerCancel}
          onPointerLeave={handleStagePointerLeave}
          onDoubleClick={handleFit}
          className={`relative flex-1 min-h-0 w-full overflow-hidden bg-ui-canvas-matte outline-none touch-none ${stageCursorClass}`}
        >
          <canvas
            ref={displayCanvasRef}
            data-testid="second-view-canvas"
            className="block w-full h-full pointer-events-none"
          />
          <canvas
            ref={overlayCanvasRef}
            data-testid="second-view-overlay"
            className="absolute inset-0 block w-full h-full pointer-events-none"
          />
          <div
            ref={brushRingRef}
            data-testid="second-view-brush-ring"
            style={{ display: 'none' }}
            className="pointer-events-none absolute top-0 left-0 rounded-full border border-white/90 shadow-[0_0_0_1px_rgba(0,0,0,0.8)]"
          />
        </div>

        {/* Bottom bar: zoom controls */}
        <div className="flex items-center justify-between gap-1 px-2 py-1 border-t border-ui-subtle shrink-0">
          <div className="flex items-center gap-0.5">
            <IconButton
              data-testid="second-view-zoom-out"
              size="xs"
              icon={<ZoomOut className="w-3 h-3" />}
              onClick={handleZoomOut}
              title={t('Zoom Out')}
            />
            <span
              data-testid="second-view-zoom-label"
              className="min-w-[40px] text-center text-[10px] font-mono text-ui-secondary"
            >
              {formatZoomPercent(transform.zoom)}
            </span>
            <IconButton
              data-testid="second-view-zoom-in"
              size="xs"
              icon={<ZoomIn className="w-3 h-3" />}
              onClick={handleZoomIn}
              title={t('Zoom In')}
            />
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="second-view-100"
              onClick={handleZoom100}
              title={t('Actual Size (100%)')}
              className="px-1.5 h-5 rounded-ui-sm text-[10px] font-medium text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover transition-colors"
            >
              100%
            </button>
            <IconButton
              data-testid="second-view-fit"
              size="xs"
              icon={<Maximize className="w-3 h-3" />}
              onClick={handleFit}
              title={t('Fit to View')}
            />
            <button
              type="button"
              data-testid="second-view-reset"
              onClick={handleResetAll}
              title={t('Reset View')}
              className="px-1.5 h-5 rounded-ui-sm text-[10px] font-medium text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover transition-colors"
            >
              {t('Reset')}
            </button>
          </div>
        </div>
      </div>
    );
  }
);

SecondViewPanel.displayName = 'SecondViewPanel';
