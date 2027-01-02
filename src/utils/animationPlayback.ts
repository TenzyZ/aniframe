/**
 * Playback of the timeline at any speed and over part of it. Frames are taken from elapsed time, so
 * a late tick drops frames instead of slowing the animation down. The speed and the loop range are
 * view settings: they are never saved, and playing changes nothing in the document.
 */
import { createStore } from '../stores/createStore';
import { useDocumentStore } from '../stores/useDocumentStore';

export const PLAYBACK_SPEEDS = [1, 0.5, 0.25] as const;

/** A play an agent asked for. The timeline runs it and puts the playhead back on `back`. */
export interface AgentPlay {
  docId: string;
  from: number;
  to: number;
  speed: number;
  loop: boolean;
  back: number;
  isRevoked?: () => boolean;
}

export interface LoopRange {
  in?: number;
  out?: number;
}

interface PlaybackState {
  /** The artist's speed choice. */
  speed: number;
  /** The artist's loop range, by document ID. */
  ranges: Record<string, LoopRange>;
  /** The document whose timeline is on screen and can play. */
  host: string | null;
  play: AgentPlay | null;
}

export const usePlaybackStore = createStore<PlaybackState>(() => ({ speed: 1, ranges: {}, host: null, play: null }));

export const setPlaybackSpeed = (speed: number) => usePlaybackStore.setState({ speed });

export const setLoopRange = (docId: string, range: LoopRange) =>
  usePlaybackStore.setState((s) => ({ ranges: { ...s.ranges, [docId]: range } }));

export const startAgentPlay = (play: AgentPlay) => usePlaybackStore.setState({ play });

export const stopAgentPlay = () => {
  if (usePlaybackStore.getState().play) usePlaybackStore.setState({ play: null });
};

/** The first and last frame the artist's Play runs over. */
export function playRange(range: LoopRange | undefined, totalFrames: number): { from: number; to: number } {
  const last = Math.max(0, totalFrames - 1);
  const to = Math.min(last, range?.out ?? last);
  return { from: Math.min(to, range?.in ?? 0), to };
}

/** The frame `elapsedMs` after playback stood at `start`, and whether a single run is over. */
export function playbackFrame(
  elapsedMs: number,
  run: { fps: number; speed: number; from: number; to: number; loop: boolean; start?: number }
): { frame: number; done: boolean } {
  const { fps, speed, from, to, loop } = run;
  const length = to - from + 1;
  // The margin keeps a tick that lands exactly on a frame boundary from rounding down.
  const at = (run.start ?? from) - from + Math.floor((elapsedMs * fps * speed) / 1000 + 1e-6);
  if (loop) return { frame: from + (((at % length) + length) % length), done: false };
  return at >= length ? { frame: to, done: true } : { frame: from + Math.max(0, at), done: false };
}

/** Puts the playhead of a tab that is no longer on screen back, without marking it changed. */
export function restorePlayhead(docId: string, frame: number): void {
  useDocumentStore.setState((s) => {
    const current = s.documents.find((d) => d.id === docId)?.animation;
    if (!current) return {};
    const animation = { ...current, currentFrame: Math.min(frame, current.totalFrames - 1), isPlaying: false };
    return {
      documents: s.documents.map((d) => (d.id === docId ? { ...d, animation } : d)),
      ...(s.activeDocumentId === docId ? { animationTimeline: animation } : {}),
    };
  });
}

// A reopened file gets its old ID back, so a closed tab's range must not wait for it.
useDocumentStore.subscribe(() => {
  const { ranges } = usePlaybackStore.getState();
  const open = useDocumentStore.getState().documents;
  const closed = Object.keys(ranges).filter((docId) => !open.some((d) => d.id === docId));
  if (closed.length === 0) return;
  usePlaybackStore.setState({ ranges: Object.fromEntries(Object.entries(ranges).filter(([id]) => !closed.includes(id))) });
});
