import { describe, expect, it } from 'vitest';
import { findLineGaps, renderGapClose, renderGapMap, type LineGap } from '../lineGaps';
import type { SketchSource } from '../lineRegions';

const W = 200;
const H = 160;

type Line = [number, number, number, number];

/** Segments drawn with a soft edge. `cut` leaves a free stretch of the given length in one of them. */
function draw(
  lines: Line[],
  { thickness = 3, cut, grain = 0, width = W, height = H }: {
    thickness?: number;
    cut?: { line: number; at: number; length: number };
    grain?: number;
    width?: number;
    height?: number;
  } = {}
): SketchSource {
  const rgba = new Uint8ClampedArray(width * height * 4);
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const half = thickness / 2;
  lines.forEach(([x1, y1, x2, y2], index) => {
    const length = Math.hypot(x2 - x1, y2 - y1);
    const ux = (x2 - x1) / length;
    const uy = (y2 - y1) / length;
    for (let y = Math.floor(Math.min(y1, y2) - half - 1); y <= Math.max(y1, y2) + half + 1; y++) {
      for (let x = Math.floor(Math.min(x1, x2) - half - 1); x <= Math.max(x1, x2) + half + 1; x++) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const px = x + 0.5 - x1;
        const py = y + 0.5 - y1;
        const along = Math.max(0, Math.min(length, px * ux + py * uy));
        let cover = Math.max(0, Math.min(1, half + 0.5 - Math.hypot(px - along * ux, py - along * uy)));
        if (cut && cut.line === index && Math.abs(px * ux + py * uy - cut.at) < cut.length / 2) cover = 0;
        let alpha = Math.round(cover * 255);
        if (grain && alpha) alpha = Math.round(alpha * (1 - grain * random()));
        const o = (y * width + x) * 4;
        if (alpha > rgba[o + 3]) rgba.set([20, 20, 30, alpha], o);
      }
    }
  });
  return { x: 0, y: 0, width, height, rgba };
}

/** A box with a divider across it at y = 80, running from x = 40 to 160. */
const BOX: Line[] = [[40, 30, 160, 30], [160, 30, 160, 130], [160, 130, 40, 130], [40, 130, 40, 30]];
const divided: Line[] = [...BOX, [40, 80, 160, 80]];
// Half a pixel along for odd lengths, so that exactly that many pixel columns are left free.
const cutDivider = (length: number, extra: { thickness?: number; grain?: number } = {}) =>
  draw(divided, { ...extra, cut: { line: 4, at: length % 2 ? 60.5 : 60, length } });

const find = (source: SketchSource, maxGap = 8) => findLineGaps(source, source.width, source.height, { maxGap });
const near = (gap: LineGap, x: number, y: number, within = 4) =>
  expect(Math.hypot(gap.middle.x - x, gap.middle.y - y), JSON.stringify(gap)).toBeLessThanOrEqual(within);

describe('findLineGaps', () => {
  it.each([1, 2, 3, 4, 5, 6])('finds a %i px opening in a straight divider', (length) => {
    const result = find(cutDivider(length));
    expect(result.gaps, JSON.stringify(result.gaps)).toHaveLength(1);
    const [gap] = result.gaps;
    near(gap, 100, 80);
    expect(Math.abs(gap.width - length)).toBeLessThanOrEqual(1);
    expect(gap.kind).toBe('leak');
    expect(gap.direction % 180).toBeLessThanOrEqual(10);
    expect(gap.areas.map((a) => a.name).sort()).toEqual(['A', 'B']);
    for (const area of gap.areas) expect(area.pixels).toBeGreaterThan(4000);
    expect(result.strictAreas).toBe(2);
    expect(result.bridgedAreas).toBe(3);
  });

  it.each([1, 3, 6])('finds a %i px opening in a thick and in a thin line', (length) => {
    for (const thickness of [1.2, 8]) {
      const result = find(cutDivider(length, { thickness }));
      expect(result.gaps, `${thickness}: ${JSON.stringify(result.gaps)}`).toHaveLength(1);
      expect(Math.abs(result.gaps[0].width - length)).toBeLessThanOrEqual(1);
      expect(result.gaps[0].kind).toBe('leak');
    }
  });

  it.each([2, 4, 6])('finds a %i px opening in a diagonal', (length) => {
    const result = find(draw([...BOX, [40, 30, 160, 130]], { cut: { line: 4, at: Math.hypot(120, 100) / 2, length } }));
    expect(result.gaps, JSON.stringify(result.gaps)).toHaveLength(1);
    near(result.gaps[0], 100, 80);
    expect(Math.abs(result.gaps[0].width - length)).toBeLessThanOrEqual(1);
    expect(result.gaps[0].kind).toBe('leak');
    expect(result.gaps[0].direction).toBeGreaterThan(20);
    expect(result.gaps[0].direction).toBeLessThan(60);
  });

  it.each([2, 4, 6])('finds a %i px opening in a curve', (length) => {
    const circle = Array.from({ length: 72 }, (_, i): Line => {
      const at = (k: number) => [100 + 50 * Math.cos((k * Math.PI) / 36), 80 + 50 * Math.sin((k * Math.PI) / 36)];
      return [...at(i), ...at(i + 1)] as Line;
    });
    const source = draw(circle);
    // Rub out a stretch at the top of the circle.
    for (let y = 20; y < 45; y++) {
      for (let x = 0; x < W; x++) if (Math.abs(x + 0.5 - 100) < length / 2) source.rgba[(y * W + x) * 4 + 3] = 0;
    }
    const result = find(source);
    expect(result.gaps, JSON.stringify(result.gaps)).toHaveLength(1);
    near(result.gaps[0], 100, 30);
    expect(Math.abs(result.gaps[0].width - length)).toBeLessThanOrEqual(1);
    expect(result.gaps[0].kind).toBe('leak');
    expect(result.gaps[0].areas.map((a) => a.name)).toContain('outside');
  });

  it('finds openings in grainy lines and nothing where grain only thins them', () => {
    const open = find(cutDivider(4, { thickness: 5, grain: 0.6 }));
    expect(open.gaps, JSON.stringify(open.gaps)).toHaveLength(1);
    near(open.gaps[0], 100, 80);
    expect(find(draw(divided, { thickness: 5, grain: 0.6 })).gaps).toEqual([]);
  });

  it('finds a line that stops short of the side it should meet', () => {
    const result = find(draw([...BOX, [40, 80, 155, 80]]));
    expect(result.gaps, JSON.stringify(result.gaps)).toHaveLength(1);
    near(result.gaps[0], 157, 80);
    expect(result.gaps[0]).toMatchObject({ kind: 'leak', reason: 'stops short' });
  });

  it('gives nothing for closed shapes, or lines that enclose nothing', () => {
    for (const lines of [BOX, divided, [[40, 80, 160, 80]] as Line[], [[30, 30, 90, 90], [100, 30, 100, 130]] as Line[]]) {
      expect(find(draw(lines), 20).gaps, JSON.stringify(lines)).toEqual([]);
    }
  });

  it('calls a wide opening meant to be open', () => {
    const result = find(cutDivider(15, { thickness: 2 }), 20);
    expect(result.gaps, JSON.stringify(result.gaps)).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({ kind: 'open', reason: 'wide' });
    expect(Math.abs(result.gaps[0].width - 15)).toBeLessThanOrEqual(1);
    // And leaves it out when it is wider than asked for.
    expect(find(cutDivider(15), 8).gaps).toEqual([]);
  });

  it('calls the two lines of a hair tip that do not quite meet line ends, not a leak', () => {
    // A strand hanging from the top of the box, its two sides ending a few pixels apart.
    for (const apart of [5, 6, 7]) {
      const result = find(draw([...BOX, [80, 30, 100 - apart / 2, 100], [120, 30, 100 + apart / 2, 100]]));
      expect(result.gaps, `${apart}: ${JSON.stringify(result.gaps)}`).toHaveLength(1);
      expect(result.gaps[0]).toMatchObject({ kind: 'open', reason: 'line ends' });
    }
  });

  it('does not call an opening into a tiny area a leak', () => {
    // A 9 px cell against the divider with a 2 px way in.
    const result = find(draw([...divided, [95, 80, 95, 86], [95, 86, 101, 86], [101, 86, 101, 83]], { thickness: 1.5 }));
    for (const gap of result.gaps) expect(gap.kind, JSON.stringify(gap)).toBe('open');
  });

  it('leaves the pixels it reads as they were', () => {
    const source = cutDivider(3);
    const before = source.rgba.slice();
    const result = find(source);
    renderGapMap(result);
    renderGapClose(result, result.gaps[0], 1);
    expect(source.rgba).toEqual(before);
  });

  it('marks the openings on a picture, and shows one close up with square pixels', () => {
    const result = find(cutDivider(3));
    const map = renderGapMap(result);
    expect([map.width, map.height]).toEqual([W, H]);
    const red = (image: { rgba: Uint8ClampedArray }) =>
      image.rgba.filter((v, i) => i % 4 === 0 && v === 220 && image.rgba[i + 1] === 30).length;
    expect(red(map)).toBeGreaterThan(20);
    const close = renderGapClose(result, result.gaps[0], 1);
    expect(close.width).toBeGreaterThanOrEqual(192);
    expect(red(close)).toBeGreaterThan(10);
  });

  it('works on a 4096 x 4096 page in reasonable time', () => {
    const size = 4096;
    const lines: Line[] = [[500, 500, 3500, 500], [3500, 500, 3500, 3500], [3500, 3500, 500, 3500], [500, 3500, 500, 500], [500, 2000, 3500, 2000]];
    const source = draw(lines, { thickness: 6, cut: { line: 4, at: 1500, length: 5 }, width: size, height: size });
    const started = performance.now();
    const result = find(source);
    expect(result.gaps).toHaveLength(1);
    near(result.gaps[0], 2000, 2000);
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);
});
