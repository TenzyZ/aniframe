/**
 * The Video Reference panel: footage to draw from, with frame stepping, a loop, speed and its own
 * zoom. Nothing here reaches the document.
 */
import { useEffect, useRef, useState } from 'react';
import { FilePlus2, Maximize, Pause, Play, Repeat, StepBack, StepForward, Trash2, Volume2, VolumeX } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  MAX_VIDEO_ZOOM,
  createFrameMeter,
  frameAt,
  useVideoReferenceStore,
  videoMimeType,
  videoReferenceActions as video,
} from '../stores/useVideoReferenceStore';
import { getEffectivePhysicalDpr } from '../utils/interfaceScale';
import { isTauriEnvironment } from '../utils/tauriEnv';

const VIDEO_FILE = /\.(mp4|webm|mov)$/i;
const RATES = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

interface Size {
  width: number;
  height: number;
}

/** Where the picture sits in the stage, `center` in the middle. Video pixels times `scale`. */
export function placeVideo(stage: Size, picture: Size, zoom: number, center: { x: number; y: number } | null) {
  const scale = Math.min(stage.width / picture.width, stage.height / picture.height) * zoom || 0;
  const middle = center ?? { x: picture.width / 2, y: picture.height / 2 };
  return {
    scale,
    left: stage.width / 2 - middle.x * scale,
    top: stage.height / 2 - middle.y * scale,
    width: picture.width * scale,
    height: picture.height * scale,
  };
}

const button =
  'w-6 h-6 flex items-center justify-center rounded-ui-xs cursor-pointer text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary disabled:opacity-40 disabled:cursor-default';

export function VideoReferencePanel() {
  const { t } = useI18n();
  const state = useVideoReferenceStore();
  const { video: file, time, duration, loop, rate, zoom, center, width, height } = state;
  // A kind, not the words, so a change of language reaches it.
  const [error, setError] = useState<'type' | 'large' | 'read' | 'play' | null>(null);
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 });
  const panelRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const url = file?.url;

  const openFile = (picked: File | undefined) => {
    if (!picked) return;
    if (!VIDEO_FILE.test(picked.name)) return setError('type');
    setError(null);
    video.open(picked, picked.name);
  };

  useEffect(() => {
    const element = stageRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  // Lends the element to the store, and watches its frames for the rate and the loop's end.
  useEffect(() => {
    const element = videoRef.current;
    if (!element || !url) return;
    const detach = video.attach(element);
    const meter = createFrameMeter();
    let request = 0;
    const frame: VideoFrameRequestCallback = (_now, meta) => {
      // Faster than 1x skips frames, which would read as a longer frame.
      if (!element.paused && element.playbackRate <= 1) {
        const length = meter(meta.mediaTime, meta.presentedFrames);
        if (length) video.setFrameLength(length);
      }
      video.tick(element.currentTime);
      request = element.requestVideoFrameCallback(frame);
    };
    if (element.requestVideoFrameCallback) request = element.requestVideoFrameCallback(frame);
    return () => {
      element.cancelVideoFrameCallback?.(request);
      detach();
    };
  }, [url]);

  // React's wheel listener is passive, and the dock must not scroll under a zoom.
  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const wheel = (e: WheelEvent) => {
      const now = useVideoReferenceStore.getState();
      if (!now.width) return;
      e.preventDefault();
      const box = element.getBoundingClientRect();
      const size = { width: box.width, height: box.height };
      const before = placeVideo(size, now, now.zoom, now.center);
      const next = Math.min(MAX_VIDEO_ZOOM, Math.max(1, now.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      const after = placeVideo(size, now, next, now.center);
      // The point under the pointer stays under it.
      const dx = e.clientX - box.left - box.width / 2;
      const dy = e.clientY - box.top - box.height / 2;
      const middle = now.center ?? { x: now.width / 2, y: now.height / 2 };
      video.setView(next, {
        x: middle.x + dx / before.scale - dx / after.scale,
        y: middle.y + dy / before.scale - dy / after.scale,
      });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  // In the desktop app a dropped file arrives as a path from the system, not as an HTML drop.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let off: (() => void) | undefined;
    let gone = false;
    void (async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      const unlisten = await getCurrentWebview().onDragDropEvent(async ({ payload }) => {
        if (payload.type !== 'drop') return;
        const dpr = getEffectivePhysicalDpr();
        const under = document.elementFromPoint(payload.position.x / dpr, payload.position.y / dpr);
        const path = payload.paths.find((p) => VIDEO_FILE.test(p));
        if (!path || !under || !panelRef.current?.contains(under)) return;
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const bytes = await invoke<ArrayBuffer>('agent_read_video', { path });
          const name = path.split(/[\\/]/).pop()!;
          setError(null);
          video.open(new Blob([bytes], { type: videoMimeType(name) }), name);
        } catch (err) {
          console.warn('[VideoReference] Could not read the dropped file:', err);
          setError(String(err).includes('256 MB') ? 'large' : 'read');
        }
      });
      if (gone) unlisten();
      else off = unlisten;
    })().catch((err) => console.warn('[VideoReference] Drop is not available:', err));
    return () => {
      gone = true;
      off?.();
    };
  }, []);

  const place = width ? placeVideo(stage, { width, height }, zoom, center) : null;
  const frame = frameAt(time, state.frameLength) + 1;
  const range = (label: string, value: number, onChange: (to: number) => void, testId: string) => (
    <input
      type="range"
      aria-label={label}
      data-testid={testId}
      min={0}
      max={duration || 0}
      step="any"
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      disabled={!duration}
      className="w-full accent-current text-ui-accent"
    />
  );

  return (
    <div
      ref={panelRef}
      data-testid="video-reference-panel"
      className="flex flex-col h-full min-h-0 bg-ui-panel text-ui-primary text-[10px]"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        openFile(e.dataTransfer.files[0]);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".mp4,.webm,.mov,video/mp4,video/webm,video/quicktime"
        data-testid="video-reference-input"
        className="hidden"
        onChange={(e) => {
          openFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <div className="flex items-center gap-1 px-1 py-0.5 border-b border-ui-subtle">
        <button type="button" className={button} onClick={() => inputRef.current?.click()} aria-label={t('Open video')} title={t('Open video')}>
          <FilePlus2 className="w-3.5 h-3.5" />
        </button>
        <span className="truncate flex-1" title={file?.name}>{file?.name ?? t('No video')}</span>
        <button type="button" className={button} disabled={!file} onClick={video.fit} aria-label={t('Fit to panel')} title={t('Fit to panel')}>
          <Maximize className="w-3.5 h-3.5" />
        </button>
        <button type="button" className={button} disabled={!file} onClick={video.remove} aria-label={t('Remove video')} title={t('Remove video')}>
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>

      <div
        ref={stageRef}
        data-testid="video-reference-stage"
        className="relative flex-1 min-h-0 overflow-hidden bg-ui-void touch-none"
        onPointerDown={(e) => {
          if (!file) return;
          drag.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!drag.current || !place?.scale) return;
          const middle = useVideoReferenceStore.getState().center ?? { x: width / 2, y: height / 2 };
          video.setView(zoom, {
            x: middle.x - (e.clientX - drag.current.x) / place.scale,
            y: middle.y - (e.clientY - drag.current.y) / place.scale,
          });
          drag.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}
      >
        {url ? (
          <video
            key={url}
            ref={videoRef}
            src={url}
            data-testid="video-reference-video"
            playsInline
            preload="auto"
            className="absolute max-w-none pointer-events-none"
            style={place && place.scale
              ? { left: place.left, top: place.top, width: place.width, height: place.height }
              : { inset: 0, width: '100%', height: '100%', objectFit: 'contain' }}
            onLoadedMetadata={(e) => video.loaded(e.currentTarget)}
            onTimeUpdate={(e) => video.tick(e.currentTarget.currentTime)}
            onSeeked={(e) => video.tick(e.currentTarget.currentTime)}
            onPlay={() => video.setPlaying(true)}
            onPause={() => video.setPlaying(false)}
            onEnded={video.ended}
            onError={() => setError('play')}
          />
        ) : (
          <button
            type="button"
            className="absolute inset-0 w-full flex items-center justify-center text-center p-3 text-ui-muted cursor-pointer"
            onClick={() => inputRef.current?.click()}
          >
            {t('Drop a video here or click to open one')}
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="px-1 text-ui-danger">
          {error === 'type' && t('Use an MP4, WebM or MOV file.')}
          {error === 'large' && t('A dropped video can be up to 256 MB. Use Open video for a larger one.')}
          {error === 'read' && t('Could not read that video.')}
          {error === 'play' && t('This video cannot be played.')}
        </p>
      )}

      <div className="px-1 py-0.5 border-t border-ui-subtle flex flex-col gap-0.5">
        {range(t('Seek'), time, video.seek, 'video-reference-seek')}
        {loop && (
          <>
            {range(t('Loop start'), loop[0], (to) => video.setLoop([Math.min(to, loop[1] - state.frameLength), loop[1]]), 'video-reference-loop-start')}
            {range(t('Loop end'), loop[1], (to) => video.setLoop([loop[0], Math.max(to, loop[0] + state.frameLength)]), 'video-reference-loop-end')}
          </>
        )}
        <div className="flex items-center gap-0.5">
          <button type="button" className={button} disabled={!file} onClick={() => video.step(-1)} aria-label={t('Previous frame')} title={t('Previous frame')}>
            <StepBack className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            className={button}
            disabled={!file}
            onClick={state.playing ? video.pause : video.play}
            aria-label={state.playing ? t('Pause') : t('Play')}
            title={state.playing ? t('Pause') : t('Play')}
          >
            {state.playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          </button>
          <button type="button" className={button} disabled={!file} onClick={() => video.step(1)} aria-label={t('Next frame')} title={t('Next frame')}>
            <StepForward className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            className={`${button} ${loop ? 'bg-ui-control-active text-ui-primary' : ''}`}
            disabled={!duration}
            onClick={() => video.setLoop(loop ? null : [0, duration])}
            aria-label={t('Loop range')}
            aria-pressed={Boolean(loop)}
            title={t('Loop range')}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            className={button}
            disabled={!file}
            onClick={() => video.setMuted(!state.muted)}
            aria-label={state.muted ? t('Unmute') : t('Mute')}
            title={state.muted ? t('Unmute') : t('Mute')}
          >
            {state.muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
          </button>
          <select
            aria-label={t('Speed')}
            data-testid="video-reference-rate"
            value={rate}
            disabled={!file}
            onChange={(e) => video.setRate(Number(e.target.value))}
            className="ml-auto bg-ui-input border border-ui-subtle rounded-ui-xs"
          >
            {/* An agent may set a speed between the usual ones. */}
            {(RATES.includes(rate) ? RATES : [...RATES, rate].sort((a, b) => a - b)).map((r) => (
              <option key={r} value={r}>{r}x</option>
            ))}
          </select>
        </div>
        <div className="flex justify-between font-ui-mono tabular-nums text-ui-muted" data-testid="video-reference-time">
          <span>{time.toFixed(2)} / {duration.toFixed(2)} s</span>
          <span>{t('Frame {frame}', { frame })}</span>
        </div>
        <label className="flex items-center gap-1 cursor-pointer">
          <input
            type="checkbox"
            role="switch"
            data-testid="video-reference-share"
            checked={state.shared}
            disabled={!file}
            onChange={(e) => video.setShared(e.target.checked)}
          />
          {t('Share video with agents')}
        </label>
      </div>
    </div>
  );
}
