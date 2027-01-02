import { describe, expect, it } from 'vitest';
import { playRange, playbackFrame } from '../animationPlayback';

const at = (ms: number, run: Partial<Parameters<typeof playbackFrame>[1]> = {}) =>
  playbackFrame(ms, { fps: 12, speed: 1, from: 0, to: 23, loop: false, ...run });

describe('the frame of a playback at a moment', () => {
  it.each([
    [12, 1, 500, 6],
    [24, 1, 500, 12],
    [24, 0.5, 500, 6],
    [24, 0.25, 500, 3],
    [12, 0.25, 999, 2],
  ])('at %i fps and speed %d, %i ms in, is frame %i', (fps, speed, ms, frame) => {
    expect(at(ms, { fps, speed })).toEqual({ frame, done: false });
  });

  it('drops frames after a late tick instead of slowing down', () => {
    expect(at(10).frame).toBe(0);
    expect(at(1000).frame).toBe(12);
  });

  it('turns over at the end of a loop, and at the exact boundary', () => {
    const range = { fps: 10, from: 4, to: 6, loop: true };
    expect([0, 99, 100, 299, 300, 350, 600].map((ms) => at(ms, range).frame)).toEqual([4, 4, 5, 6, 4, 4, 4]);
  });

  it('shows the last frame for its whole time before a single run ends', () => {
    const range = { fps: 10, from: 4, to: 6 };
    expect(at(299, range)).toEqual({ frame: 6, done: false });
    expect(at(300, range)).toEqual({ frame: 6, done: true });
  });

  it('goes on from the frame it started at', () => {
    expect(at(100, { fps: 10, from: 4, to: 6, loop: true, start: 6 }).frame).toBe(4);
  });

  it('keeps a loop range inside the timeline', () => {
    expect(playRange(undefined, 24)).toEqual({ from: 0, to: 23 });
    expect(playRange({ in: 4, out: 8 }, 24)).toEqual({ from: 4, to: 8 });
    expect(playRange({ in: 10, out: 30 }, 6)).toEqual({ from: 5, to: 5 });
  });
});
