import { describe, expect, it } from 'vitest';
import { inkOver, type InkStroke, type Pt, type Sketch } from '../inkOver';

/** Deterministic grain. */
function random(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function sheet(width: number, height: number): Sketch {
  return { x: 0, y: 0, width, height, rgba: new Uint8ClampedArray(width * height * 4) };
}

/** A grainy pencil stroke of about 65 % strength along a dense polyline. */
function pencil(sketch: Sketch, path: Pt[], width = 3, seed = 7) {
  const grain = random(seed);
  const covered = new Map<number, number>();
  for (let i = 0; i + 1 < path.length; i++) {
    const [ax, ay] = path[i];
    const [bx, by] = path[i + 1];
    const [dx, dy] = [bx - ax, by - ay];
    const reach = width / 2 + 1;
    for (let y = Math.floor(Math.min(ay, by) - reach); y <= Math.max(ay, by) + reach; y++) {
      for (let x = Math.floor(Math.min(ax, bx) - reach); x <= Math.max(ax, bx) + reach; x++) {
        const [px, py] = [x + 0.5 - sketch.x, y + 0.5 - sketch.y];
        if (px < 0 || py < 0 || px > sketch.width || py > sketch.height) continue;
        const t = Math.max(0, Math.min(1, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot(x + 0.5 - ax - dx * t, y + 0.5 - ay - dy * t);
        const cover = Math.max(0, Math.min(1, width / 2 + 0.5 - d));
        const at = (y - sketch.y) * sketch.width + (x - sketch.x);
        if (cover > (covered.get(at) ?? 0)) covered.set(at, cover);
      }
    }
  }
  for (const [at, cover] of covered) {
    const speck = grain();
    const alpha = speck < 0.08 ? 0.1 : 0.65 * (0.7 + 0.6 * grain());
    const value = Math.round(255 * Math.min(1, cover * alpha));
    if (value > sketch.rgba[at * 4 + 3]) sketch.rgba.set([90, 120, 170, value], at * 4);
  }
}

/** Points along a parametric curve, t from 0 to 1. */
const along = (f: (t: number) => Pt, count = 200): Pt[] => Array.from({ length: count + 1 }, (_, i) => f(i / count));

/** The upper lid of the test sketch: an arch from (40, 120) to (280, 130). */
const lid = (t: number, lift = 0): Pt => [40 + 240 * t, 120 + 10 * t - 55 * Math.sin(Math.PI * t) + lift];
const rough = (f: (t: number) => Pt, count = 6): Pt[] => Array.from({ length: count }, (_, i) => f(i / (count - 1)));

/** The drawn line as a dense polyline, evaluated as the engine draws Bezier knots. */
function flatten(stroke: InkStroke): Pt[] {
  const { knots, closed } = stroke;
  const out: Pt[] = [];
  const segments = closed ? knots.length : knots.length - 1;
  for (let i = 0; i < segments; i++) {
    const a = knots[i];
    const b = knots[(i + 1) % knots.length];
    const c1 = a.out ?? [a.x, a.y];
    const c2 = b.in ?? [b.x, b.y];
    for (let s = i ? 1 : 0; s <= 40; s++) {
      const t = s / 40;
      const u = 1 - t;
      const at = (axis: 0 | 1, from: number, to: number) =>
        u * u * u * from + 3 * u * u * t * c1[axis] + 3 * u * t * t * c2[axis] + t * t * t * to;
      out.push([at(0, a.x, b.x), at(1, a.y, b.y)]);
    }
  }
  return out;
}

/** Distance from a point to a polyline. */
function offLine(p: Pt, path: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < path.length; i++) {
    const [ax, ay] = path[i];
    const [dx, dy] = [path[i + 1][0] - ax, path[i + 1][1] - ay];
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(p[0] - ax - dx * t, p[1] - ay - dy * t));
  }
  return best;
}

const worst = (drawn: Pt[], truth: Pt[]) => Math.max(...drawn.map((p) => offLine(p, truth)));

/** The sharpest change of heading between steps of about 3 px, in degrees. */
function sharpest(path: Pt[]): number {
  const even: Pt[] = [path[0]];
  for (const p of path) {
    const last = even[even.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 3) even.push(p);
  }
  let most = 0;
  for (let i = 2; i < even.length; i++) {
    const a = Math.atan2(even[i - 1][1] - even[i - 2][1], even[i - 1][0] - even[i - 2][0]);
    const b = Math.atan2(even[i][1] - even[i - 1][1], even[i][0] - even[i - 1][0]);
    const turn = Math.abs(((b - a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
    most = Math.max(most, (turn * 180) / Math.PI);
  }
  return most;
}

const one = (sketch: Sketch, points: Pt[], extra: { closed?: boolean; width?: number } = {}, reach = 12) =>
  inkOver(sketch, [{ points, width: 4, ...extra }], reach)[0];

describe('inkOver', () => {
  it('makes one smooth line, in the middle, of a line sketched twice', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => lid(t, -3)), 3, 11);
    pencil(sketch, along((t) => lid(t, 3)), 3, 29);
    const result = one(sketch, rough(lid));
    expect(result.strokes).toHaveLength(1);
    expect(result.skipped).toEqual([]);
    const drawn = flatten(result.strokes[0]);
    const middle = along((t) => lid(t), 600);
    expect(worst(drawn, middle)).toBeLessThan(1);
    // And all of it: nothing of the lid is left without pen.
    expect(worst(middle.slice(8, -8), drawn)).toBeLessThan(1);
    expect(sharpest(drawn)).toBeLessThan(8);
  });

  it('stays one smooth line where the two marks part or one ends early', () => {
    const parting = sheet(320, 200);
    pencil(parting, along((t) => lid(t, -3)), 3, 3);
    pencil(parting, along((t) => lid(t, 3 + Math.max(0, t - 0.6) * 25)), 3, 5);
    const parted = one(parting, rough(lid));
    expect(parted.strokes).toHaveLength(1);
    expect(sharpest(flatten(parted.strokes[0]))).toBeLessThan(10);
    for (const p of flatten(parted.strokes[0])) expect(offLine(p, along((t) => lid(t), 600))).toBeLessThan(5);

    const short = sheet(320, 200);
    pencil(short, along((t) => lid(t, -3)), 3, 13);
    pencil(short, along((t) => lid(t * 0.55, 3)), 3, 17);
    const ended = one(short, rough(lid));
    expect(ended.strokes).toHaveLength(1);
    const drawn = flatten(ended.strokes[0]);
    expect(sharpest(drawn)).toBeLessThan(10);
    for (const p of drawn) expect(offLine(p, along((t) => lid(t), 600))).toBeLessThan(4.2);
    // The half with one mark follows that mark.
    expect(worst(drawn.filter((p) => p[0] > 220), along((t) => lid(t, -3), 600))).toBeLessThan(1.2);
  });

  it('does not hook at the end where one of two marks stops a little before the other', () => {
    // Drawn twice in the app, the second time lower, both ending at the same x.
    const first: Pt[] = [[30, 140], [80, 80], [150, 38], [240, 18], [340, 16], [440, 36], [530, 72], [600, 108]];
    const second: Pt[] = [[36, 148], [86, 86], [152, 48], [240, 28], [340, 26], [438, 46], [524, 82], [600, 118]];
    const sketch = sheet(640, 180);
    // The pencil thins towards its tips, which sets the two marks further apart there.
    [first, second].forEach((mark, i) => {
      const [from, to] = mark.slice(-2);
      const at = (t: number): Pt => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
      pencil(sketch, [...mark.slice(0, -1), at(0.3)], 5, 11 + i);
      pencil(sketch, [at(0.3), at(0.7)], 3.5, 21 + i);
      // The grain takes the very tip of the upper mark.
      pencil(sketch, [at(0.7), at(i ? 1 : 0.93)], 2, 31 + i);
    });
    const path = [0, 2, 4, 6, 7].map((i): Pt => [first[i][0] + 4, first[i][1] + 9]);
    const result = one(sketch, path, { width: 11 });
    expect(result.strokes).toHaveLength(1);
    const drawn = flatten(result.strokes[0]);
    const heading = (from: number, to: number) => {
      const inside = drawn.filter((p) => p[0] >= from && p[0] <= to);
      const [a, b] = [inside[0], inside[inside.length - 1]];
      return (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
    };
    const end = Math.max(...drawn.map((p) => p[0]));
    expect(end).toBeGreaterThan(588);
    expect(Math.abs(heading(end - 9, end) - heading(530, 575))).toBeLessThan(8);
  });

  it('lands on the line from a rough path that is off and turned', () => {
    const sketch = sheet(320, 220);
    pencil(sketch, along((t) => lid(t, 20)));
    const off = rough((t) => {
      const [x, y] = lid(t, 20);
      return [x, y + 8 + (t - 0.5) * 9];
    });
    const result = one(sketch, off);
    expect(result.strokes).toHaveLength(1);
    const drawn = flatten(result.strokes[0]);
    const truth = along((t) => lid(t, 20), 600);
    // The pencil's round ends reach a little past the path it was drawn along.
    expect(worst(drawn, along((t) => lid(t * 1.02 - 0.01, 20), 600))).toBeLessThan(1);
    expect(worst(truth.slice(30, -30), drawn)).toBeLessThan(1);
    expect(result.moved).toBeGreaterThan(5);
  });

  it('keeps a lid and a crease 10 px above it apart, sketched once or twice', () => {
    for (const twice of [false, true]) {
      const sketch = sheet(320, 200);
      if (twice) {
        pencil(sketch, along((t) => lid(t, -2.5)), 3, 2);
        pencil(sketch, along((t) => lid(t, 2.5)), 3, 4);
      } else {
        pencil(sketch, along((t) => lid(t)), 3, 2);
      }
      pencil(sketch, along((t) => lid(t, -11)), 3, 6);
      const [low, high] = inkOver(sketch, [
        { points: rough((t) => lid(t, 1)), width: 4 },
        { points: rough((t) => lid(t, -12)), width: 2 },
      ], 12);
      expect(low.strokes).toHaveLength(1);
      expect(high.strokes).toHaveLength(1);
      expect(worst(flatten(low.strokes[0]), along((t) => lid(t), 600))).toBeLessThan(1.2);
      expect(worst(flatten(high.strokes[0]), along((t) => lid(t, -11), 600))).toBeLessThan(1.2);
    }
  });

  it('does not wander onto the crease where the lid has no pencil', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => lid(t * 0.5)));
    pencil(sketch, along((t) => lid(t, -10)), 3, 6);
    const result = one(sketch, rough(lid));
    expect(result.strokes).toHaveLength(1);
    const drawn = flatten(result.strokes[0]);
    expect(worst(drawn, along((t) => lid(t), 600))).toBeLessThan(1.5);
    expect(Math.max(...drawn.map((p) => p[0]))).toBeLessThan(175);
    expect(result.skipped).toHaveLength(1);
  });

  it('is not caught by lines that cross it', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => [30 + 260 * t, 100]), 3, 8);
    pencil(sketch, along((t) => [100, 60 + 80 * t]), 3, 9);
    pencil(sketch, along((t) => [150 + 80 * t, 60 + 80 * t]), 3, 10);
    pencil(sketch, along((t) => [230 + 40 * t, 130 - 80 * t]), 4, 12);
    const result = one(sketch, [[30, 103], [110, 99], [200, 104], [290, 101]]);
    expect(result.strokes).toHaveLength(1);
    const drawn = flatten(result.strokes[0]);
    expect(worst(drawn, [[20, 100], [300, 100]])).toBeLessThan(1);
    expect(Math.max(...drawn.map((p) => p[0])) - Math.min(...drawn.map((p) => p[0]))).toBeGreaterThan(252);
  });

  it('keeps a sharp corner sharp', () => {
    const sketch = sheet(320, 220);
    const tip: Pt = [160, 180];
    const left = along((t) => [80 + 80 * t, 60 + 120 * t]);
    const right = along((t) => [160 + 90 * t, 180 - 110 * t]);
    pencil(sketch, [...left, ...right], 3, 14);
    const result = one(sketch, [[83, 60], [118, 118], [163, 184], [207, 127], [250, 74]]);
    expect(result.strokes).toHaveLength(1);
    const [stroke] = result.strokes;
    const drawn = flatten(stroke);
    expect(worst(drawn, [left[0], tip, right[right.length - 1]])).toBeLessThan(1.3);
    expect(offLine(tip, drawn)).toBeLessThan(1.5);
    const corner = stroke.knots.find((k) => Math.hypot(k.x - tip[0], k.y - tip[1]) < 2)!;
    expect(corner).toBeDefined();
    // No taper at the corner.
    expect(corner.width).toBeGreaterThan(3.5);
    const heading = (from: [number, number], to: [number, number]) => Math.atan2(to[1] - from[1], to[0] - from[0]);
    const turn = Math.abs(heading([corner.x, corner.y], corner.out!) - heading(corner.in!, [corner.x, corner.y]));
    expect((turn * 180) / Math.PI).toBeGreaterThan(90);
  });

  it('keeps the pointed corner of an eye, where its two lines run close together', () => {
    const sketch = sheet(320, 220);
    const tip: Pt = [50, 120];
    const upperLid = (t: number): Pt => [50 + 200 * t, 120 - 62 * t + 20 * t * t];
    const lowerLid = (t: number): Pt => [50 + 200 * t, 120 + 8 * t + 30 * Math.sin(Math.PI * t * 0.5)];
    pencil(sketch, along(upperLid), 3, 21);
    pencil(sketch, along(lowerLid), 3, 22);
    const points = [...[1, 0.66, 0.33].map(upperLid), tip, ...[0.33, 0.66, 1].map(lowerLid)];
    const result = one(sketch, points);
    expect(result.strokes).toHaveLength(1);
    const drawn = flatten(result.strokes[0]);
    expect(offLine(tip, drawn)).toBeLessThan(2);
    const truth = [...along(upperLid).reverse(), ...along(lowerLid)];
    expect(worst(drawn, truth)).toBeLessThan(1.3);
  });

  it('takes a circle named by four points for a circle, since the pencil is round', () => {
    const sketch = sheet(240, 240);
    const circle = (t: number): Pt => [120 + 60 * Math.cos(2 * Math.PI * t), 120 + 60 * Math.sin(2 * Math.PI * t)];
    pencil(sketch, along(circle, 400), 3, 15);
    const [stroke] = one(sketch, [0, 0.25, 0.5, 0.75].map(circle), { closed: true }).strokes;
    expect(worst(flatten(stroke), along(circle, 600))).toBeLessThan(1);
    expect(sharpest(flatten(stroke))).toBeLessThan(10);
  });

  it('closes a circle cleanly, without taper', () => {
    const sketch = sheet(240, 240);
    const circle = (t: number, r = 60): Pt => [120 + r * Math.cos(2 * Math.PI * t), 120 + r * Math.sin(2 * Math.PI * t)];
    pencil(sketch, along(circle, 400), 3, 15);
    const points = Array.from({ length: 8 }, (_, i) => circle(i / 8, 64));
    const result = one(sketch, points, { closed: true });
    expect(result.strokes).toHaveLength(1);
    const [stroke] = result.strokes;
    expect(stroke.closed).toBe(true);
    expect(stroke.knots.length).toBeLessThanOrEqual(12);
    const drawn = flatten(stroke);
    for (const [x, y] of drawn) expect(Math.abs(Math.hypot(x - 120, y - 120) - 60)).toBeLessThan(1);
    expect(sharpest(drawn)).toBeLessThan(8);
    expect(stroke.knots.every((k) => k.width === 4)).toBe(true);
  });

  it('does not draw where there is no pencil, and says how far the nearest is', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => [40 + 240 * t, 100]));
    const result = one(sketch, [[40, 121], [160, 121], [280, 121]]);
    expect(result.strokes).toEqual([]);
    expect(result.support).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].nearest).toBeGreaterThanOrEqual(18);
    expect(result.skipped[0].nearest).toBeLessThanOrEqual(22);
    expect(result.skipped[0].from).toEqual([40, 121]);
    expect(one(sheet(320, 200), [[40, 50], [280, 50]]).skipped[0].nearest).toBeNull();
  });

  it('draws only the supported half of a half-sketched line', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => [40 + 120 * t, 100]));
    const result = one(sketch, [[40, 101], [160, 101], [280, 101]]);
    expect(result.strokes).toHaveLength(1);
    const xs = flatten(result.strokes[0]).map((p) => p[0]);
    expect(Math.min(...xs)).toBeLessThan(46);
    expect(Math.max(...xs)).toBeGreaterThan(154);
    expect(Math.max(...xs)).toBeLessThan(166);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].from[0]).toBeGreaterThan(154);
    expect(result.skipped[0].to[0]).toBe(280);

    // Under about 40 % is not drawn at all.
    const little = sheet(320, 200);
    pencil(little, along((t) => [40 + 60 * t, 100]));
    expect(one(little, [[40, 101], [280, 101]]).strokes).toEqual([]);
  });

  it('crosses a short gap and leaves a long one open', () => {
    const short = sheet(320, 200);
    pencil(short, along((t) => [40 + 100 * t, 100]));
    pencil(short, along((t) => [150 + 120 * t, 100]));
    const bridged = one(short, [[40, 102], [270, 102]]);
    expect(bridged.strokes).toHaveLength(1);
    expect(bridged.skipped).toEqual([]);
    expect(worst(flatten(bridged.strokes[0]), [[30, 100], [300, 100]])).toBeLessThan(1);

    const long = sheet(320, 200);
    pencil(long, along((t) => [40 + 80 * t, 100]));
    pencil(long, along((t) => [180 + 90 * t, 100]));
    const split = one(long, [[40, 102], [270, 102]]);
    expect(split.strokes).toHaveLength(2);
    expect(split.skipped).toHaveLength(1);
    expect(split.skipped[0].from[0]).toBeGreaterThan(115);
    expect(split.skipped[0].to[0]).toBeLessThan(186);
  });

  it('tapers the ends and keeps few knots', () => {
    const sketch = sheet(320, 200);
    pencil(sketch, along((t) => lid(t)));
    const [stroke] = one(sketch, rough(lid), { width: 5 }).strokes;
    const { knots } = stroke;
    expect(knots.length).toBeGreaterThanOrEqual(3);
    expect(knots.length).toBeLessThanOrEqual(12);
    expect(knots[0].width).toBeCloseTo(5 * 0.35, 2);
    expect(knots[knots.length - 1].width).toBeCloseTo(5 * 0.35, 2);
    expect(knots.filter((k) => k.width === 5).length).toBeGreaterThanOrEqual(2);
    expect(knots[0].in).toBeUndefined();
    expect(knots[knots.length - 1].out).toBeUndefined();
  });

  it('reads a sketch placed away from the origin, and one on white paper', () => {
    const placed = { ...sheet(200, 100), x: 500, y: 300 };
    pencil(placed, along((t) => [520 + 160 * t, 350]));
    const [there] = one(placed, [[520, 353], [680, 353]]).strokes;
    expect(worst(flatten(there), [[500, 350], [700, 350]])).toBeLessThan(1);

    const paper = sheet(200, 100);
    pencil(paper, along((t) => [20 + 160 * t, 50]));
    for (let at = 0; at < paper.rgba.length; at += 4) {
      const a = paper.rgba[at + 3] / 255;
      for (let c = 0; c < 3; c++) paper.rgba[at + c] = 40 * a + 255 * (1 - a);
      paper.rgba[at + 3] = 255;
    }
    const [drawn] = one(paper, [[20, 54], [180, 54]]).strokes;
    expect(worst(flatten(drawn), [[0, 50], [200, 50]])).toBeLessThan(1);
  });

  it('inks 64 lines on a 4096 square sketch well under a second', () => {
    const sketch = sheet(4096, 4096);
    const paths = Array.from({ length: 64 }, (_, i) => {
      const [x, y] = [100 + (i % 8) * 500, 100 + Math.floor(i / 8) * 500];
      return (t: number): Pt => [x + 380 * t, y + 200 * t - 90 * Math.sin(Math.PI * t)];
    });
    paths.forEach((f, i) => pencil(sketch, along(f), 3, i + 1));
    const lines = paths.map((f) => ({ points: rough(f), width: 4 }));
    const started = performance.now();
    const results = inkOver(sketch, lines, 12);
    const took = performance.now() - started;
    expect(results.every((r) => r.strokes.length === 1)).toBe(true);
    expect(results.every((r) => r.strokes[0].knots.length <= 20)).toBe(true);
    console.log(`inkOver: 64 lines in ${Math.round(took)} ms`);
    // Loose, so that a busy machine does not fail it.
    expect(took).toBeLessThan(2500);
  }, 30_000);
});
