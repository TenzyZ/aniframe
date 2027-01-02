/**
 * The footage in the Video Reference panel. It lives in memory until it is removed or Aniframe
 * closes, and is never part of a document. The panel lends its <video> element here, so the
 * artist's buttons and `video_control` go the same way.
 */
import { createStore } from './createStore';

/** Used until the real rate has been measured. */
export const DEFAULT_FRAME_LENGTH = 1 / 24;
export const MAX_VIDEO_ZOOM = 16;

export interface VideoReferenceState {
  video: { id: string; name: string; url: string } | null;
  /** Agents may see frames of this file. */
  shared: boolean;
  playing: boolean;
  time: number;
  /** Seconds; 0 until the file's header is read, like `width` and `height`. */
  duration: number;
  width: number;
  height: number;
  frameLength: number;
  rate: number;
  muted: boolean;
  loop: [number, number] | null;
  zoom: number;
  /** The video pixel in the middle of the panel; null for the picture's middle. */
  center: { x: number; y: number } | null;
}

const empty = (): VideoReferenceState => ({
  video: null,
  shared: false,
  playing: false,
  time: 0,
  duration: 0,
  width: 0,
  height: 0,
  frameLength: DEFAULT_FRAME_LENGTH,
  rate: 1,
  muted: true,
  loop: null,
  zoom: 1,
  center: null,
});

export const useVideoReferenceStore = createStore<VideoReferenceState>(empty);

export type VideoPlayer = Pick<
  HTMLVideoElement,
  'currentTime' | 'playbackRate' | 'muted' | 'paused' | 'play' | 'pause' | 'duration' | 'videoWidth' | 'videoHeight'
>;

let player: VideoPlayer | null = null;
let ids = 0;

export const videoMimeType = (name: string) =>
  name.toLowerCase().endsWith('.webm') ? 'video/webm' : name.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4';

const get = useVideoReferenceStore.getState;
const set = useVideoReferenceStore.setState;

/** The frame shown at a time, counted from 0. */
export const frameAt = (time: number, frameLength: number) => Math.floor(time / frameLength + 1e-6);

/** The middle of the frame `step` frames away, so a seek cannot land on a neighbour. */
export function stepTime(time: number, step: number, frameLength: number, duration: number): number {
  const last = duration > 0 ? Math.max(0, frameAt(duration - frameLength / 2, frameLength)) : Infinity;
  const target = Math.min(last, Math.max(0, frameAt(time, frameLength) + step));
  const middle = (target + 0.5) * frameLength;
  return duration > 0 ? Math.min(middle, duration) : middle;
}

const clampTime = (time: number) => Math.max(0, get().duration > 0 ? Math.min(time, get().duration) : time);

/**
 * Works out the frame length from `requestVideoFrameCallback`: the median of what the presented
 * frames were apart, once enough have gone by. Seeks and dropped runs are left out.
 */
export function createFrameMeter(samples = 9) {
  let last: { mediaTime: number; presented: number } | null = null;
  const lengths: number[] = [];
  return (mediaTime: number, presented: number): number | null => {
    const frames = last ? presented - last.presented : 0;
    const seconds = last ? mediaTime - last.mediaTime : 0;
    last = { mediaTime, presented };
    if (frames < 1 || frames > 4 || seconds <= 0 || seconds > 0.5) return null;
    lengths.push(seconds / frames);
    if (lengths.length > samples) lengths.shift();
    if (lengths.length < samples) return null;
    return [...lengths].sort((a, b) => a - b)[samples >> 1];
  };
}

/**
 * Plays the start of the file unseen and silent until its frame rate is known, so that the first
 * step is right. Without an answer the usual rate stays, and playing it in the panel measures it.
 */
function measureFrameLength(id: string, url: string): void {
  if (typeof document === 'undefined') return;
  const probe = document.createElement('video');
  if (typeof probe.requestVideoFrameCallback !== 'function') return;
  probe.muted = true;
  probe.preload = 'auto';
  const meter = createFrameMeter();
  const stop = () => {
    clearTimeout(timer);
    probe.pause();
    probe.removeAttribute('src');
    probe.load();
  };
  const timer = setTimeout(stop, 4000);
  const frame = (_now: number, meta: { mediaTime: number; presentedFrames: number }) => {
    if (get().video?.id !== id) return stop();
    const length = meter(meta.mediaTime, meta.presentedFrames);
    if (length === null) {
      probe.requestVideoFrameCallback(frame);
      return;
    }
    set({ frameLength: length });
    stop();
  };
  probe.requestVideoFrameCallback(frame);
  probe.src = url;
  void probe.play()?.catch(stop);
}

export const videoReferenceActions = {
  /** `shared` is true only for a file the artist allowed an agent to pin and look at. */
  open(file: Blob, name: string, { shared = false } = {}): string {
    const previous = get().video;
    player?.pause();
    if (previous) URL.revokeObjectURL(previous.url);
    const id = `video-${++ids}`;
    const url = URL.createObjectURL(file);
    set({ ...empty(), shared, video: { id, name, url } });
    measureFrameLength(id, url);
    return id;
  },

  remove(): void {
    const previous = get().video;
    if (!previous) return;
    player?.pause();
    URL.revokeObjectURL(previous.url);
    set(empty());
  },

  setShared(shared: boolean): void {
    set({ shared });
  },

  /** The panel's element while it is open. Returns how to take it back. */
  attach(element: VideoPlayer): () => void {
    player = element;
    element.playbackRate = get().rate;
    element.muted = get().muted;
    return () => {
      if (player !== element) return;
      element.pause();
      player = null;
      set({ playing: false });
    };
  },

  /** The element has read the file's header: put it where the store says. */
  loaded(element: VideoPlayer): void {
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    set({ duration, width: element.videoWidth, height: element.videoHeight });
    element.playbackRate = get().rate;
    element.muted = get().muted;
    element.currentTime = get().time;
    if (get().playing) videoReferenceActions.play();
  },

  play(): void {
    const { video, loop, time, duration } = get();
    if (!video) return;
    if (loop && (time < loop[0] || time >= loop[1])) videoReferenceActions.seek(loop[0]);
    else if (duration > 0 && time >= duration - 0.001) videoReferenceActions.seek(0);
    set({ playing: true });
    void player?.play()?.catch(() => set({ playing: false }));
  },

  pause(): void {
    set({ playing: false });
    player?.pause();
  },

  seek(time: number): void {
    const to = clampTime(time);
    set({ time: to });
    if (player) player.currentTime = to;
  },

  step(frames: number): void {
    const { time, frameLength, duration } = get();
    videoReferenceActions.pause();
    videoReferenceActions.seek(stepTime(time, frames, frameLength, duration));
  },

  /** Where the element is now. A playing loop jumps back from its end. */
  tick(time: number): void {
    const { loop, playing } = get();
    if (playing && loop && time >= loop[1]) videoReferenceActions.seek(loop[0]);
    else set({ time });
  },

  /** The element reached the end of the file. */
  ended(): void {
    const { loop } = get();
    if (!loop) return set({ playing: false });
    videoReferenceActions.seek(loop[0]);
    videoReferenceActions.play();
  },

  setPlaying(playing: boolean): void {
    set({ playing });
  },

  setLoop(loop: [number, number] | null): void {
    set({ loop: loop && [clampTime(loop[0]), clampTime(loop[1])] });
  },

  setRate(rate: number): void {
    set({ rate: Math.min(4, Math.max(0.1, rate)) });
    if (player) player.playbackRate = get().rate;
  },

  setMuted(muted: boolean): void {
    set({ muted });
    if (player) player.muted = muted;
  },

  setFrameLength(frameLength: number): void {
    set({ frameLength });
  },

  setView(zoom: number, center: { x: number; y: number } | null): void {
    const { width, height } = get();
    set({
      zoom: Math.min(MAX_VIDEO_ZOOM, Math.max(1, zoom)),
      center: center && {
        x: Math.max(0, width > 0 ? Math.min(width, center.x) : center.x),
        y: Math.max(0, height > 0 ? Math.min(height, center.y) : center.y),
      },
    });
  },

  fit(): void {
    set({ zoom: 1, center: null });
  },
};
