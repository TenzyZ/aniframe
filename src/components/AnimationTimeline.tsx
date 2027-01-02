import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  Trash2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Download,
  GalleryHorizontal,
  Layers,
  Repeat2,
  ChartNoAxesGantt,
  ArrowLeft,
  ArrowRight,
  Minus,
  Plus,
  BoxSelect,
  X,
  ListPlus,
} from 'lucide-react';
import { AnimationTimeline as TimelineData, LayerItem, AnimationExportFormat } from '../types/editor';
import { uiStoreActions, useDocumentStore, useUiStore } from '../stores';
import { setLightPin } from '../stores/useLightTableStore';
import {
  CelBlock,
  CEL_THUMB_ROW_HEIGHT,
  CompactTrackRow,
  CurrentFrameCell,
  FrameGrid,
  RulerCells,
  TrackName,
  createPlayheadStore,
  type CelBlockHandlers,
  type CelThumbSize,
  type TrackNameHandlers,
} from './AnimationTrackRows';
import {
  AnimationCelInsertMode,
  AnimationCelSpan,
  BatchCelDurationResult,
  MAX_ANIMATION_FRAMES,
  MoveCelGapMode,
  adjustCelSpansDuration,
  assignExistingCelAtFrame,
  getCelInsertAvailability,
  getCelSpans,
  getCelSpanAtFrame,
  getCelSpansInFrameRange,
  getUnassignedCelIds,
  moveCelSpan,
  nudgeCelSpan,
  removeDrawingFromTimeline,
  setCelSpanDuration,
  setCelSpansDuration,
  unassignCelSpan,
  MAIN_TRACK_ID,
  MAX_ANIMATION_TRACKS,
  addAnimationTrack,
  deleteAnimationTrack,
  getActiveTrackId,
  listAnimationTracks,
  putTrackView,
  setActiveTrack,
  trackView,
  updateAnimationTrack,
  exportAnimationToGif,
  exportAnimationToApng,
  exportAnimationToVideo,
  exportAnimationToPngZip,
  saveAnimationBlob,
} from '../utils/animationEngine';
import {
  PLAYBACK_SPEEDS,
  playRange,
  playbackFrame,
  restorePlayhead,
  setLoopRange,
  setPlaybackSpeed,
  stopAgentPlay,
  usePlaybackStore,
  type AgentPlay,
} from '../utils/animationPlayback';
import { subscribeNativeStrokeCommitted } from '../utils/nativeEngineBridge';
import { exportSize, gifTooLarge, planExport, recordingType, saveNativeMovie } from '../utils/animationExport';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import { AnimationDrawingStrip } from './AnimationDrawingStrip';
import { PrecisionNumberInput } from './ui/PrecisionNumberInput';
import { SegmentedControl } from './ui/SegmentedControl';
import { isImeComposing, useI18n } from '../i18n';

export const TIMELINE_ZOOM_MIN_PX = 12;
export const TIMELINE_ZOOM_MAX_PX = 96;
export const TIMELINE_ZOOM_DEFAULT_PX = 30;

const MOVE_GAP_STORAGE_KEY = 'aniframe:timeline:moveGapMode';
const ZOOM_PX_STORAGE_KEY = 'aniframe:timeline:zoomPx';
const THUMB_SIZE_STORAGE_KEY = 'aniframe:timeline:thumbSize';

function readStoredString(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStoredString(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function loadMoveGapMode(): MoveCelGapMode {
  return readStoredString(MOVE_GAP_STORAGE_KEY) === 'leave' ? 'leave' : 'hold';
}

function loadZoomPx(): number {
  const parsed = Number(readStoredString(ZOOM_PX_STORAGE_KEY));
  if (!Number.isFinite(parsed)) return TIMELINE_ZOOM_DEFAULT_PX;
  return Math.max(TIMELINE_ZOOM_MIN_PX, Math.min(TIMELINE_ZOOM_MAX_PX, Math.round(parsed)));
}

function loadThumbSize(): CelThumbSize {
  const raw = readStoredString(THUMB_SIZE_STORAGE_KEY);
  return raw === 'small' || raw === 'large' ? raw : 'medium';
}

/** Keeps the timeline frame under the pointer pinned when zooming around the cursor. */
export function computeZoomedScrollLeft(
  scrollLeft: number,
  pointerOffsetX: number,
  oldFramePx: number,
  newFramePx: number
): number {
  if (oldFramePx <= 0 || newFramePx <= 0) return Math.max(0, scrollLeft);
  const contentX = Math.max(0, scrollLeft + pointerOffsetX);
  const anchorFrame = contentX / oldFramePx;
  return Math.max(0, Math.round(anchorFrame * newFramePx - pointerOffsetX));
}

interface TimelineDragPreview {
  mode: 'move' | 'resize' | 'batch-resize';
  layerId: string;
  activeStartFrame: number;
  previewTimeline: TimelineData;
  previewSelectedStarts?: number[];
  batchDelta?: number;
}

interface CelActionsMenuState {
  targetFrame: number;
  anchor: 'header' | 'context';
  left?: number;
}

export interface AnimationTimelineProps {
  timeline: TimelineData;
  onChangeTimeline: (timeline: TimelineData, historyLabel?: string) => void;
  layers: LayerItem[];
  dimensions: { width: number; height: number };
  onAddCel: (frameIndex: number) => void;
  onCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  onSelectCelLayer?: (layerId: string) => void;
  activeLayerId?: string;
  onClose?: () => void;
}

export const AnimationTimeline: React.FC<AnimationTimelineProps> = ({
  timeline: fullTimeline,
  onChangeTimeline: commitTimeline,
  layers,
  dimensions,
  onAddCel,
  onCelAction,
  onSelectCelLayer,
  activeLayerId,
  onClose,
}) => {
  const { t } = useI18n();
  const activeTrackId = getActiveTrackId(fullTimeline);
  // The full editor below shows and edits one track; `onChangeTimeline` puts it back among the others.
  const timeline = useMemo(() => trackView(fullTimeline, activeTrackId), [fullTimeline, activeTrackId]);
  const fullTimelineRef = useRef(fullTimeline);
  fullTimelineRef.current = fullTimeline;
  const commitTimelineRef = useRef(commitTimeline);
  commitTimelineRef.current = commitTimeline;
  const onChangeTimeline = useCallback((next: TimelineData) => {
    const full = fullTimelineRef.current;
    commitTimelineRef.current(putTrackView(full, getActiveTrackId(full), next));
  }, []);
  const [renaming, setRenaming] = useState<{ trackId: string; draft: string } | null>(null);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const [view, setView] = useState<'timing' | 'drawings'>('timing');
  const [compact, setCompact] = useState(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [showOnionSettings, setShowOnionSettings] = useState<boolean>(false);
  const [celActionsMenu, setCelActionsMenu] = useState<CelActionsMenuState | null>(null);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [exportFormat, setExportFormat] = useState<AnimationExportFormat>('mp4');
  const [exportEdge, setExportEdge] = useState(0);
  const [exportFps, setExportFps] = useState(0);
  const [hasFfmpeg, setHasFfmpeg] = useState<boolean | null>(null);
  const [exportError, setExportError] = useState('');
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [dragPreview, setDragPreview] = useState<TimelineDragPreview | null>(null);
  const [durationDraft, setDurationDraft] = useState<string>('');
  const [selectedCelStarts, setSelectedCelStarts] = useState<number[]>([]);
  const [isDragSelectMode, setIsDragSelectMode] = useState<boolean>(false);
  const [selectionMarquee, setSelectionMarquee] = useState<{
    startFrame: number;
    endFrame: number;
  } | null>(null);
  const [batchDurationDraft, setBatchDurationDraft] = useState<string>('');
  const [moveGapMode, setMoveGapMode] = useState<MoveCelGapMode>(loadMoveGapMode);
  const [zoomPx, setZoomPx] = useState<number>(loadZoomPx);
  const [thumbSize, setThumbSize] = useState<CelThumbSize>(loadThumbSize);
  const [showUnassignedList, setShowUnassignedList] = useState<boolean>(false);
  const [unassignedNotice, setUnassignedNotice] = useState<{ layerId: string; name: string } | null>(null);

  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingZoomScrollRef = useRef<number | null>(null);
  const unassignedListRef = useRef<HTMLDivElement | null>(null);
  const unassignedNoticeTimerRef = useRef<number | null>(null);
  const moveGapModeRef = useRef<MoveCelGapMode>(moveGapMode);
  moveGapModeRef.current = moveGapMode;
  const zoomPxRef = useRef<number>(zoomPx);
  zoomPxRef.current = zoomPx;
  const playheadRef = useRef<HTMLDivElement>(null);
  const exportDialogRef = useRef<HTMLDialogElement>(null);
  const celActionsTriggerRef = useRef<HTMLButtonElement>(null);
  const onionTriggerRef = useRef<HTMLButtonElement>(null);
  const onionSettingsRef = useRef<HTMLDivElement | null>(null);
  const celActionsWrapRef = useRef<HTMLDivElement | null>(null);
  const celActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const selectionAnchorStartRef = useRef<number | null>(null);
  const timelineRef = useRef<TimelineData>(timeline);
  timelineRef.current = timeline;
  const onChangeTimelineRef = useRef(onChangeTimeline);
  onChangeTimelineRef.current = onChangeTimeline;
  const selectedCelStartsRef = useRef<number[]>(selectedCelStarts);
  selectedCelStartsRef.current = selectedCelStarts;

  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);
  const validLayerIdsRef = useRef<ReadonlySet<string>>(validLayerIds);
  validLayerIdsRef.current = validLayerIds;
  const layersById = useMemo(() => new Map(layers.map((l) => [l.id, l])), [layers]);
  const layersByIdRef = useRef<ReadonlyMap<string, LayerItem>>(layersById);
  layersByIdRef.current = layersById;

  const displayTimeline = dragPreview ? dragPreview.previewTimeline : timeline;
  const celSpans = useMemo(
    () => getCelSpans(displayTimeline, validLayerIds),
    [displayTimeline.cels, displayTimeline.totalFrames, validLayerIds]
  );
  const exposureCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const span of celSpans) {
      counts.set(span.layerId, (counts.get(span.layerId) ?? 0) + 1);
    }
    return counts;
  }, [celSpans]);
  const unassignedIds = useMemo(
    () => getUnassignedCelIds(fullTimeline),
    [fullTimeline.unassignedCels, fullTimeline.tracks]
  );
  const unassignedLayers = useMemo(
    () => unassignedIds.map((id) => layersById.get(id)).filter((l): l is LayerItem => Boolean(l)),
    [unassignedIds, layersById]
  );
  const reusableLayers = useMemo(() => {
    const seen = new Set<string>();
    const out: LayerItem[] = [];
    for (const span of celSpans) {
      if (seen.has(span.layerId)) continue;
      const layer = layersById.get(span.layerId);
      if (layer) {
        seen.add(span.layerId);
        out.push(layer);
      }
    }
    for (const layer of unassignedLayers) {
      if (!seen.has(layer.id)) {
        seen.add(layer.id);
        out.push(layer);
      }
    }
    return out;
  }, [celSpans, unassignedLayers, layersById]);

  React.useLayoutEffect(() => {
    if (pendingZoomScrollRef.current !== null && timelineScrollRef.current) {
      timelineScrollRef.current.scrollLeft = pendingZoomScrollRef.current;
      pendingZoomScrollRef.current = null;
    }
  }, [zoomPx]);

  useEffect(() => {
    return () => {
      if (unassignedNoticeTimerRef.current !== null) {
        window.clearTimeout(unassignedNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (unassignedLayers.length === 0) setShowUnassignedList(false);
  }, [unassignedLayers.length]);

  useEffect(() => {
    if (!showUnassignedList) return;
    const handleOutside = (e: PointerEvent) => {
      if (unassignedListRef.current && !unassignedListRef.current.contains(e.target as Node)) {
        setShowUnassignedList(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowUnassignedList(false);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [showUnassignedList]);

  const showUnassignedNoticeFor = useCallback((layerId: string) => {
    if (unassignedNoticeTimerRef.current !== null) {
      window.clearTimeout(unassignedNoticeTimerRef.current);
    }
    const name = layersByIdRef.current.get(layerId)?.name || t('Cel');
    setUnassignedNotice({ layerId, name });
    unassignedNoticeTimerRef.current = window.setTimeout(() => {
      setUnassignedNotice(null);
      unassignedNoticeTimerRef.current = null;
    }, 8000);
  }, [t]);

  const handleToggleMoveGapMode = useCallback(() => {
    setMoveGapMode((prev) => {
      const next: MoveCelGapMode = prev === 'hold' ? 'leave' : 'hold';
      writeStoredString(MOVE_GAP_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const handleSetZoomPx = useCallback((nextRaw: number) => {
    const next = Math.max(TIMELINE_ZOOM_MIN_PX, Math.min(TIMELINE_ZOOM_MAX_PX, Math.round(nextRaw)));
    writeStoredString(ZOOM_PX_STORAGE_KEY, String(next));
    setZoomPx(next);
  }, []);

  const handleSetThumbSize = useCallback((next: CelThumbSize) => {
    writeStoredString(THUMB_SIZE_STORAGE_KEY, next);
    setThumbSize(next);
  }, []);

  const handleTimelineWheel = useCallback((e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const scrollEl = timelineScrollRef.current;
    const oldPx = zoomPxRef.current;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    let nextPx = Math.max(TIMELINE_ZOOM_MIN_PX, Math.min(TIMELINE_ZOOM_MAX_PX, Math.round(oldPx * factor)));
    if (nextPx === oldPx) {
      nextPx = Math.max(
        TIMELINE_ZOOM_MIN_PX,
        Math.min(TIMELINE_ZOOM_MAX_PX, oldPx + (e.deltaY < 0 ? 2 : -2))
      );
    }
    if (nextPx === oldPx) return;
    if (scrollEl) {
      const rect = scrollEl.getBoundingClientRect();
      const pointerOffsetX = Math.max(0, e.clientX - rect.left);
      pendingZoomScrollRef.current = computeZoomedScrollLeft(scrollEl.scrollLeft, pointerOffsetX, oldPx, nextPx);
    }
    writeStoredString(ZOOM_PX_STORAGE_KEY, String(nextPx));
    setZoomPx(nextPx);
  }, []);

  // React listens for the wheel passively, so it could not keep the window itself from zooming.
  useEffect(() => {
    const el = timelineScrollRef.current;
    if (!el || compact) return;
    el.addEventListener('wheel', handleTimelineWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleTimelineWheel);
  }, [compact, handleTimelineWheel]);

  const handleUnassignAtFrame = useCallback(
    (frameIndex: number) => {
      const full = fullTimelineRef.current;
      const track = getActiveTrackId(full);
      const res = unassignCelSpan(full, track, frameIndex, validLayerIdsRef.current);
      if (!res) return;
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      commitTimelineRef.current(res.timeline, t('Unassign Cel Frame {n}', { n: frameIndex + 1 }));
      if (res.wasLastExposure) {
        showUnassignedNoticeFor(res.layerId);
      }
    },
    [showUnassignedNoticeFor, t]
  );

  const handleUnassignSelectedCels = useCallback(() => {
    let nextFull = fullTimelineRef.current;
    const track = getActiveTrackId(nextFull);
    let lastUnassignedId: string | null = null;
    for (const startFrame of [...selectedCelStartsRef.current].sort((a, b) => b - a)) {
      const res = unassignCelSpan(nextFull, track, startFrame, validLayerIdsRef.current);
      if (!res) continue;
      nextFull = res.timeline;
      if (res.wasLastExposure) lastUnassignedId = res.layerId;
    }
    setIsPlaying(false);
    setSelectedCelStarts([]);
    if (nextFull === fullTimelineRef.current) return;
    commitTimelineRef.current(nextFull, t('Unassign Cels'));
    if (lastUnassignedId) showUnassignedNoticeFor(lastUnassignedId);
  }, [showUnassignedNoticeFor, t]);

  const handlePinToLightTable = useCallback((layerId: string) => {
    setCelActionsMenu(null);
    const docId = useDocumentStore.getState().activeDocumentId;
    if (docId) setLightPin(docId, layerId);
  }, []);

  const handleDeleteDrawing = useCallback(
    (layerId: string, targetFrame?: number) => {
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      setUnassignedNotice((curr) => (curr?.layerId === layerId ? null : curr));
      if (targetFrame !== undefined && onCelAction) {
        onCelAction('delete-drawing', targetFrame);
        return;
      }
      const full = fullTimelineRef.current;
      commitTimelineRef.current(removeDrawingFromTimeline(full, layerId), t('Delete Drawing'));
    },
    [onCelAction, t]
  );

  const handleReuseDrawingAtFrame = useCallback(
    (layerId: string, targetFrame: number) => {
      const full = fullTimelineRef.current;
      const track = getActiveTrackId(full);
      const res = assignExistingCelAtFrame(full, track, targetFrame, layerId, undefined, validLayerIdsRef.current);
      if (!res) {
        uiStoreActions.showToast(t('Could not assign this drawing at frame {n}', { n: targetFrame + 1 }));
        return;
      }
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      setShowUnassignedList(false);
      setUnassignedNotice((curr) => (curr?.layerId === layerId ? null : curr));
      commitTimelineRef.current(res.timeline, t('Reuse Cel Drawing'));
      onSelectCelLayer?.(layerId);
    },
    [onSelectCelLayer, t]
  );
  const [playhead] = useState(() => createPlayheadStore(timeline.currentFrame));
  React.useLayoutEffect(() => {
    playhead.set(displayTimeline.currentFrame);
  }, [playhead, displayTimeline.currentFrame]);
  const activeSpan = celSpans.find(
    (s) => displayTimeline.currentFrame >= s.startFrame &&
      displayTimeline.currentFrame < s.startFrame + s.duration
  );

  const effectiveSelectedStarts = useMemo(() => {
    if (dragPreview?.previewSelectedStarts) {
      return dragPreview.previewSelectedStarts;
    }
    if (selectionMarquee) {
      return getCelSpansInFrameRange(
        displayTimeline,
        selectionMarquee.startFrame,
        selectionMarquee.endFrame,
        validLayerIds
      ).map((s) => s.startFrame);
    }
    const validStarts = new Set(celSpans.map((s) => s.startFrame));
    return selectedCelStarts.filter((start) => validStarts.has(start));
  }, [dragPreview?.previewSelectedStarts, selectionMarquee, displayTimeline, validLayerIds, celSpans, selectedCelStarts]);

  const selectedStartSet = useMemo(() => new Set(effectiveSelectedStarts), [effectiveSelectedStarts]);
  const selectedSpans = useMemo(
    () => celSpans.filter((s) => selectedStartSet.has(s.startFrame)),
    [celSpans, selectedStartSet]
  );
  const isMultiSelected = selectedSpans.length > 1;

  const menuAvailability = useMemo(
    () =>
      celActionsMenu
        ? getCelInsertAvailability(timeline, celActionsMenu.targetFrame, validLayerIds)
        : null,
    [celActionsMenu, timeline, validLayerIds]
  );

  useEffect(() => {
    setDurationDraft(activeSpan ? String(activeSpan.duration) : '');
  }, [activeSpan?.startFrame, activeSpan?.duration, activeSpan?.layerId]);

  useEffect(() => {
    if (!compact && !dragPreview) {
      playheadRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [timeline.currentFrame, compact, view, dragPreview]);

  useEffect(() => {
    const dialog = exportDialogRef.current;
    if (!dialog || !showExportModal) return;
    dialog.showModal();
    useUiStore.setState({ isAnimationExportModalOpen: true });
    let closed = false;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<boolean>('timelapse_check_ffmpeg'))
      .catch(() => false)
      .then(available => {
        if (!closed) setHasFfmpeg(available);
      });
    return () => {
      closed = true;
      useUiStore.setState({ isAnimationExportModalOpen: false });
      dialog.close();
    };
  }, [showExportModal]);

  useEffect(() => {
    if (selectedSpans.length > 1) {
      const firstDur = selectedSpans[0].duration;
      const allSame = selectedSpans.every((s) => s.duration === firstDur);
      setBatchDurationDraft(allSame ? String(firstDur) : '');
    } else {
      setBatchDurationDraft('');
    }
  }, [selectedSpans]);

  useEffect(() => {
    notifyOccludersDirty();
  }, [showOnionSettings, Boolean(celActionsMenu), celActionsMenu?.anchor, celActionsMenu?.left]);

  // Close cel actions popover/context menu on outside click or Escape
  useEffect(() => {
    if (!celActionsMenu) return;
    celActionsMenuRef.current?.querySelector?.<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const inHeaderWrap = Boolean(
        celActionsWrapRef.current && target && celActionsWrapRef.current.contains(target)
      );
      const inContextMenu = Boolean(
        celActionsMenuRef.current && target && celActionsMenuRef.current.contains(target)
      );
      if (!inHeaderWrap && !inContextMenu) {
        setCelActionsMenu(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setCelActionsMenu(null);
        celActionsTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [celActionsMenu]);

  // Close onion skin settings popover on outside click or Escape
  useEffect(() => {
    if (!showOnionSettings) return;
    const handleOutside = (e: PointerEvent) => {
      if (onionSettingsRef.current && !onionSettingsRef.current.contains(e.target as Node)) {
        setShowOnionSettings(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowOnionSettings(false);
        onionTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [showOnionSettings]);

  // Playback belongs to this document's dock. Never publish a timeline from cleanup:
  // the user may already have disabled animation or switched documents.
  useEffect(() => {
    const curr = timelineRef.current;
    if (Boolean(curr.isPlaying) !== isPlaying) {
      onChangeTimelineRef.current({
        ...curr,
        isPlaying,
      });
    }
  }, [isPlaying]);

  // An agent's play (animation_play) runs on the same timer and button as the artist's.
  const agentPlay = usePlaybackStore((s) => (s.play && s.play.docId === activeDocumentId ? s.play : null));
  const speed = usePlaybackStore((s) => s.speed);
  const loopRange = usePlaybackStore((s) => (activeDocumentId ? s.ranges[activeDocumentId] : undefined));
  const runningPlayRef = useRef<AgentPlay | null>(null);
  /** The frame playback last asked for, to tell its own moves from the artist's. */
  const writtenRef = useRef<number | null>(null);

  useEffect(() => {
    if (!activeDocumentId) return;
    usePlaybackStore.setState({ host: activeDocumentId });
    return () => {
      const { host, play } = usePlaybackStore.getState();
      if (host === activeDocumentId) usePlaybackStore.setState({ host: null });
      if (play?.docId === activeDocumentId) {
        stopAgentPlay();
        restorePlayhead(activeDocumentId, play.back);
      }
    };
  }, [activeDocumentId]);

  // Pausing, scrubbing or editing the timeline ends an agent's play too.
  useEffect(() => {
    if (!isPlaying && runningPlayRef.current && agentPlay) stopAgentPlay();
  }, [isPlaying]);

  useEffect(() => {
    if (agentPlay) {
      runningPlayRef.current = agentPlay;
      setIsPlaying(true);
      return;
    }
    const ran = runningPlayRef.current;
    if (!ran) return;
    runningPlayRef.current = null;
    setIsPlaying(false);
    const curr = timelineRef.current;
    // A frame the artist chose meanwhile stays.
    if (curr.currentFrame !== writtenRef.current) return;
    onChangeTimelineRef.current({
      ...curr,
      currentFrame: Math.min(ran.back, curr.totalFrames - 1),
      isPlaying: false,
    });
  }, [agentPlay]);

  // Esc, or the next press on the canvas, stops an agent's play. That press draws nothing, because
  // the layer under it is the one of a frame that is about to leave the screen.
  useEffect(() => {
    if (!agentPlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      stopAgentPlay();
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (e.button !== 0 || !target?.closest?.('[data-chrome-canvas-stage]')) return;
      if (target.closest('[data-native-occluder]')) return;
      e.preventDefault();
      e.stopPropagation();
      stopAgentPlay();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    // A pen can draw straight into the engine. Its stroke stays in view: the playhead is not moved.
    const offStrokes = subscribeNativeStrokeCommitted(() => {
      writtenRef.current = null;
      stopAgentPlay();
    });
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
      offStrokes();
    };
  }, [agentPlay]);

  // Playback timer loop
  React.useLayoutEffect(() => {
    // An agent's play that is ending must not go on as the artist's while the playhead returns.
    if (!isPlaying || (!agentPlay && runningPlayRef.current)) return;

    const fps = Math.max(1, timeline.fps);
    const rate = agentPlay ? agentPlay.speed : speed;
    const bounds = () => {
      const total = timelineRef.current.totalFrames;
      return agentPlay
        ? { from: Math.min(agentPlay.from, total - 1), to: Math.min(agentPlay.to, total - 1) }
        : playRange(loopRange, total);
    };
    const { from, to } = bounds();
    const here = timelineRef.current.currentFrame;
    let anchor = { time: performance.now(), frame: !agentPlay && here >= from && here <= to ? here : from };
    writtenRef.current = null;

    let seen: TimelineData | null = null;

    const tick = () => {
      const curr = timelineRef.current;
      // Judged only on a timeline rendered since the last tick, or a late render would look like a step.
      const moved = curr !== seen && writtenRef.current !== null && curr.currentFrame !== writtenRef.current;
      seen = curr;
      if (agentPlay) {
        if (moved || agentPlay.isRevoked?.()) {
          stopAgentPlay();
          return;
        }
      } else if (moved) {
        // The artist stepped while it played: go on from there.
        anchor = { time: performance.now(), frame: curr.currentFrame };
      }
      const { frame, done } = playbackFrame(performance.now() - anchor.time, {
        fps,
        speed: rate,
        ...bounds(),
        start: anchor.frame,
        loop: agentPlay ? agentPlay.loop : Boolean(curr.loop),
      });
      if (done && agentPlay) {
        stopAgentPlay();
        return;
      }
      writtenRef.current = frame;
      if (frame !== curr.currentFrame || done) {
        onChangeTimelineRef.current({ ...curr, currentFrame: frame, isPlaying: !done });
      }
      if (done) setIsPlaying(false);
    };
    // Several ticks a frame, so that a frame is never shown much later than it is due.
    const timer = window.setInterval(tick, Math.max(4, Math.min(16, Math.floor(1000 / (fps * rate * 4)))));

    return () => window.clearInterval(timer);
  }, [isPlaying, timeline.fps, speed, loopRange, agentPlay]);

  // Follow playhead moves only. A thumbnail, agent edit or tab switch must leave the
  // artist's layer alone. A track click already selects the clicked cel itself.
  const lastPosition = useRef({ activeDocumentId, activeTrackId, frame: timeline.currentFrame });
  useEffect(() => {
    const previous = lastPosition.current;
    const frame = timeline.currentFrame;
    if (previous.activeDocumentId === activeDocumentId && previous.activeTrackId === activeTrackId && previous.frame === frame) return;
    lastPosition.current = { activeDocumentId, activeTrackId, frame };
    if (previous.activeDocumentId !== activeDocumentId || previous.activeTrackId !== activeTrackId) return;
    const celId = timeline.cels[frame];
    if (celId && celId !== activeLayerId && validLayerIds.has(celId)) onSelectCelLayer?.(celId);
  }, [activeDocumentId, activeTrackId, activeLayerId, timeline.currentFrame, timeline.cels, validLayerIds, onSelectCelLayer]);

  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      scrubCleanupRef.current?.();
      scrubCleanupRef.current = null;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const clientXToFrame = useCallback((clientX: number, totalFramesOverride?: number): number => {
    if (!scrubberRef.current) return 0;
    const rect = scrubberRef.current.getBoundingClientRect();
    const totalFrames = Math.max(1, totalFramesOverride ?? timelineRef.current.totalFrames);
    if (rect.width <= 0) return 0;
    const clampedX = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = clampedX / rect.width;
    return Math.max(0, Math.min(totalFrames - 1, Math.floor(ratio * totalFrames)));
  }, []);

  // Handle Scrub Click/Drag
  const handleScrub = useCallback(
    (clientX: number) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const curr = timelineRef.current;
      const newFrame = clientXToFrame(clientX, curr.totalFrames);

      onChangeTimelineRef.current({
        ...curr,
        currentFrame: newFrame,
      });
    },
    [clientXToFrame]
  );

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setIsPlaying(false);
    setCelActionsMenu(null);
    scrubCleanupRef.current?.();
    handleScrub(e.clientX);

    const onPointerMove = (ev: PointerEvent) => handleScrub(ev.clientX);
    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (scrubCleanupRef.current === cleanup) {
        scrubCleanupRef.current = null;
      }
    };

    scrubCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  // Drag-select marquee across the cel track (works from empty track slots, Shift+Drag, or Select mode)
  const startMarqueeSelection = useCallback(
    (
      startClientX: number,
      anchorFrame: number,
      options: {
        onSimpleClick: () => void;
        additive?: boolean;
      }
    ) => {
      scrubCleanupRef.current?.();
      dragCleanupRef.current?.();

      const startX = startClientX;
      const baseSelection = options.additive ? [...selectedCelStartsRef.current] : [];
      let hasDragged = false;
      let cancelled = false;
      let latestEndFrame = anchorFrame;

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (!hasDragged) {
          if (Math.abs(ev.clientX - startX) < 4) return;
          hasDragged = true;
          setIsPlaying(false);
        }
        const currFrame = clientXToFrame(ev.clientX, timelineRef.current.totalFrames);
        latestEndFrame = currFrame;
        setSelectionMarquee({ startFrame: anchorFrame, endFrame: currFrame });
      };

      const onCancel = () => {
        cancelled = true;
        cleanup();
        setSelectionMarquee(null);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          onCancel();
        }
      };

      const onPointerUp = () => {
        cleanup();
        setSelectionMarquee(null);
        if (cancelled) return;
        if (!hasDragged) {
          options.onSimpleClick();
          return;
        }
        const hitSpans = getCelSpansInFrameRange(
          timelineRef.current,
          anchorFrame,
          latestEndFrame,
          validLayerIdsRef.current
        );
        const merged = Array.from(
          new Set([...baseSelection, ...hitSpans.map((s) => s.startFrame)])
        ).sort((a, b) => a - b);
        setSelectedCelStarts(merged);
        if (merged.length > 0) {
          selectionAnchorStartRef.current = merged[0];
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    },
    [clientXToFrame]
  );

  // Clicking empty track space scrubs playhead; dragging across empty space marquee-selects cels
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    const downFrame = clientXToFrame(e.clientX, timelineRef.current.totalFrames);
    startMarqueeSelection(e.clientX, downFrame, {
      additive: e.ctrlKey || e.metaKey,
      onSimpleClick: () => {
        setSelectedCelStarts([]);
        onChangeTimelineRef.current({
          ...timelineRef.current,
          currentFrame: downFrame,
        });
      },
    });
  };

  // Drag a cel block body horizontally to rearrange drawings, or Shift/Select-mode drag to marquee-select
  const handleCelBodyPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    const startTl = timelineRef.current;
    const downFrame = clientXToFrame(e.clientX, startTl.totalFrames);

    // Ctrl/Cmd + Click: toggle this cel in multi-cel selection
    if (e.ctrlKey || e.metaKey) {
      const currentSpans = getCelSpans(startTl, validLayerIdsRef.current);
      const validSet = new Set(currentSpans.map((s) => s.startFrame));
      const existing = selectedCelStartsRef.current.filter((st) => validSet.has(st));
      const curActiveSpan = getCelSpanAtFrame(startTl, startTl.currentFrame, validLayerIdsRef.current);
      const seed =
        existing.length > 0
          ? existing
          : curActiveSpan && curActiveSpan.startFrame !== span.startFrame
            ? [curActiveSpan.startFrame]
            : [];
      const nextSet = new Set(seed);
      if (nextSet.has(span.startFrame)) {
        nextSet.delete(span.startFrame);
      } else {
        nextSet.add(span.startFrame);
      }
      const sorted = Array.from(nextSet).sort((a, b) => a - b);
      setSelectedCelStarts(sorted);
      selectionAnchorStartRef.current = span.startFrame;
      return;
    }

    // Shift + Drag/Click OR Drag-Select Mode: marquee drag-select across cels (or range select on click)
    if (e.shiftKey || isDragSelectMode) {
      const isShift = Boolean(e.shiftKey);
      startMarqueeSelection(e.clientX, downFrame, {
        onSimpleClick: () => {
          if (isShift) {
            const curSpans = getCelSpans(timelineRef.current, validLayerIdsRef.current);
            const curActive = getCelSpanAtFrame(
              timelineRef.current,
              timelineRef.current.currentFrame,
              validLayerIdsRef.current
            );
            const anchorStart =
              selectionAnchorStartRef.current ?? curActive?.startFrame ?? span.startFrame;
            const lo = Math.min(anchorStart, span.startFrame);
            const hi = Math.max(anchorStart, span.startFrame);
            const rangeStarts = curSpans
              .filter((s) => s.startFrame >= lo && s.startFrame <= hi)
              .map((s) => s.startFrame);
            setSelectedCelStarts(rangeStarts);
          } else {
            setSelectedCelStarts([span.startFrame]);
            selectionAnchorStartRef.current = span.startFrame;
            onChangeTimelineRef.current({
              ...timelineRef.current,
              currentFrame: downFrame,
            });
          }
        },
      });
      return;
    }

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const grabOffset = Math.max(0, Math.min(span.duration - 1, downFrame - span.startFrame));

    let hasDragged = false;
    let cancelled = false;
    let latestPreview: TimelineData | null = null;
    let lastClientX = startX;
    let lastAltKey = Boolean(e.altKey);

    const updateMovePreview = (clientX: number, altKey: boolean) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const effectiveGapMode: MoveCelGapMode = altKey
        ? (moveGapModeRef.current === 'hold' ? 'leave' : 'hold')
        : moveGapModeRef.current;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawFrame = Math.floor(((clientX - rect.left) / rect.width) * activeTotal);
      const maxStart = effectiveGapMode === 'hold'
        ? Math.max(0, startTl.totalFrames - 1)
        : Math.max(0, Math.min(startTl.totalFrames - 1, MAX_ANIMATION_FRAMES - span.duration));
      const desiredStart = Math.max(0, Math.min(maxStart, rawFrame - grabOffset));

      const nextPreview = moveCelSpan(
        startTl,
        span.startFrame,
        desiredStart,
        validLayerIdsRef.current,
        effectiveGapMode
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'move',
        layerId: span.layerId,
        activeStartFrame: nextPreview === startTl ? span.startFrame : nextPreview.currentFrame,
        previewTimeline: nextPreview,
      });
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastAltKey = Boolean(ev.altKey);
      if (!hasDragged) {
        if (Math.abs(ev.clientX - startX) < 4) return;
        hasDragged = true;
        setIsPlaying(false);
        setSelectedCelStarts([]);
      }
      updateMovePreview(ev.clientX, Boolean(ev.altKey));
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      } else if (ev.key === 'Alt' && hasDragged && !lastAltKey) {
        lastAltKey = true;
        updateMovePreview(lastClientX, true);
      }
    };

    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === 'Alt' && hasDragged && lastAltKey) {
        lastAltKey = false;
        updateMovePreview(lastClientX, false);
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (!hasDragged) {
        setSelectedCelStarts([]);
        selectionAnchorStartRef.current = span.startFrame;
        onChangeTimelineRef.current({
          ...timelineRef.current,
          currentFrame: downFrame,
        });
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
  };

  // Drag the right edge of a cel block to adjust its frame count (or all selected cels together!)
  const handleCelResizePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    span: AnimationCelSpan
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setCelActionsMenu(null);

    scrubCleanupRef.current?.();
    dragCleanupRef.current?.();
    setIsPlaying(false);

    const startTl = timelineRef.current;
    const validStarts = new Set(
      getCelSpans(startTl, validLayerIdsRef.current).map((s) => s.startFrame)
    );
    const activeBatchStarts = selectedCelStartsRef.current.filter((st) => validStarts.has(st));
    const isBatchResize =
      activeBatchStarts.length > 1 && activeBatchStarts.includes(span.startFrame);

    let cancelled = false;
    let latestPreview: TimelineData | null = null;
    let latestBatchResult: BatchCelDurationResult | null = null;

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!scrubberRef.current) return;
      const rect = scrubberRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;

      const activeTotal = (latestPreview ?? startTl).totalFrames;
      const rawEndFrame = Math.round(((ev.clientX - rect.left) / rect.width) * activeTotal);
      const clampedEnd = Math.max(span.startFrame + 1, Math.min(MAX_ANIMATION_FRAMES, rawEndFrame));
      const desiredDuration = Math.max(1, clampedEnd - span.startFrame);

      if (isBatchResize) {
        const delta = desiredDuration - span.duration;
        const batchRes = adjustCelSpansDuration(
          startTl,
          activeBatchStarts,
          delta,
          validLayerIdsRef.current
        );
        latestBatchResult = batchRes;
        latestPreview = batchRes.timeline;
        setDragPreview({
          mode: 'batch-resize',
          layerId: span.layerId,
          activeStartFrame: span.startFrame,
          previewTimeline: batchRes.timeline,
          previewSelectedStarts: batchRes.selectedStartFrames,
          batchDelta: delta,
        });
        return;
      }

      const nextPreview = setCelSpanDuration(
        startTl,
        span.startFrame,
        desiredDuration,
        validLayerIdsRef.current
      );
      latestPreview = nextPreview;
      setDragPreview({
        mode: 'resize',
        layerId: span.layerId,
        activeStartFrame: span.startFrame,
        previewTimeline: nextPreview,
      });
    };

    const onCancel = () => {
      cancelled = true;
      cleanup();
      setDragPreview(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };

    const onPointerUp = () => {
      cleanup();
      setDragPreview(null);
      if (cancelled) return;
      if (isBatchResize && latestBatchResult && latestBatchResult.timeline !== startTl) {
        setSelectedCelStarts(latestBatchResult.selectedStartFrames);
        onChangeTimelineRef.current(latestBatchResult.timeline);
        return;
      }
      if (latestPreview && latestPreview !== startTl) {
        onChangeTimelineRef.current(latestPreview);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const handleCelContextMenu = (
    e: React.MouseEvent,
    span: AnimationCelSpan
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setIsPlaying(false);
    setShowOnionSettings(false);
    const rootRect = timelineRootRef.current?.getBoundingClientRect();
    const menuWidth = 224;
    let left = 12;
    if (rootRect) {
      const relX = e.clientX - rootRect.left;
      left = Math.max(8, Math.min(Math.max(8, rootRect.width - menuWidth - 8), Math.round(relX)));
    }
    setCelActionsMenu({
      targetFrame: activeSpan?.startFrame === span.startFrame ? timeline.currentFrame : span.startFrame,
      anchor: 'context',
      left,
    });
  };

  const handleTriggerCelAction = useCallback(
    (mode: AnimationCelInsertMode) => {
      if (!celActionsMenu) return;
      const targetFrame = celActionsMenu.targetFrame;
      setIsPlaying(false);
      setSelectedCelStarts([]);
      setCelActionsMenu(null);
      onCelAction?.(mode, targetFrame);
      celActionsTriggerRef.current?.focus();
    },
    [celActionsMenu, onCelAction]
  );

  const handleAdjustSelectedCelsDuration = useCallback((delta: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = adjustCelSpansDuration(curr, starts, delta, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleSetSelectedCelsDuration = useCallback((targetDuration: number) => {
    const curr = timelineRef.current;
    const starts = selectedCelStartsRef.current;
    if (starts.length === 0) return;
    setIsPlaying(false);
    const res = setCelSpansDuration(curr, starts, targetDuration, validLayerIdsRef.current);
    setSelectedCelStarts(res.selectedStartFrames);
    if (res.timeline !== curr) {
      onChangeTimelineRef.current(res.timeline);
    }
  }, []);

  const handleChangeActiveCelDuration = useCallback(
    (nextDuration: number) => {
      const curr = timelineRef.current;
      const span = getCelSpanAtFrame(curr, curr.currentFrame, validLayerIdsRef.current);
      if (!span) return;
      setIsPlaying(false);
      const next = setCelSpanDuration(curr, span.startFrame, nextDuration, validLayerIdsRef.current);
      if (next !== curr) {
        onChangeTimelineRef.current(next);
      }
    },
    []
  );

  const handleNudgeActiveCel = useCallback((direction: -1 | 1) => {
    const curr = timelineRef.current;
    setIsPlaying(false);
    const next = nudgeCelSpan(curr, curr.currentFrame, direction, validLayerIdsRef.current);
    if (next !== curr) {
      onChangeTimelineRef.current(next);
    }
  }, []);

  // Keyboard navigation shortcuts (Alt+Space anywhere, or Space when timeline has focus, avoiding canvas Space-pan collision)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return;
      const target = e.target as HTMLElement | null;
      if (
        timelineRootRef.current?.closest?.('[hidden], [inert]') ||
        celActionsMenu || showOnionSettings || showUnassignedList ||
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      const isTimelineFocused = Boolean(
        timelineRootRef.current && document.activeElement && timelineRootRef.current.contains(document.activeElement)
      );

      if (e.code === 'Space') {
        if (e.repeat || e.ctrlKey || e.metaKey) return;
        const altSpaceModifierBound =
          useUiStore.getState().appSettings.modifierKeys.altSpace !== 'none';
        if ((e.altKey && !altSpaceModifierBound) || isTimelineFocused) {
          e.preventDefault();
          setIsPlaying((p) => !p);
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Shift + Left/Right: Rearrange active drawing earlier/later on the timeline
      if (e.shiftKey) {
        if (e.code === 'ArrowLeft') {
          e.preventDefault();
          handleNudgeActiveCel(-1);
        } else if (e.code === 'ArrowRight') {
          e.preventDefault();
          handleNudgeActiveCel(1);
        }
        return;
      }

      if (e.key === 'Escape' && selectedCelStartsRef.current.length > 0 && !celActionsMenu) {
        e.preventDefault();
        setSelectedCelStarts([]);
        return;
      }

      if (e.code === 'Home' || e.code === 'End') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: e.code === 'Home' ? 0 : timeline.totalFrames - 1,
        });
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: Math.max(0, timeline.currentFrame - 1),
        });
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        onChangeTimeline({
          ...timeline,
          currentFrame: Math.min(timeline.totalFrames - 1, timeline.currentFrame + 1),
        });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    timeline,
    onChangeTimeline,
    handleNudgeActiveCel,
    celActionsMenu,
    showOnionSettings,
    showUnassignedList,
  ]);

  const output = planExport(fullTimeline, dimensions, exportFormat, exportEdge, exportFps);
  const needsEncoder = hasFfmpeg === false && (exportFormat === 'mp4' || exportFormat === 'webm')
    && !recordingType(exportFormat);
  const oversizedGif = exportFormat === 'gif' && gifTooLarge(output);

  const handleExport = async () => {
    setExportError('');
    setIsExporting(true);
    setExportProgress(t('Encoding frames...'));

    try {
      const onProgress = (current: number, total: number) => {
        setExportProgress(t('Rendering {current}/{total}...', { current, total }));
      };

      const { size, fps } = output;
      if ((exportFormat === 'mp4' || exportFormat === 'webm') && hasFfmpeg) {
        if (!activeDocumentId) throw new Error('Missing document');
        const saved = await saveNativeMovie(
          activeDocumentId, fullTimeline, exportFormat, size, fps, t('Save Animation As'), onProgress
        );
        if (saved) setShowExportModal(false);
        return;
      }

      const resize = exportEdge ? size : undefined;
      let blob: Blob;
      let filename = `animation_${Date.now()}_${fps}fps`;

      if (exportFormat === 'gif') {
        blob = await exportAnimationToGif(fullTimeline, layers, size, onProgress, activeDocumentId, fps);
        filename += '.gif';
      } else if (exportFormat === 'apng') {
        blob = await exportAnimationToApng(fullTimeline, layers, size, onProgress, activeDocumentId, fps, resize);
        filename += '.png';
      } else if (exportFormat === 'webm' || exportFormat === 'mp4') {
        blob = await exportAnimationToVideo(fullTimeline, layers, size, onProgress, activeDocumentId, exportFormat, fps);
        filename += exportFormat === 'mp4' ? '.mp4' : '.webm';
      } else {
        blob = await exportAnimationToPngZip(fullTimeline, layers, size, onProgress, activeDocumentId, fps, resize);
        filename += '.zip';
      }

      const saveRes = await saveAnimationBlob(blob, filename);
      if (saveRes.canceled) {
        return;
      }
      setShowExportModal(false);
    } catch (err) {
      setExportError(output.video
        ? t('Video export failed. Check the destination and FFmpeg codecs, or try another format.')
        : t('Export failed. Check the destination or try a smaller output size.'));
      console.error('[Animation Export Failed]:', err);
    } finally {
      setIsExporting(false);
      setExportProgress('');
    }
  };

  const tracks = listAnimationTracks(displayTimeline === timeline ? fullTimeline : putTrackView(fullTimeline, activeTrackId, displayTimeline));
  const hasTracks = tracks.length > 1;
  const rows = [...tracks].reverse();
  const trackLabel = (name: string | undefined) => name || t('Track {n}', { n: 1 });

  const activateTrack = (trackId: string, frame?: number) => {
    const full = fullTimelineRef.current;
    const at = frame ?? full.currentFrame;
    setSelectedCelStarts([]);
    setCelActionsMenu(null);
    commitTimelineRef.current({ ...setActiveTrack(full, trackId), currentFrame: at });
    const celId = trackView(full, trackId).cels[at];
    if (celId && validLayerIdsRef.current.has(celId)) onSelectCelLayer?.(celId);
  };

  const addTrack = () => {
    const full = fullTimelineRef.current;
    const added = addAnimationTrack(full, t('Track {n}', { n: listAnimationTracks(full).length + 1 }));
    if (!added) {
      uiStoreActions.showToast(t('A timeline holds up to {max} tracks', { max: MAX_ANIMATION_TRACKS }));
      return;
    }
    setIsPlaying(false);
    setSelectedCelStarts([]);
    commitTimelineRef.current(setActiveTrack(added.timeline, added.trackId), t('Add Track'));
  };

  const removeTrack = async (trackId: string) => {
    const track = listAnimationTracks(fullTimelineRef.current).find((item) => item.id === trackId);
    if (!track || trackId === MAIN_TRACK_ID) return;
    setIsPlaying(false);
    const askedIn = useDocumentStore.getState().activeDocumentId;
    const drawings = new Set(Object.values(track.cels).filter((id) => validLayerIdsRef.current.has(id))).size;
    if (drawings > 0 && !(await uiStoreActions.confirmDialog({
      variant: 'danger',
      title: t('Delete Track'),
      message: t('Delete "{name}" and its drawings ({count})?', { name: trackLabel(track.name), count: drawings }),
      confirmLabel: t('Delete'),
      cancelLabel: t('Cancel'),
    }))) return;
    // Track IDs repeat between documents, so an answer for one must not delete in another.
    if (useDocumentStore.getState().activeDocumentId !== askedIn) return;
    const removed = deleteAnimationTrack(fullTimelineRef.current, trackId);
    if (!removed) return;
    setSelectedCelStarts([]);
    commitTimelineRef.current(removed.timeline, t('Delete Track'));
  };

  const rowHandlersRef = useRef<CelBlockHandlers & TrackNameHandlers & {
    onRowPointerDown(event: React.PointerEvent<HTMLDivElement>, trackId: string): void;
    onChooseDrawing(frame: number): void;
    onAddDrawing(): void;
  }>(null!);
  rowHandlersRef.current = {
    onChooseDrawing: (frame) => {
      setIsPlaying(false);
      setSelectedCelStarts([]);
      onChangeTimeline({ ...timelineRef.current, currentFrame: frame, isPlaying: false });
    },
    onAddDrawing: () => onAddCel(timelineRef.current.currentFrame),
    onBodyPointerDown: handleCelBodyPointerDown,
    onContextMenu: handleCelContextMenu,
    onResizePointerDown: handleCelResizePointerDown,
    onRowPointerDown: (event, trackId) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      activateTrack(trackId, clientXToFrame(event.clientX));
    },
    onActivate: activateTrack,
    onStartRename: (trackId, name) => setRenaming({ trackId, draft: name }),
    onRenameDraft: (draft) => setRenaming((current) => current && { ...current, draft }),
    onFinishRename: (commit) => {
      setRenaming(null);
      const name = renaming?.draft.trim();
      if (!commit || !renaming || !name) return;
      const full = fullTimelineRef.current;
      const track = listAnimationTracks(full).find((item) => item.id === renaming.trackId);
      if (track && name !== trackLabel(track.name)) {
        commitTimelineRef.current(updateAnimationTrack(full, track.id, { name }), t('Rename Track'));
      }
    },
    onToggleHidden: (trackId) => {
      const full = fullTimelineRef.current;
      const track = listAnimationTracks(full).find((item) => item.id === trackId);
      if (!track) return;
      commitTimelineRef.current(
        updateAnimationTrack(full, trackId, { hidden: !track.hidden }),
        track.hidden ? t('Show Track') : t('Hide Track')
      );
    },
    onDelete: (trackId) => void removeTrack(trackId),
  };
  const [rowHandlers] = useState(() => {
    const call = <K extends keyof typeof rowHandlersRef.current>(key: K) =>
      ((...args: unknown[]) => (rowHandlersRef.current[key] as (...a: unknown[]) => void)(...args)) as
        (typeof rowHandlersRef.current)[K];
    return {
      onChooseDrawing: call('onChooseDrawing'),
      onAddDrawing: call('onAddDrawing'),
      onBodyPointerDown: call('onBodyPointerDown'),
      onContextMenu: call('onContextMenu'),
      onResizePointerDown: call('onResizePointerDown'),
      onRowPointerDown: call('onRowPointerDown'),
      onActivate: call('onActivate'),
      onStartRename: call('onStartRename'),
      onRenameDraft: call('onRenameDraft'),
      onFinishRename: call('onFinishRename'),
      onToggleHidden: call('onToggleHidden'),
      onDelete: call('onDelete'),
    };
  });
  const celHandlers: CelBlockHandlers = rowHandlers;

  const addTrackButton = (
    <button
      type="button"
      data-testid="animation-add-track"
      onClick={addTrack}
      aria-label={t('Add Track')}
      title={t('Add Track')}
      className="p-1 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
    >
      <ListPlus className="w-3.5 h-3.5" />
    </button>
  );

  const currentCelId = displayTimeline.cels[displayTimeline.currentFrame];
  const currentCelLayer = currentCelId ? layersById.get(currentCelId) : null;
  const draggedSpan = dragPreview
    ? celSpans.find(
        (s) =>
          s.layerId === dragPreview.layerId && s.startFrame === dragPreview.activeStartFrame
      ) ?? null
    : null;

  const canDecreaseSelectedCels = selectedSpans.some((s) => s.duration > 1);

  const renderCelActionsMenuItems = () => {
    if (!celActionsMenu) return null;
    const targetFrame = celActionsMenu.targetFrame;
    const targetSpan = getCelSpanAtFrame(timeline, targetFrame, validLayerIds);
    const frameOccupied = Boolean(targetSpan);
    const menuRowCls =
      'w-full px-3 py-1.5 text-left text-[11px] font-medium transition-colors text-ui-primary hover:bg-ui-control-hover disabled:text-ui-muted disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer';
    return (
      <>
        {menuAvailability?.hasTargetSpan && (
          <>
            <button
              type="button"
              data-testid="animation-cel-action-add-after"
              disabled={!onCelAction || !menuAvailability.canAddAfter}
              onClick={() => handleTriggerCelAction('add-after')}
              className={menuRowCls}
            >
              {t('Add after')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-action-add-split-halfway"
              disabled={!onCelAction || !menuAvailability.canSplitHalfway}
              onClick={() => handleTriggerCelAction('add-split-halfway')}
              className={menuRowCls}
            >
              {t('Add split halfway')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-action-add-split-current"
              disabled={!onCelAction || !menuAvailability.canSplitAtCurrentFrame}
              onClick={() => handleTriggerCelAction('add-split-current')}
              className={menuRowCls}
            >
              {t('Add split at current frame')}
            </button>
            <div className="my-0.5 border-t border-ui-subtle" />
            <button
              type="button"
              data-testid="animation-cel-action-duplicate-after"
              disabled={!onCelAction || !menuAvailability.canDuplicateAfter}
              onClick={() => handleTriggerCelAction('duplicate-after')}
              className={menuRowCls}
            >
              {t('Duplicate after')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-action-duplicate-split-halfway"
              disabled={!onCelAction || !menuAvailability.canDuplicateSplitHalfway}
              onClick={() => handleTriggerCelAction('duplicate-split-halfway')}
              className={menuRowCls}
            >
              {t('Duplicate split halfway')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-action-duplicate-split-current"
              disabled={!onCelAction || !menuAvailability.canDuplicateSplitAtCurrentFrame}
              onClick={() => handleTriggerCelAction('duplicate-split-current')}
              className={menuRowCls}
            >
              {t('Duplicate split at current frame')}
            </button>
            <button
              type="button"
              data-testid="animation-cel-action-make-independent"
              disabled={!onCelAction || !menuAvailability.canMakeIndependent}
              onClick={() => handleTriggerCelAction('make-independent')}
              className={menuRowCls}
            >
              {t('Make Independent')}
            </button>
            <div className="my-0.5 border-t border-ui-subtle" />
            {targetSpan && (
              <button
                type="button"
                data-testid="animation-cel-action-light-table"
                onClick={() => handlePinToLightTable(targetSpan.layerId)}
                className={menuRowCls}
              >
                {t('Pin to Light Table')}
              </button>
            )}
            <button
              type="button"
              data-testid="animation-cel-action-unassign"
              onClick={() => handleUnassignAtFrame(targetFrame)}
              className={menuRowCls}
            >
              {t('Unassign Cel')}
            </button>
            {targetSpan && (
              <button
                type="button"
                data-testid="animation-cel-action-delete-drawing"
                onClick={() => handleDeleteDrawing(targetSpan.layerId, targetFrame)}
                className="w-full px-3 py-1.5 text-left text-[11px] font-medium transition-colors text-ui-danger hover:bg-ui-danger/10 cursor-pointer"
              >
                {t('Delete Drawing')}
              </button>
            )}
          </>
        )}
        {reusableLayers.length > 0 && (
          <div data-testid="animation-reuse-drawing-section">
            {menuAvailability?.hasTargetSpan && <div className="my-1 border-t border-ui-subtle" />}
            <div className="px-3 pt-1 pb-0.5">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-ui-secondary">
                {t('Reuse Drawing Here')}
              </div>
              <div className="text-[10px] text-ui-muted leading-snug">
                {t('Editing a reused drawing changes every exposure.')}
              </div>
            </div>
            <div className="max-h-36 overflow-y-auto py-0.5">
              {reusableLayers.map((layer) => (
                <button
                  key={layer.id}
                  type="button"
                  data-testid={`animation-reuse-drawing-${layer.id}`}
                  disabled={frameOccupied}
                  title={
                    frameOccupied
                      ? t('Move to an empty frame to reuse this drawing')
                      : t('Reuse "{name}" at frame {n} (edits apply to every exposure)', {
                          name: layer.name,
                          n: targetFrame + 1,
                        })
                  }
                  onClick={() => handleReuseDrawingAtFrame(layer.id, targetFrame)}
                  className={`${menuRowCls} flex items-center gap-2`}
                >
                  {layer.thumbnailUrl && (
                    <img
                      src={layer.thumbnailUrl}
                      alt=""
                      draggable={false}
                      className="w-5 h-4 object-contain bg-white rounded-[1px] shrink-0"
                    />
                  )}
                  <span className="truncate flex-1">{layer.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </>
    );
  };

  return (
    <div
      ref={timelineRootRef}
      data-testid="animation-timeline"
      role="region"
      aria-label={t('Animation timeline')}
      tabIndex={-1}
      onKeyDown={(e) => {
        // A popover owns keyboard navigation, not the canvas Tab and Space shortcuts.
        if ((celActionsMenu || showOnionSettings) && (e.key === 'Tab' || e.code === 'Space')) {
          e.stopPropagation();
        }
        if (e.key !== 'Delete' && e.key !== 'Backspace') return;
        const { target } = e;
        if (e.ctrlKey || e.metaKey || e.altKey || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
        // Everywhere else this key clears the active layer. It must not reach that from here, or
        // taking a cel off the timeline would also erase its drawing.
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat || celActionsMenu || showOnionSettings || showUnassignedList) return;
        if (selectedCelStartsRef.current.length > 0) handleUnassignSelectedCels();
        else if (timeline.cels[timeline.currentFrame]) handleUnassignAtFrame(timeline.currentFrame);
      }}
      className="@container/timeline relative min-w-0 bg-ui-panel border-t border-ui-default flex flex-col select-none text-xs text-ui-primary"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-0.5 gap-y-1 px-1 py-1.5 @[600px]/timeline:gap-x-1 @[600px]/timeline:px-1.5 border-b border-ui-subtle bg-ui-header whitespace-nowrap">
        <SegmentedControl
          aria-label={t('Timeline view')}
          selectionRole="button"
          size="sm"
          accentActive
          value={view}
          onChange={(next) => {
            setView(next);
            setCompact(false);
            setIsDragSelectMode(false);
            setSelectedCelStarts([]);
          }}
          className="timeline-views shrink-0"
          options={[
            {
              value: 'timing', label: t('Timing'), title: t('Timing'),
              icon: <ChartNoAxesGantt className="w-3.5 h-3.5" />,
              'aria-label': t('Timing'), 'data-testid': 'animation-view-timing',
            },
            {
              value: 'drawings', label: t('Drawings'), title: t('Drawings'),
              icon: <GalleryHorizontal className="w-3.5 h-3.5" />,
              'aria-label': t('Drawings'), 'data-testid': 'animation-view-drawings',
            },
          ]}
        />

        {/* Playback Transport */}
        <div className="flex flex-wrap items-center @[600px]/timeline:gap-0.5">
          <button
            type="button"
            onClick={() => onChangeTimeline({ ...timeline, currentFrame: 0 })}
            aria-label={t('First Frame')}
            className="w-6 h-6 flex items-center justify-center hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('First Frame (Home)')}
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeTimeline({
                ...timeline,
                currentFrame: Math.max(0, timeline.currentFrame - 1),
              })
            }
            aria-label={t('Previous Frame')}
            className="w-6 h-6 flex items-center justify-center hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Previous Frame (Left Arrow)')}
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setIsPlaying(!isPlaying)}
            aria-label={isPlaying ? t('Pause') : t('Play')}
            className={`h-6 px-1.5 @[600px]/timeline:px-2 rounded-ui-sm font-medium flex items-center gap-1 transition-colors cursor-pointer ${
              isPlaying
                ? 'bg-ui-control-active text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-accent text-ui-accent-contrast hover:opacity-90'
            }`}
            title={t('Play / Pause (Alt+Space)')}
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span className="hidden @[880px]/timeline:inline text-[11px]">{isPlaying ? t('Pause') : t('Play')}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeTimeline({
                ...timeline,
                currentFrame: Math.min(timeline.totalFrames - 1, timeline.currentFrame + 1),
              })
            }
            aria-label={t('Next Frame')}
            className="w-6 h-6 flex items-center justify-center hover:bg-ui-control-hover rounded-ui-xs text-ui-icon-muted hover:text-ui-primary transition-colors cursor-pointer"
            title={t('Next Frame (Right Arrow)')}
          >
            <ChevronRight className="w-4 h-4" />
          </button>

          {/* Loop Toggle */}
          <button
            type="button"
            onClick={() => onChangeTimeline({ ...timeline, loop: !timeline.loop })}
            aria-label={t('Loop Playback')}
            aria-pressed={timeline.loop}
            className={`w-6 h-6 flex items-center justify-center mr-1 rounded-ui-sm transition-colors cursor-pointer ${
              timeline.loop
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Loop Playback')}
          >
            <Repeat2 className="w-4 h-4" />
          </button>

          <select
            aria-label={t('Playback speed')}
            title={t('Playback speed')}
            data-testid="animation-playback-speed"
            value={speed}
            onChange={(e) => setPlaybackSpeed(Number(e.target.value))}
            className="h-5 rounded-ui-sm bg-ui-input text-ui-primary text-[11px] cursor-pointer"
          >
            {PLAYBACK_SPEEDS.map((value) => (
              <option key={value} value={value} className="bg-ui-elevated text-ui-primary">
                {value * 100}%
              </option>
            ))}
          </select>
          {activeDocumentId && (
            <div className="flex items-center mr-1 text-[11px] tabular-nums text-ui-muted">
              <button
                type="button"
                data-testid="animation-loop-in"
                aria-label={t('Loop start at this frame')}
                title={t('Loop start at this frame')}
                onClick={() => setLoopRange(activeDocumentId, {
                  in: timeline.currentFrame,
                  out: (loopRange?.out ?? timeline.totalFrames) >= timeline.currentFrame ? loopRange?.out : undefined,
                })}
                className="w-5 h-6 rounded-ui-xs hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
              >
                [
              </button>
              <button
                type="button"
                data-testid="animation-loop-out"
                aria-label={t('Loop end at this frame')}
                title={t('Loop end at this frame')}
                onClick={() => setLoopRange(activeDocumentId, {
                  in: (loopRange?.in ?? 0) <= timeline.currentFrame ? loopRange?.in : undefined,
                  out: timeline.currentFrame,
                })}
                className="w-5 h-6 rounded-ui-xs hover:bg-ui-control-hover hover:text-ui-primary cursor-pointer"
              >
                ]
              </button>
              {(loopRange?.in !== undefined || loopRange?.out !== undefined) && (
                <button
                  type="button"
                  data-testid="animation-loop-clear"
                  aria-label={t('Clear loop range')}
                  title={t('Clear loop range')}
                  onClick={() => setLoopRange(activeDocumentId, {})}
                  className="h-5 px-1 flex items-center gap-0.5 rounded-ui-sm bg-ui-accent-subtle text-ui-accent cursor-pointer"
                >
                  {playRange(loopRange, timeline.totalFrames).from + 1}–{playRange(loopRange, timeline.totalFrames).to + 1}
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )}

          <div className="flex items-center gap-1 text-[11px] tabular-nums font-ui-mono">
            <output aria-label={t('Current frame')} aria-live="off" className="text-ui-accent">
              {String(displayTimeline.currentFrame + 1).padStart(3, '0')}
            </output>
            <span aria-hidden="true" className="text-ui-muted">/</span>
            <PrecisionNumberInput
              aria-label={t('Total frames')}
              title={t('Total frames')}
              value={timeline.totalFrames}
              min={2}
              max={MAX_ANIMATION_FRAMES}
              size="xs"
              className="w-12"
              onChange={(totalFrames) => onChangeTimeline({
                ...timeline,
                totalFrames,
                currentFrame: Math.min(timeline.currentFrame, totalFrames - 1),
              })}
            />
            <select
              aria-label={t('Frame rate')}
              value={timeline.fps}
              onChange={(e) =>
                onChangeTimeline({
                  ...timeline,
                  fps: parseInt(e.target.value, 10),
                })
              }
              className="h-5 rounded-ui-sm bg-ui-input text-ui-primary text-[11px] cursor-pointer"
            >
              {[6, 8, 12, 16, 24, 30, 60].map((rate) => (
                <option key={rate} value={rate} className="bg-ui-elevated text-ui-primary">
                  {rate} fps
                </option>
              ))}
            </select>
          </div>

        </div>

        {/* Cel & Onion Skin Tools */}
        <div className="flex flex-wrap items-center @[600px]/timeline:gap-1 ml-auto">
          {/* Add Cel at Playhead + Split/Duplicate Cel Actions Split Button */}
          <div ref={celActionsWrapRef} className="@[660px]/timeline:relative flex items-center">
            <button
              type="button"
              data-testid="animation-add-cel-btn"
              aria-label={t('Add Cel at Playhead')}
              onClick={() => {
                setIsPlaying(false);
                setCelActionsMenu(null);
                setSelectedCelStarts([]);
                onAddCel(timeline.currentFrame);
              }}
              className="h-6 px-1.5 bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-primary rounded-l-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
              title={t('Add Cel at Playhead (Alt+C)')}
            >
              <Plus className="w-3.5 h-3.5 @[680px]/timeline:hidden" />
              <span className="hidden @[680px]/timeline:inline">{t('+ Add Cel')}</span>
            </button>
            <button
              type="button"
              data-testid="animation-cel-actions-btn"
              ref={celActionsTriggerRef}
              disabled={!activeSpan && reusableLayers.length === 0}
              onClick={() => {
                setIsPlaying(false);
                setShowOnionSettings(false);
                setShowUnassignedList(false);
                setCelActionsMenu((prev) =>
                  prev?.anchor === 'header'
                    ? null
                    : { targetFrame: timeline.currentFrame, anchor: 'header' }
                );
              }}
              aria-expanded={celActionsMenu?.anchor === 'header'}
              aria-label={t('Split / Duplicate Cel')}
              className={`h-6 px-1 rounded-r-ui-sm border border-l-0 border-ui-subtle transition-colors cursor-pointer disabled:cursor-default disabled:opacity-40 flex items-center justify-center ${
                celActionsMenu?.anchor === 'header'
                  ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
                  : 'bg-ui-control text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Split / Duplicate / Reuse Cel')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${
                  celActionsMenu?.anchor === 'header' ? 'rotate-180' : ''
                }`}
              />
            </button>

            {celActionsMenu?.anchor === 'header' && (
              <div
                ref={celActionsMenuRef}
                data-testid="animation-cel-actions-menu"
                data-native-occluder="true"
                role="group"
                aria-label={t('Split / Duplicate Cel')}
                className="absolute bottom-full mb-1 right-0 w-60 max-w-[98cqw] max-h-[40vh] overflow-auto whitespace-normal bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
              >
                {renderCelActionsMenuItems()}
              </div>
            )}
          </div>

          {!hasTracks && addTrackButton}

          {/* Unassigned Drawings Picker (visible when unassigned drawings exist) */}
          {unassignedLayers.length > 0 && (
            <div ref={unassignedListRef} className="@[580px]/timeline:relative flex items-center">
              <button
                type="button"
                data-testid="animation-unassigned-btn"
                aria-expanded={showUnassignedList}
                aria-label={t('Unassigned Drawings ({count})', { count: unassignedLayers.length })}
                onClick={() => {
                  setIsPlaying(false);
                  setCelActionsMenu(null);
                  setShowOnionSettings(false);
                  setShowUnassignedList((v) => !v);
                }}
                className={`h-6 px-1.5 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
                  showUnassignedList
                    ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                    : 'bg-ui-input border border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                }`}
                title={t('Unassigned animation drawings — assign to a frame or delete')}
              >
                <span className="tabular-nums">{t('Unassigned ({count})', { count: unassignedLayers.length })}</span>
              </button>
              {showUnassignedList && (
                <div
                  data-testid="animation-unassigned-popover"
                  data-native-occluder="true"
                  className="absolute bottom-full mb-1 right-0 w-64 max-w-[98cqw] max-h-[40vh] overflow-auto whitespace-normal bg-ui-elevated border border-ui-default rounded-ui-md py-1.5 shadow-ui-popover z-50 flex flex-col"
                >
                  <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-ui-secondary">
                    {t('Unassigned Drawings')}
                  </div>
                  {unassignedLayers.map((layer) => (
                    <div
                      key={layer.id}
                      className="flex items-center gap-1.5 px-2.5 py-1 hover:bg-ui-control-hover text-[11px]"
                    >
                      {layer.thumbnailUrl && (
                        <img
                          src={layer.thumbnailUrl}
                          alt=""
                          draggable={false}
                          className="w-6 h-4 object-contain bg-white rounded-[1px] shrink-0"
                        />
                      )}
                      <span className="truncate flex-1 text-ui-primary">{layer.name}</span>
                      <button
                        type="button"
                        data-testid={`animation-unassigned-assign-${layer.id}`}
                        disabled={Boolean(currentCelId)}
                        onClick={() => handleReuseDrawingAtFrame(layer.id, timeline.currentFrame)}
                        title={
                          currentCelId
                            ? t('Move playhead to an empty frame to assign')
                            : t('Assign at frame {n}', { n: timeline.currentFrame + 1 })
                        }
                        className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-accent-subtle text-ui-primary disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer text-[10px]"
                      >
                        {t('Assign')}
                      </button>
                      <button
                        type="button"
                        data-testid={`animation-unassigned-delete-${layer.id}`}
                        onClick={() => handleDeleteDrawing(layer.id)}
                        aria-label={t('Delete drawing "{name}"', { name: layer.name })}
                        title={t('Delete Drawing')}
                        className="p-1 rounded-ui-xs text-ui-icon-muted hover:text-ui-danger hover:bg-ui-danger/15 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Move Gap Mode Toggle (Hold before vs Leave gap; Alt flips while dragging) */}
          <button
            type="button"
            data-testid="animation-move-gap-toggle"
            hidden={view === 'drawings' || compact}
            aria-pressed={moveGapMode === 'hold'}
            aria-label={moveGapMode === 'hold' ? t('Hold before on move') : t('Leave gap on move')}
            onClick={handleToggleMoveGapMode}
            className={`h-6 px-1.5 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
              moveGapMode === 'hold'
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={
              moveGapMode === 'hold'
                ? t('Moving a cel holds the drawing before (hold Alt while dragging to leave a gap)')
                : t('Moving a cel leaves a gap (hold Alt while dragging to hold the drawing before)')
            }
          >
            <span className="text-[10px] font-medium">
              {moveGapMode === 'hold' ? t('Hold before') : t('Leave gap')}
            </span>
          </button>

          {/* Drag-Select Cels Mode Toggle */}
          <button
            type="button"
            data-testid="animation-drag-select-toggle"
            hidden={view === 'drawings' || compact}
            aria-label={t('Select')}
            aria-pressed={isDragSelectMode}
            onClick={() => setIsDragSelectMode((v) => !v)}
            className={`p-1 rounded-ui-sm text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
              isDragSelectMode
                ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
            }`}
            title={t('Drag-Select Cels (or Shift+Drag across cels to batch-adjust frames)')}
          >
            <BoxSelect className="w-3.5 h-3.5" />
            <span className="hidden @[1040px]/timeline:inline">{t('Select')}</span>
          </button>

          {/* Unassign Cel Button (keeps drawing layer; offers Delete drawing when last exposure) */}
          {currentCelId && (
            <button
              type="button"
              data-testid="animation-delete-cel-btn"
              onClick={() => handleUnassignAtFrame(timeline.currentFrame)}
              aria-label={t('Unassign Cel from Current Frame')}
              className="w-6 h-6 flex items-center justify-center hover:bg-ui-danger/15 text-ui-icon-muted hover:text-ui-danger rounded-ui-xs transition-colors cursor-pointer"
              title={t('Unassign Cel from Current Frame (Delete)')}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Onion Skin Direct Toggle + Quick Settings Popover */}
          <div ref={onionSettingsRef} className="@[580px]/timeline:relative flex items-center">
            <button
              type="button"
              data-testid="animation-onion-skin-toggle"
              aria-label={t('Onion Skin')}
              onClick={() =>
                onChangeTimeline({
                  ...timeline,
                  onionSkin: {
                    ...timeline.onionSkin,
                    enabled: !timeline.onionSkin.enabled,
                  },
                })
              }
              aria-pressed={timeline.onionSkin.enabled}
              className={`flex items-center gap-1 px-1.5 h-6 rounded-l-ui-sm text-[11px] transition-colors cursor-pointer ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={
                timeline.onionSkin.enabled
                  ? t('Disable Onion Skinning')
                  : t('Enable Onion Skinning')
              }
            >
              <Layers className="w-3.5 h-3.5" />
              <span className="hidden @[800px]/timeline:inline">{t('Onion Skin')}</span>
            </button>
            <button
              type="button"
              data-testid="animation-onion-skin-settings-btn"
              ref={onionTriggerRef}
              onClick={() => setShowOnionSettings((v) => !v)}
              aria-expanded={showOnionSettings}
              aria-label={t('Configure Colored Onion Skinning')}
              className={`px-1 h-6 rounded-r-ui-sm border-l-0 text-[11px] transition-colors cursor-pointer flex items-center justify-center ${
                timeline.onionSkin.enabled
                  ? 'bg-ui-accent-subtle text-ui-accent ring-1 ring-ui-accent-border hover:bg-ui-accent/20'
                  : 'bg-ui-input border border-ui-subtle text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
              }`}
              title={t('Configure Colored Onion Skinning')}
            >
              <ChevronDown
                className={`w-3 h-3 transition-transform ${showOnionSettings ? 'rotate-180' : ''}`}
              />
            </button>

            {showOnionSettings && (
              <div
                data-testid="animation-onion-skin-popover"
                data-native-occluder="true"
                className="absolute bottom-full mb-1 right-0 bg-ui-elevated border border-ui-default rounded-ui-md p-3 shadow-ui-popover z-50 flex flex-col space-y-2.5 w-64 max-w-[98cqw] max-h-[44vh] overflow-auto whitespace-normal"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ui-primary text-xs">{t('Onion Skin')}</span>
                  <label className="flex items-center space-x-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={timeline.onionSkin.enabled}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            enabled: e.target.checked,
                          },
                        })
                      }
                    />
                    <span className="text-[10px] text-ui-muted">{t('Enabled')}</span>
                  </label>
                </div>

                {/* Prior Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Prior Frames ({count})', { count: timeline.onionSkin.prevFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      aria-label={t('Previous frame tint')}
                      value={timeline.onionSkin.prevTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      aria-label={t('Prior Frames ({count})', { count: timeline.onionSkin.prevFrames })}
                      min="0"
                      max="5"
                      value={timeline.onionSkin.prevFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            prevFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Next Frames Settings */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span className="tabular-nums">
                    {t('Next Frames ({count})', { count: timeline.onionSkin.nextFrames })}
                  </span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="color"
                      aria-label={t('Next frame tint')}
                      value={timeline.onionSkin.nextTint}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextTint: e.target.value,
                          },
                        })
                      }
                      className="w-5 h-5 rounded-ui-xs cursor-pointer border-0 bg-transparent"
                    />
                    <input
                      type="range"
                      aria-label={t('Next Frames ({count})', { count: timeline.onionSkin.nextFrames })}
                      min="0"
                      max="5"
                      value={timeline.onionSkin.nextFrames}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            nextFrames: parseInt(e.target.value, 10),
                          },
                        })
                      }
                      className="w-16"
                    />
                  </div>
                </div>

                {/* Base Opacity */}
                <div className="flex items-center justify-between text-[11px] text-ui-secondary">
                  <span>{t('Opacity')}</span>
                  <div className="flex items-center space-x-2">
                    <input
                      type="range"
                      aria-label={t('Opacity')}
                      min="0.1"
                      max="0.8"
                      step="0.05"
                      value={timeline.onionSkin.opacity}
                      onChange={(e) =>
                        onChangeTimeline({
                          ...timeline,
                          onionSkin: {
                            ...timeline.onionSkin,
                            opacity: parseFloat(e.target.value),
                          },
                        })
                      }
                      className="w-24"
                    />
                    <span className="font-ui-mono tabular-nums text-[10px] w-7 text-right text-ui-muted">
                      {Math.round(timeline.onionSkin.opacity * 100)}%
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setIsPlaying(false);
              setHasFfmpeg(null);
              setExportError('');
              setShowExportModal(true);
            }}
            data-testid="animation-export-open"
            aria-label={t('Export Animation')}
            className="flex h-6 items-center gap-1 px-1.5 hover:bg-ui-control-hover text-ui-primary rounded-ui-sm text-[11px] font-medium transition-colors cursor-pointer"
            title={t('Export Animation')}
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden @[880px]/timeline:inline">{t('Export')}</span>
          </button>

          <button
            type="button"
            data-testid="animation-toggle-compact"
            title={compact ? t('Expand timeline') : t('Collapse timeline')}
            aria-label={compact ? t('Expand timeline') : t('Collapse timeline')}
            aria-expanded={!compact}
            onClick={() => {
              setCelActionsMenu(null);
              setShowOnionSettings(false);
              setCompact(!compact);
            }}
            className="w-6 h-6 flex items-center justify-center rounded-ui-xs text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover cursor-pointer"
          >
            {compact ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {/* Close Timeline */}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('Close Timeline Dock')}
              className="w-6 h-6 flex items-center justify-center text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              title={t('Close Timeline Dock')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Short non-destructive notice when a drawing's last exposure was unassigned */}
      {unassignedNotice && (
        <div
          data-testid="animation-unassigned-notice"
          role="status"
          className="flex items-center justify-between gap-2 px-2.5 py-1 bg-ui-header border-b border-ui-subtle text-[11px]"
        >
          <span className="truncate text-ui-secondary">
            {t('"{name}" unassigned — drawing kept in Layers.', { name: unassignedNotice.name })}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="animation-unassigned-delete-drawing"
              onClick={() => handleDeleteDrawing(unassignedNotice.layerId)}
              className="px-2 py-0.5 rounded-ui-xs bg-ui-danger/15 text-ui-danger hover:bg-ui-danger/25 font-medium cursor-pointer"
            >
              {t('Delete drawing')}
            </button>
            <button
              type="button"
              onClick={() => setUnassignedNotice(null)}
              aria-label={t('Dismiss')}
              className="p-0.5 rounded-ui-xs text-ui-icon-muted hover:text-ui-primary cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {/* Both views keep a frame-accurate ruler and share the same exposure controls. */}
      {!compact && (
      <div className="px-2 py-1.5 flex flex-col gap-1 bg-ui-void">
        <div className={hasTracks ? 'flex min-w-0 max-h-[30vh] overflow-y-auto' : undefined}>
        {hasTracks && (
          <div data-testid="animation-track-list" className="shrink-0 h-max w-36 @[600px]/timeline:w-44 flex flex-col rounded-ui-xs border border-ui-subtle bg-ui-header">
            <div className="h-5 flex items-center justify-end px-1">{addTrackButton}</div>
            {rows.map((track) => (
              <TrackName
                key={track.id}
                trackId={track.id}
                name={trackLabel(track.name)}
                draft={renaming?.trackId === track.id ? renaming.draft : null}
                active={track.id === activeTrackId}
                tall={track.id === activeTrackId && view === 'timing'}
                thumbSize={thumbSize}
                hidden={track.hidden}
                canDelete={track.id !== MAIN_TRACK_ID}
                handlers={rowHandlers}
              />
            ))}
          </div>
        )}
        <div
          ref={timelineScrollRef}
          data-testid="animation-timeline-scroll"
          className="flex-1 min-w-0 h-max overflow-x-auto overscroll-contain rounded-ui-xs border border-ui-subtle bg-ui-input"
        >
          <div
            ref={scrubberRef}
            data-testid="animation-scrubber"
            style={{
              minWidth: `${displayTimeline.totalFrames * zoomPx}px`,
              width: '100%',
            }}
            className="relative overflow-hidden flex flex-col"
          >
            {/* Top Frame Tick Ruler (always scrubs playhead) */}
            <div
              data-testid="animation-frame-ruler"
              role="slider"
              aria-label={t('Current frame')}
              tabIndex={0}
              aria-valuemin={1}
              aria-valuemax={displayTimeline.totalFrames}
              aria-valuenow={displayTimeline.currentFrame + 1}
              onPointerDown={handleRulerPointerDown}
              className="relative h-5 touch-none border-b border-ui-subtle bg-ui-header flex items-center shrink-0 cursor-pointer"
            >
              <RulerCells totalFrames={displayTimeline.totalFrames} fps={displayTimeline.fps} />
            </div>

            {/* One row per track, the top one first. The active one is the full editor. */}
            {rows.map((track) => (track.id === activeTrackId && view === 'timing') || (!hasTracks) ? (
            <div
              key={track.id}
              data-testid="animation-cel-track"
              data-thumb-size={thumbSize}
              hidden={view !== 'timing'}
              onPointerDown={handleTrackPointerDown}
              onContextMenu={(e) => {
                if (reusableLayers.length === 0) return;
                e.preventDefault();
                e.stopPropagation();
                setIsPlaying(false);
                setShowOnionSettings(false);
                setShowUnassignedList(false);
                const clickedFrame = clientXToFrame(e.clientX, timelineRef.current.totalFrames);
                const rootRect = timelineRootRef.current?.getBoundingClientRect();
                const menuWidth = 224;
                const left = rootRect
                  ? Math.max(8, Math.min(Math.max(8, rootRect.width - menuWidth - 8), Math.round(e.clientX - rootRect.left)))
                  : 12;
                setCelActionsMenu({ targetFrame: clickedFrame, anchor: 'context', left });
              }}
              className={`relative ${CEL_THUMB_ROW_HEIGHT[thumbSize]} flex items-center shrink-0 touch-none ${
                isDragSelectMode ? 'cursor-crosshair' : 'cursor-pointer'
              }`}
            >
              <FrameGrid totalFrames={displayTimeline.totalFrames} />
              <CurrentFrameCell playhead={playhead} totalFrames={displayTimeline.totalFrames} />

              {/* Contiguous Cel Span Blocks (draggable to rearrange, right-edge resizable, Shift/Select-mode drag-selectable, right-click to split/duplicate) */}
              {celSpans.map((span) => {
                const isSelectedSpan = selectedStartSet.has(span.startFrame);
                return (
                  <CelBlock
                    key={`${span.layerId}-${span.startFrame}`}
                    span={span}
                    layer={layersById.get(span.layerId)}
                    totalFrames={displayTimeline.totalFrames}
                    playhead={playhead}
                    isSelected={isSelectedSpan}
                    isBeingDragged={
                      dragPreview !== null &&
                      ((dragPreview.mode === 'batch-resize' && isSelectedSpan) ||
                        (dragPreview.layerId === span.layerId && span.startFrame === dragPreview.activeStartFrame))
                    }
                    isDragSelectMode={isDragSelectMode}
                    batchSize={isMultiSelected && isSelectedSpan ? selectedSpans.length : 0}
                    exposureCount={exposureCounts.get(span.layerId) ?? 1}
                    thumbSize={thumbSize}
                    handlers={celHandlers}
                  />
                );
              })}

              {/* Live Marquee Drag-Selection Band */}
              {selectionMarquee && (() => {
                const lo = Math.min(selectionMarquee.startFrame, selectionMarquee.endFrame);
                const hi = Math.max(selectionMarquee.startFrame, selectionMarquee.endFrame);
                return (
                  <div
                    data-testid="animation-cel-marquee"
                    className="absolute top-0.5 bottom-0.5 z-20 pointer-events-none rounded-ui-xs border border-ui-accent bg-ui-accent/20"
                    style={{
                      left: `${(lo / displayTimeline.totalFrames) * 100}%`,
                      width: `${((hi - lo + 1) / displayTimeline.totalFrames) * 100}%`,
                    }}
                  />
                );
              })()}
            </div>
            ) : (
              <CompactTrackRow
                key={track.id}
                trackId={track.id}
                cels={track.cels}
                totalFrames={displayTimeline.totalFrames}
                validLayerIds={validLayerIds}
                layersById={layersById}
                playhead={playhead}
                hidden={track.hidden}
                onPointerDown={rowHandlers.onRowPointerDown}
              />
            ))}

            {/* Scrub Playhead Line */}
            <div
              ref={playheadRef}
              className="absolute top-0 bottom-0 pointer-events-none z-30 flex flex-col items-center"
              style={{
                left: `${((displayTimeline.currentFrame + 0.5) / displayTimeline.totalFrames) * 100}%`,
                transform: 'translateX(-50%)',
              }}
            >
              <div className="h-5 min-w-[26px] px-1 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[11px] font-bold leading-5 text-center tabular-nums">
                {displayTimeline.currentFrame + 1}
              </div>
              <div className="w-px flex-1 bg-ui-accent" />
            </div>
          </div>
        </div>
        </div>

        {view === 'drawings' && (
          <AnimationDrawingStrip
            spans={celSpans}
            layersById={layersById}
            activeStart={activeSpan?.startFrame}
            thumbSize={thumbSize}
            onChoose={rowHandlers.onChooseDrawing}
            onContextMenu={rowHandlers.onContextMenu}
            onAdd={rowHandlers.onAddDrawing}
          />
        )}

        {/* Right-click Cel Context Menu (Split / Duplicate) */}
        {celActionsMenu?.anchor === 'context' && (
          <div
            ref={celActionsMenuRef}
            data-testid="animation-cel-actions-menu"
            data-native-occluder="true"
            role="group"
            aria-label={t('Split / Duplicate Cel')}
            style={{ left: `${celActionsMenu.left ?? 12}px` }}
            className="absolute bottom-[94px] w-56 max-w-[96cqw] max-h-[45vh] overflow-auto bg-ui-elevated border border-ui-default rounded-ui-md py-1 shadow-ui-popover z-50 flex flex-col"
          >
            {renderCelActionsMenuItems()}
          </div>
        )}

        {/* Cel Info, Frame Count & Rearrangement Bar (switches to Batch Frame Control when multiple cels are selected) */}
        <div className="flex items-center justify-between gap-2 text-[11px] text-ui-secondary px-1 min-h-7 py-0.5">
          <div className="flex items-center gap-2 min-w-0 overflow-x-auto whitespace-nowrap">
            {isMultiSelected ? (
              <>
                <span
                  data-testid="animation-multi-cel-badge"
                  className="px-1.5 py-0.5 rounded-ui-xs bg-ui-accent-subtle text-ui-accent border border-ui-accent-border font-medium font-ui-mono tabular-nums"
                >
                  {t('{count} cels selected', { count: selectedSpans.length })}
                </span>

                {/* Batch Simultaneous Frame Count Control */}
                <div
                  data-testid="animation-batch-duration-control"
                  className="flex items-center gap-0.5 bg-ui-input border border-ui-accent-border rounded-ui-sm px-1"
                >
                  <span className="text-[11px] text-ui-muted px-1">{t('Frames')}</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-dec"
                    disabled={!canDecreaseSelectedCels}
                    onClick={() => handleAdjustSelectedCelsDuration(-1)}
                    aria-label={t('Remove 1 frame from all selected cels')}
                    className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={
                      !canDecreaseSelectedCels
                        ? t('Cel is already 1 frame')
                        : t('Remove 1 frame from all selected cels')
                    }
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <input
                    type="number"
                    data-testid="animation-batch-duration-input"
                    aria-label={t('Selected Cels Frame Count')}
                    placeholder="—"
                    min={1}
                    max={MAX_ANIMATION_FRAMES}
                    value={batchDurationDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setBatchDurationDraft(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(batchDurationDraft, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        handleSetSelectedCelsDuration(parsed);
                      }
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        const parsed = parseInt(batchDurationDraft, 10);
                        if (Number.isFinite(parsed) && parsed >= 1) {
                          handleSetSelectedCelsDuration(parsed);
                        }
                        (e.currentTarget as HTMLInputElement).blur();
                      }
                    }}
                    className="w-8 bg-transparent font-ui-mono tabular-nums text-[11px] text-ui-primary text-center outline-none"
                  />
                  <span className="text-[10px] font-ui-mono text-ui-muted pr-0.5">f</span>
                  <button
                    type="button"
                    data-testid="animation-batch-duration-inc"
                    onClick={() => handleAdjustSelectedCelsDuration(1)}
                    aria-label={t('Add 1 frame to all selected cels')}
                    className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    title={t('Add 1 frame to all selected cels')}
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="animation-clear-selection-btn"
                  onClick={() => setSelectedCelStarts([])}
                  className="h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                  title={t('Clear Cel Selection (Esc)')}
                >
                  {t('Clear')}
                </button>
              </>
            ) : (
              <>
                <span className="min-w-0 truncate" title={currentCelLayer?.name}>
                  <span className="hidden @[700px]/timeline:inline">{t('Active Cel:')}{' '}</span>
                  {currentCelLayer ? (
                    <span className="text-ui-accent font-medium">
                      {currentCelLayer.name}
                    </span>
                  ) : (
                    <span className="text-ui-muted italic">
                      {t('None (Drawing creates new frame cel)')}
                    </span>
                  )}
                </span>

                {activeSpan && (
                  <>
                    <span className="text-[11px] font-ui-mono tabular-nums text-ui-secondary">
                      {activeSpan.duration > 1
                        ? `F${activeSpan.startFrame + 1}–F${activeSpan.startFrame + activeSpan.duration}`
                        : `F${activeSpan.startFrame + 1}`}
                    </span>

                    {/* Per-Cel Frame Count Control */}
                    <div
                      data-testid="animation-cel-duration-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1"
                    >
                      <span className="text-[11px] text-ui-muted px-1">{t('Frames')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-dec"
                        disabled={activeSpan.duration <= 1}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration - 1)}
                        aria-label={t('Decrease cel frame count (-1 frame)')}
                        className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={
                          activeSpan.duration <= 1
                            ? t('Cel is already 1 frame')
                            : t('Decrease cel frame count (-1 frame)')
                        }
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                      <input
                        type="number"
                        data-testid="animation-cel-duration-input"
                        aria-label={t('Cel Frame Count')}
                        min={1}
                        max={MAX_ANIMATION_FRAMES}
                        value={durationDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDurationDraft(raw);
                          const parsed = parseInt(raw, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          }
                        }}
                        onBlur={() => {
                          const parsed = parseInt(durationDraft, 10);
                          if (Number.isFinite(parsed) && parsed >= 1) {
                            handleChangeActiveCelDuration(parsed);
                          } else {
                            setDurationDraft(String(activeSpan.duration));
                          }
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (isImeComposing(e)) return;
                          if (e.key === 'Enter') {
                            const parsed = parseInt(durationDraft, 10);
                            if (Number.isFinite(parsed) && parsed >= 1) {
                              handleChangeActiveCelDuration(parsed);
                            } else {
                              setDurationDraft(String(activeSpan.duration));
                            }
                            (e.currentTarget as HTMLInputElement).blur();
                          }
                        }}
                        className="w-8 bg-transparent font-ui-mono tabular-nums text-[11px] text-ui-primary text-center outline-none"
                      />
                      <span className="text-[10px] font-ui-mono text-ui-muted pr-0.5">f</span>
                      <button
                        type="button"
                        data-testid="animation-cel-duration-inc"
                        disabled={activeSpan.startFrame + activeSpan.duration >= MAX_ANIMATION_FRAMES}
                        onClick={() => handleChangeActiveCelDuration(activeSpan.duration + 1)}
                        aria-label={t('Increase cel frame count (+1 frame)')}
                        className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={
                          activeSpan.startFrame + activeSpan.duration >= MAX_ANIMATION_FRAMES
                            ? t('Maximum frame limit reached')
                            : t('Increase cel frame count (+1 frame)')
                        }
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>

                    {/* Rearrange Cel Earlier / Later Controls */}
                    <div
                      data-testid="animation-cel-move-control"
                      className="flex items-center gap-0.5 bg-ui-input border border-ui-subtle rounded-ui-sm px-1"
                    >
                      <span className="text-[11px] text-ui-muted px-1">{t('Reorder')}</span>
                      <button
                        type="button"
                        data-testid="animation-cel-move-left"
                        disabled={activeSpan.startFrame <= 0}
                        onClick={() => handleNudgeActiveCel(-1)}
                        aria-label={t('Move Drawing Earlier (Shift+←)')}
                        className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={
                          activeSpan.startFrame <= 0
                            ? t('Cel is already at the first frame')
                            : t('Move Drawing Earlier (Shift+←)')
                        }
                      >
                        <ArrowLeft className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        data-testid="animation-cel-move-right"
                        disabled={
                          activeSpan.startFrame + activeSpan.duration >= displayTimeline.totalFrames
                        }
                        onClick={() => handleNudgeActiveCel(1)}
                        aria-label={t('Move Drawing Later (Shift+→)')}
                        className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        title={
                          activeSpan.startFrame + activeSpan.duration >= displayTimeline.totalFrames
                            ? t('Cel is already at the last frame')
                            : t('Move Drawing Later (Shift+→)')
                        }
                      >
                        <ArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>

          <div className="flex min-w-0 items-center gap-2 text-ui-muted shrink-0">
            {/* Timeline Zoom Slider & Cel Thumbnail Size */}
            <div className="flex items-center gap-1.5 shrink-0">
              <label className="flex items-center gap-1 text-[10px] text-ui-muted" title={t('Timeline Zoom (Ctrl+Wheel at pointer)')}>
                <span className="hidden @[800px]/timeline:inline">{t('Zoom')}</span>
                <input
                  type="range"
                  data-testid="animation-zoom-slider"
                  aria-label={t('Timeline Zoom')}
                  min={TIMELINE_ZOOM_MIN_PX}
                  max={TIMELINE_ZOOM_MAX_PX}
                  step={2}
                  value={zoomPx}
                  onChange={(e) => handleSetZoomPx(Number(e.target.value))}
                  className="w-16 cursor-pointer"
                />
              </label>
              <div
                role="group"
                aria-label={t('Cel Thumbnail Size')}
                className="flex items-center rounded-ui-xs border border-ui-subtle bg-ui-input p-0.5 text-[10px]"
              >
                {(['small', 'medium', 'large'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    data-testid={`animation-thumb-size-${sz}`}
                    aria-pressed={thumbSize === sz}
                    onClick={() => handleSetThumbSize(sz)}
                    title={
                      sz === 'small'
                        ? t('Small cel thumbnails')
                        : sz === 'medium'
                          ? t('Medium cel thumbnails')
                          : t('Large cel thumbnails')
                    }
                    className={`px-1 h-4 rounded-ui-xs cursor-pointer transition-colors ${
                      thumbSize === sz
                        ? 'bg-ui-accent-subtle text-ui-accent font-medium'
                        : 'text-ui-muted hover:text-ui-primary'
                    }`}
                  >
                    {sz === 'small' ? 'S' : sz === 'medium' ? 'M' : 'L'}
                  </button>
                ))}
              </div>
            </div>

            <div className="hidden @[650px]/timeline:flex min-w-0 items-center gap-2 text-ui-muted truncate">
            {dragPreview?.mode === 'batch-resize' ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {t('Adjusting {count} cels ({delta}f) · Esc to cancel', {
                  count: effectiveSelectedStarts.length,
                  delta:
                    (dragPreview.batchDelta ?? 0) >= 0
                      ? `+${dragPreview.batchDelta ?? 0}`
                      : String(dragPreview.batchDelta ?? 0),
                })}
              </span>
            ) : dragPreview && draggedSpan ? (
              <span className="text-ui-accent font-ui-mono tabular-nums font-medium">
                {dragPreview.mode === 'move'
                  ? t('Moving to {range} ({count}f) · Esc to cancel', {
                      range:
                        draggedSpan.duration > 1
                          ? `F${draggedSpan.startFrame + 1}–F${draggedSpan.startFrame + draggedSpan.duration}`
                          : `F${draggedSpan.startFrame + 1}`,
                      count: draggedSpan.duration,
                    })
                  : t('Duration: {count}f · Esc to cancel', { count: draggedSpan.duration })}
              </span>
            ) : isMultiSelected ? (
              <span>
                {t('Click +/- or drag any selected edge to adjust frames together · Esc to clear')}
              </span>
            ) : (
              <>
                <span className="font-ui-mono tabular-nums text-ui-secondary">
                  {celSpans.length === 1 ? t('1 cel') : t('{count} cels', { count: celSpans.length })}
                </span>
                <span className="hidden @[960px]/timeline:inline truncate">
                  {view === 'timing'
                    ? t('Drag cels to reorder · Drag edge for frame count')
                    : t('Select a drawing to edit its timing')}
                </span>
              </>
            )}
            </div>
          </div>
        </div>
      </div>
      )}

      {showExportModal && (
        <dialog
          ref={exportDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('Export Animation')}
          data-native-occluder="true"
          className="m-auto bg-ui-elevated text-ui-primary rounded-ui-lg shadow-ui-popover backdrop:bg-ui-overlay"
          onKeyDown={(e) => e.stopPropagation()}
          onCancel={(e) => {
            if (isExporting) e.preventDefault();
            else setShowExportModal(false);
          }}
        >
          <div className="border border-ui-default rounded-ui-lg p-4 w-96 max-w-[90vw] max-h-[90vh] overflow-y-auto flex flex-col space-y-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ui-primary">{t('Export Animation')}</span>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => setShowExportModal(false)}
                aria-label={t('Close')}
                className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex flex-col space-y-1.5">
              <label className="text-[11px] text-ui-muted">{t('Format')}</label>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                {(
                  [
                    ['mp4', 'MP4 Video'],
                    ['webm', 'WebM Video'],
                    ['gif', 'Animated GIF'],
                    ['apng', 'Animated PNG'],
                    ['png-zip', 'PNG Sequence (.zip)'],
                  ] as Array<[AnimationExportFormat, string]>
                ).map(([fmt, label]) => (
                  <button
                    key={fmt}
                    data-testid={`animation-export-${fmt}`}
                    type="button"
                    disabled={isExporting}
                    aria-pressed={exportFormat === fmt}
                    onClick={() => {
                      setExportError('');
                      setExportFormat(fmt);
                      if (fmt === 'gif' && exportFps > 50) setExportFps(0);
                    }}
                    className={`py-1.5 px-2.5 rounded-ui-sm text-left border transition-colors cursor-pointer ${
                      exportFormat === fmt
                        ? 'bg-ui-accent-subtle border-ui-accent-border text-ui-accent font-medium'
                        : 'bg-ui-input border-ui-subtle text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                    }`}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-[3fr_2fr] gap-2 text-[11px] text-ui-muted">
              <label>
                {t('Export Resolution')}
                <select
                  data-testid="animation-export-size"
                  disabled={isExporting}
                  value={exportEdge}
                  onChange={e => { setExportEdge(Number(e.target.value)); setExportError(''); }}
                  className="block mt-1 w-full h-8 px-1 rounded-ui-sm text-ui-primary bg-ui-input border border-ui-subtle"
                >
                  {[0, 1280, 1920, 2560, 3840].map(edge => {
                    const size = exportSize(dimensions, edge, output.video);
                    const height = Math.min(size.width, size.height);
                    return (
                      <option key={edge} value={edge}>
                        {size.width} × {size.height}{edge ? ` (${height}p)` : ` (${t('Auto')})`}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label>
                {t('Frame rate')}
                <select
                  data-testid="animation-export-fps"
                  disabled={isExporting}
                  value={exportFps}
                  onChange={e => { setExportFps(Number(e.target.value)); setExportError(''); }}
                  className="block mt-1 w-full h-8 px-1 rounded-ui-sm text-ui-primary bg-ui-input border border-ui-subtle"
                >
                  <option value={0}>{Math.min(timeline.fps, exportFormat === 'gif' ? 50 : 60)} FPS ({t('Auto')})</option>
                  {[12, 24, 25, 30, 48, 50, 60].filter(rate => exportFormat !== 'gif' || rate <= 50).map(rate => (
                    <option key={rate} value={rate}>{rate} FPS</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="text-[11px] text-ui-secondary space-y-1.5 bg-ui-input p-2.5 rounded-ui-sm border border-ui-subtle">
              <div data-testid="animation-export-summary" className="tabular-nums text-ui-primary font-medium">
                {t('{width}×{height} · {fps} FPS · {count} frames', { ...output.size, fps: output.fps, count: output.count })}
                {' · '}{output.duration.toFixed(2)}s
              </div>
              {output.fps !== timeline.fps && <p>{t('Frames repeat or skip to keep the original timing. No new poses are drawn.')}</p>}
              {exportEdge > Math.max(dimensions.width, dimensions.height) && <p>{t('Upscaling enlarges existing pixels without adding detail.')}</p>}
              {exportFormat === 'gif' && <p>{t('GIF timing is approximate. Use video for 60 FPS.')}</p>}
              {output.video && hasFfmpeg === false && !needsEncoder &&
                <p>{t('Real-time recording. Install FFmpeg for exact frame timing.')}</p>}
            </div>
            {(needsEncoder || oversizedGif || exportError) && (
              <p role="alert" className="text-[11px] text-ui-warning">
                {needsEncoder ? t('Install FFmpeg or choose a supported format.')
                  : oversizedGif ? t('This GIF is too large. Choose video or reduce the output size.') : exportError}
              </p>
            )}

            <button
              type="button"
              data-testid="animation-export-save"
              onClick={handleExport}
              disabled={isExporting || needsEncoder || oversizedGif || (output.video && hasFfmpeg === null)}
              className="w-full py-1.5 bg-ui-accent text-ui-accent-contrast hover:opacity-90 font-medium rounded-ui-sm text-xs transition-opacity disabled:opacity-50 cursor-pointer"
            >
              {isExporting ? exportProgress || t('Exporting...') : output.video ? t('Export Video') : t('Start Export')}
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
};
