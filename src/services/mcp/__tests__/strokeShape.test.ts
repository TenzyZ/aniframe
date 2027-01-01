import { describe, expect, it } from 'vitest';
import { MCP_LIMITS } from '../mcpSchema';
import { shapeStroke } from '../strokeShape';

describe('shapeStroke', () => {
  it('tapers ends over first 12% and last 18% down to 0.35 on sparse 3+ point strokes without pressure', () => {
    const shaped = shapeStroke(
      [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 200, y: 0 },
      ],
      'brush'
    );

    // Resamples knots around 12% (x=24) and 82% (x=164) so taper sits in the right place.
    expect(shaped.length).toBeGreaterThanOrEqual(5);
    expect(shaped[0].pressure).toBeCloseTo(0.35, 3);
    expect(shaped[shaped.length - 1].pressure).toBeCloseTo(0.35, 3);

    const riseKnot = shaped.find((p) => Math.abs(p.x - 24) < 1);
    const mid = shaped.find((p) => Math.abs(p.x - 100) < 1);
    const fallKnot = shaped.find((p) => Math.abs(p.x - 164) < 1);
    expect(riseKnot?.pressure).toBeCloseTo(1, 3);
    expect(mid?.pressure).toBeCloseTo(1, 3);
    expect(fallKnot?.pressure).toBeCloseTo(1, 3);

    for (const p of shaped) {
      expect(p.pressure).toBeGreaterThanOrEqual(0.35);
      expect(p.pressure).toBeLessThanOrEqual(1);
    }
  });

  it('tapers pencil and pen alike down to 0.35', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 0 },
    ];
    const pencil = shapeStroke(pts, 'pencil');
    expect(pencil[0].pressure).toBeCloseTo(0.35, 3);
    expect(pencil[pencil.length - 1].pressure).toBeCloseTo(0.35, 3);

    const pen = shapeStroke(pts, 'pen');
    expect(pen[0].pressure).toBeCloseTo(0.35, 3);
    expect(pen[Math.floor(pen.length / 2)].pressure).toBeCloseTo(1, 3);
    expect(pen[pen.length - 1].pressure).toBeCloseTo(0.35, 3);
  });

  it('does not taper airbrush, eraser, closed outlines, short strokes, or dots', () => {
    const open = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 100, y: 0 },
    ];
    for (const tool of ['airbrush', 'eraser'] as const) {
      const res = shapeStroke(open, tool);
      expect(res).toHaveLength(3);
      expect(res.every((p) => p.pressure === 1)).toBe(true);
    }

    // Closed outline (first and last point equal or nearly equal).
    const loop = [
      { x: 100, y: 0 },
      { x: 0, y: 100 },
      { x: -100, y: 0 },
      { x: 0, y: -100 },
      { x: 101, y: 1 },
    ];
    const shapedLoop = shapeStroke(loop, 'brush');
    expect(shapedLoop).toHaveLength(loop.length);
    expect(shapedLoop.every((p) => p.pressure === 1)).toBe(true);

    // 2-point stroke and 3-point dot (zero length).
    const two = shapeStroke([{ x: 0, y: 0 }, { x: 100, y: 0 }], 'brush');
    expect(two.every((p) => p.pressure === 1)).toBe(true);

    const dot = shapeStroke([{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }], 'brush');
    expect(dot.every((p) => p.pressure === 1)).toBe(true);
  });

  it('preserves agent-supplied pressure values unchanged', () => {
    const pts = [
      { x: 0, y: 0, pressure: 0.2 },
      { x: 50, y: 0 },
      { x: 100, y: 0, pressure: 0.8 },
    ];
    const shaped = shapeStroke(pts, 'brush');
    expect(shaped).toEqual([
      { x: 0, y: 0, pressure: 0.2 },
      { x: 50, y: 0, pressure: 1 },
      { x: 100, y: 0, pressure: 0.8 },
    ]);
  });

  it('places inserted taper points along the curved arc on a 5-point semicircle and preserves sharp >70 deg corners', () => {
    const R = 100;
    const arc = [0, 45, 90, 135, 180].map((deg) => ({
      x: Math.cos((deg * Math.PI) / 180) * R,
      y: Math.sin((deg * Math.PI) / 180) * R,
    }));
    const shapedArc = shapeStroke(arc, 'brush');
    expect(shapedArc.length).toBeGreaterThanOrEqual(7);
    // The inserted start-taper point between 0 deg and 45 deg must bow outward onto the curve, not lie on the chord (r ~ 92.4).
    const startInserted = shapedArc[1];
    expect(Math.hypot(startInserted.x, startInserted.y)).toBeGreaterThan(94);

    // Sharp 90-degree L-shape (> 70 deg turn): inserted points stay strictly on the straight legs.
    const corner = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    const shapedCorner = shapeStroke(corner, 'brush');
    expect(shapedCorner[1].y).toBeCloseTo(0, 4);
    expect(shapedCorner[shapedCorner.length - 2].x).toBeCloseTo(100, 4);
  });

  it('stays within MCP_LIMITS.maxPointsTotal and tapers dense strokes smoothly without bloat', () => {
    const dense = Array.from({ length: 100 }, (_, i) => ({ x: i * 5, y: 0 }));
    const shapedDense = shapeStroke(dense, 'brush');
    expect(shapedDense.length).toBe(100);
    expect(shapedDense[0].pressure).toBeCloseTo(0.35, 3);
    expect(shapedDense[50].pressure).toBeCloseTo(1, 3);
    expect(shapedDense[99].pressure).toBeCloseTo(0.35, 3);

    const maxPts = Array.from({ length: MCP_LIMITS.maxPointsTotal }, (_, i) => ({
      x: i < 2 ? 0 : i === MCP_LIMITS.maxPointsTotal - 1 ? 1000 : 500,
      y: 0,
    }));
    const shapedMax = shapeStroke(maxPts, 'brush');
    expect(shapedMax.length).toBeLessThanOrEqual(MCP_LIMITS.maxPointsTotal);
  });
});
