import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCursorPlayback, createMultiCursorPlayback, cursorPath } from '../agentCursorPlayback';
import { CURSOR_PALETTE, formatCursorLabel, viewportCursor } from '../AgentCursorOverlay';
import type { CursorStep } from '../../../services/mcp/mcpDispatcher';
import { CURSOR_IDS } from '../../../services/mcp/batchTransaction';

const stroke: CursorStep = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 90 }];

describe('agent cursor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('follows corners at even distance, handles repeated samples, single dabs and actions with no position', () => {
    const path = cursorPath(stroke);
    expect(path.at(0)).toEqual({ x: 0, y: 0 });
    expect(path.at(0.1)).toEqual({ x: 10, y: 0 });
    expect(path.at(0.5)).toEqual({ x: 10, y: 40 });
    expect(path.at(1)).toEqual({ x: 10, y: 90 });
    expect(cursorPath([{ x: 6, y: 8 }]).at(0.5)).toEqual({ x: 6, y: 8 });
    expect(cursorPath([]).at(0.5)).toBeUndefined();
  });

  it('plays separate strokes in order, with no movement between the pen lifts', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'a', cursor: 1, steps: [stroke, [{ x: 80, y: 50 }]] });
    vi.advanceTimersByTime(50);
    expect(move.mock.lastCall![0].y).toBeGreaterThan(0);
    vi.runAllTimers();
    expect(move.mock.calls.slice(-2)).toEqual([[{ x: 10, y: 90 }], [{ x: 80, y: 50 }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops cancelled requests, hides the cancelled pointer, and clears pending playback on stop or a context change', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'a', cursor: 1, steps: [stroke] });
    player.push({ requestId: 'b', cursor: 1, steps: [stroke] });
    player.push({ requestId: 'b', cursor: 1, steps: [] });
    player.push({ requestId: 'a', cursor: 1, steps: [] });
    vi.runAllTimers();
    expect(move).toHaveBeenCalledTimes(2);
    expect(move).toHaveBeenLastCalledWith(undefined);
    player.push({ requestId: 'c', cursor: 1, steps: [stroke, stroke] });
    player.clear();
    expect(vi.getTimerCount()).toBe(0);
    expect(move).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps only endpoints in reduced motion mode', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => true);
    player.push({ requestId: 'a', cursor: 1, steps: [stroke, [{ x: 42, y: 6 }]] });
    vi.runAllTimers();
    expect(move.mock.calls).toEqual([[{ x: 10, y: 90 }], [{ x: 42, y: 6 }]]);
  });

  it('holds the last point across long pauses and keeps offscreen actions visible at the viewport edge', () => {
    const move = vi.fn();
    const player = createCursorPlayback(move, () => false);
    player.push({ requestId: 'fill', cursor: 1, steps: [[{ x: 80, y: 180 }]] });
    vi.advanceTimersByTime(60000);
    expect(move.mock.calls).toEqual([[{ x: 80, y: 180 }]]);
    expect(viewportCursor(80, 180, 640, 480)).toMatchObject({ x: 80, y: 180 });
    expect(viewportCursor(-10, -100, 640, 480)).toMatchObject({ x: 5, y: 5 });
    expect(viewportCursor(2000, 500, 640, 480)).toEqual({ x: 620, y: 460, leftLabel: true, aboveLabel: true });
    player.clear();
    expect(move).toHaveBeenLastCalledWith(undefined);
  });

  it('moves 4 cursors simultaneously and removes only the refused cursor pointer on cancel', () => {
    const positions = new Map<number, { x: number; y: number } | undefined>();
    const move = vi.fn((cursor: number, point: { x: number; y: number } | undefined) => {
      positions.set(cursor, point);
    });
    const multi = createMultiCursorPlayback(move, () => false);
    multi.push({ requestId: 'batch-1', cursor: 1, steps: [[{ x: 0, y: 0 }, { x: 100, y: 0 }]] });
    multi.push({ requestId: 'batch-1', cursor: 2, steps: [[{ x: 0, y: 20 }, { x: 100, y: 20 }]] });
    multi.push({ requestId: 'batch-1', cursor: 3, steps: [[{ x: 0, y: 40 }, { x: 100, y: 40 }]] });
    multi.push({ requestId: 'batch-1', cursor: 4, steps: [[{ x: 0, y: 60 }, { x: 100, y: 60 }]] });

    vi.advanceTimersByTime(40);
    // All 4 cursors are mid-stroke simultaneously.
    for (const id of CURSOR_IDS) {
      expect(positions.get(id)?.x).toBeGreaterThan(0);
    }

    // Cancelling a separate refused call on cursor 2 removes only cursor 2's pointer.
    multi.push({ requestId: 'refused-2', cursor: 2, steps: [[{ x: 200, y: 200 }, { x: 250, y: 200 }]] });
    vi.runAllTimers();
    expect(positions.get(1)).toEqual({ x: 100, y: 0 });
    expect(positions.get(2)).toEqual({ x: 250, y: 200 });
    expect(positions.get(3)).toEqual({ x: 100, y: 40 });
    expect(positions.get(4)).toEqual({ x: 100, y: 60 });

    multi.push({ requestId: 'refused-2', cursor: 2, steps: [] });
    expect(positions.get(2)).toBeUndefined();
    expect(positions.get(1)).toEqual({ x: 100, y: 0 });
    expect(positions.get(3)).toEqual({ x: 100, y: 40 });
    expect(positions.get(4)).toEqual({ x: 100, y: 60 });

    // A later single-cursor call clears finished leftover pointers from earlier requests.
    multi.push({ requestId: 'single-next', cursor: 1, steps: [[{ x: 5, y: 5 }]] });
    expect(positions.get(1)).toEqual({ x: 5, y: 5 });
    expect(positions.get(3)).toBeUndefined();
    expect(positions.get(4)).toBeUndefined();
    multi.clear();
  });

  it('uses lightness-distinct cursor colours with >= 4.5:1 white text contrast and numbers labels only when multiple cursors are active', () => {
    const relLum = (hex: string) => {
      const [r, g, b] = [1, 3, 5]
        .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const labL = (hex: string) => {
      const y = relLum(hex);
      return 116 * (y > 0.008856 ? Math.cbrt(y) : 7.787 * y + 16 / 116) - 16;
    };
    const badges = CURSOR_IDS.map((id) => CURSOR_PALETTE[id].badge);
    const fills = CURSOR_IDS.map((id) => CURSOR_PALETTE[id].fill);
    for (const hex of badges) {
      const contrast = 1.05 / (relLum(hex) + 0.05);
      expect(contrast, hex).toBeGreaterThanOrEqual(4.5);
    }
    const sortedFillL = fills.map(labL).sort((a, b) => a - b);
    const sortedBadgeL = badges.map(labL).sort((a, b) => a - b);
    for (let i = 1; i < sortedFillL.length; i++) {
      expect(sortedFillL[i] - sortedFillL[i - 1]).toBeGreaterThanOrEqual(10);
      expect(sortedBadgeL[i] - sortedBadgeL[i - 1]).toBeGreaterThanOrEqual(6);
    }

    const t = (s: string) => s;
    expect(formatCursorLabel(1, false, 'draw_strokes', t)).toBe('Agent · Drawing');
    expect(formatCursorLabel(1, true, 'draw_strokes', t)).toBe('Agent 1 · Drawing');
    expect(formatCursorLabel(3, true, 'fill_area', t, 4)).toBe('Agent 3 · Fill · 5');
  });
});

describe('live nib', () => {
  beforeEach(() => vi.stubGlobal('cancelAnimationFrame', () => {}));
  afterEach(() => vi.unstubAllGlobals());

  it('sits where the ink is, takes the place of a replay, and goes away when the call is refused', () => {
    const move = vi.fn();
    const player = createMultiCursorPlayback(move, () => true);
    player.set(2, 'a', { x: 5, y: 6 });
    expect(move).toHaveBeenLastCalledWith(2, { x: 5, y: 6 }, false);
    player.set(1, 'b', { x: 7, y: 8 });
    expect(move.mock.calls.slice(-2)).toEqual([[2, undefined, false], [1, { x: 7, y: 8 }, false]]);
    player.push({ requestId: 'b', cursor: 1, steps: [] });
    expect(move).toHaveBeenLastCalledWith(1, undefined, true);
  });
});
