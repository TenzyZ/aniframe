import { describe, expect, it } from 'vitest';
import { toNativeStrokes } from '../mcpDispatcher';
import { flattenStroke, shapeInk } from '../strokeShape';

const line = [{ x: 0, y: 0 }, { x: 200, y: 0 }];
const at = (points: { x: number; pressure: number }[], x: number) => {
  const next = points.findIndex((p) => p.x >= x);
  const [a, b] = [points[next - 1] ?? points[next], points[next]];
  return a.x === b.x ? b.pressure : a.pressure + ((b.pressure - a.pressure) * (x - a.x)) / (b.x - a.x);
};

describe('shapeInk', () => {
  it('gives a short taper by default and full width between, at widths 4 and 12', () => {
    for (const size of [4, 12]) {
      const shaped = shapeInk(line, { size });
      expect(shaped[0].pressure).toBeLessThan(0.2);
      expect(shaped[shaped.length - 1].pressure).toBeLessThan(0.2);
      // 2 widths in, 3 widths out.
      expect(at(shaped, size * 2)).toBeCloseTo(1, 2);
      expect(at(shaped, 100)).toBeCloseTo(1, 5);
      expect(at(shaped, 200 - size * 3)).toBeCloseTo(1, 2);
      expect(at(shaped, size)).toBeLessThan(1);
    }
  });

  it('takes the taper in document pixels, and [0,0] is blunt', () => {
    const shaped = shapeInk(line, { size: 12, taper: [50, 0] });
    expect(at(shaped, 49)).toBeLessThan(1);
    expect(at(shaped, 50)).toBeCloseTo(1, 5);
    expect(shaped[shaped.length - 1].pressure).toBe(1);
    expect(shapeInk(line, { size: 12, taper: [0, 0] }).every((p) => p.pressure === 1)).toBe(true);
    // Longer than the stroke: both ends share it.
    const short = shapeInk(line, { size: 12, taper: [300, 100] });
    expect(at(short, 150)).toBeCloseTo(1, 5);
    expect(at(short, 100)).toBeLessThan(1);
  });

  it('keeps given pressure inside and outside the taper', () => {
    const shaped = shapeInk([{ x: 0, y: 0, pressure: 1 }, { x: 100, y: 0, pressure: 0.5 }, { x: 200, y: 0, pressure: 0.5 }], { size: 8 });
    expect(at(shaped, 100)).toBeCloseTo(0.5, 5);
    expect(shaped[0].pressure).toBeCloseTo(0.15, 5);
  });

  it('does not taper dots and closed outlines unless asked', () => {
    expect(shapeInk([{ x: 5, y: 5 }], { size: 8 })).toEqual([{ x: 5, y: 5, pressure: 1 }]);
    const square = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }, { x: 0, y: 50 }, { x: 0, y: 0 }];
    expect(shapeInk(square, { size: 8 })).toHaveLength(5);
  });

  it('keeps corners where they are', () => {
    for (const path of [
      [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }],
      [{ x: 0, y: 0 }, { x: 160, y: 0 }, { x: 21, y: 80 }],
    ]) {
      const flat = flattenStroke(shapeInk(path, { size: 4 }), true);
      expect(Math.min(...flat.map((p) => Math.hypot(p.x - path[1].x, p.y - path[1].y)))).toBeLessThan(0.01);
      // The first leg stays straight right up to the corner.
      expect(flat.filter((p) => p.x > 2 && p.x < path[1].x - 2 && p.y < 1).every((p) => Math.abs(p.y) < 0.01)).toBe(true);
    }
  });

  it('stabilize smooths shaky points without moving the ends or rounding corners', () => {
    const shake = (i: number) => (i % 2 ? 1.5 : -1.5);
    const shaky = [
      ...Array.from({ length: 26 }, (_, i) => ({ x: i * 4, y: i === 0 || i === 25 ? 0 : shake(i) })),
      ...Array.from({ length: 25 }, (_, i) => ({ x: 100 + (i === 24 ? 0 : shake(i)), y: (i + 1) * 4 })),
    ];
    const smooth = shapeInk(shaky, { size: 6, stabilize: 60, taper: [0, 0] });
    expect(smooth).toHaveLength(shaky.length);
    expect(smooth[0]).toMatchObject({ x: 0, y: 0 });
    expect(smooth[smooth.length - 1]).toMatchObject({ x: 100, y: 100 });
    // The corner point stays, and the shake is mostly gone.
    expect(smooth[25]).toMatchObject({ x: shaky[25].x, y: shaky[25].y });
    const jitter = smooth.slice(4, 21).map((p) => Math.abs(p.y));
    expect(Math.max(...jitter)).toBeLessThan(0.5);
    expect(shapeInk(shaky, { size: 6, taper: [0, 0] }).map((p) => p.y)).toEqual(shaky.map((p) => p.y));
  });

  it('stabilize keeps a smooth curve from shrinking away', () => {
    const arc = Array.from({ length: 41 }, (_, i) => ({ x: 100 - 100 * Math.cos((Math.PI * i) / 40), y: 100 * Math.sin((Math.PI * i) / 40) }));
    const smooth = shapeInk(arc, { size: 6, stabilize: 100, taper: [0, 0] });
    expect(smooth[20].y).toBeGreaterThan(98);
  });
});

describe('the ink tool', () => {
  it('is black unless a colour is given, and leaves pen, pencil and brush as they were', () => {
    const [ink, red, pen] = toNativeStrokes(
      [
        { tool: 'ink', size: 4, points: line },
        { tool: 'ink', size: 4, color: '#ff0000', points: line },
        { tool: 'pen', size: 4, points: line },
      ],
      '#123456'
    );
    expect(ink).toMatchObject({ ink: true, color: '#000000', opacity: 1 });
    expect(ink.points.length).toBeGreaterThan(2);
    expect(red.color).toBe('#FF0000');
    expect(pen).toEqual({ color: '#123456', size: 4, opacity: 1, points: line.map((p) => ({ ...p, pressure: 1 })) });
  });

  it('refuses taper and stabilize on other tools', () => {
    for (const extra of [{ taper: [0, 0] }, { stabilize: 10 }]) {
      expect(() => toNativeStrokes([{ tool: 'pen', size: 4, points: line, ...extra }])).toThrow(/ink/);
    }
  });
});
