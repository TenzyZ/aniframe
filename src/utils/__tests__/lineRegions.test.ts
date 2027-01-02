import { describe, expect, it } from 'vitest';
import {
  fillLineRegions,
  findLineRegions,
  fingerprintSketch,
  renderRegionMap,
  type SketchSource,
} from '../lineRegions';
import { findLineRegionsAsync } from '../lineRegionsAsync';

function blank(width: number, height: number, fill?: [number, number, number, number]): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (fill) {
    for (let i = 0; i < rgba.length; i += 4) rgba.set(fill, i);
  }
  return rgba;
}

function setPx(rgba: Uint8ClampedArray, width: number, height: number, x: number, y: number, color: [number, number, number, number]) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  rgba.set(color, (y * width + x) * 4);
}

function drawRect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  thick = 1,
  color: [number, number, number, number] = [0, 0, 0, 255]
) {
  for (let t = 0; t < thick; t++) {
    for (let x = x0; x < x0 + w; x++) {
      setPx(rgba, width, height, x, y0 + t, color);
      setPx(rgba, width, height, x, y0 + h - 1 - t, color);
    }
    for (let y = y0; y < y0 + h; y++) {
      setPx(rgba, width, height, x0 + t, y, color);
      setPx(rgba, width, height, x0 + w - 1 - t, y, color);
    }
  }
}

function drawCircle(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  r: number,
  thick = 1,
  color: [number, number, number, number] = [0, 0, 0, 255]
) {
  if (thick <= 1) {
    // 1 px Bresenham / midpoint circle (8-connected diagonals).
    let x = r;
    let y = 0;
    let err = 1 - r;
    while (x >= y) {
      setPx(rgba, width, height, cx + x, cy + y, color);
      setPx(rgba, width, height, cx + y, cy + x, color);
      setPx(rgba, width, height, cx - y, cy + x, color);
      setPx(rgba, width, height, cx - x, cy + y, color);
      setPx(rgba, width, height, cx - x, cy - y, color);
      setPx(rgba, width, height, cx - y, cy - x, color);
      setPx(rgba, width, height, cx + y, cy - x, color);
      setPx(rgba, width, height, cx + x, cy - y, color);
      y++;
      if (err < 0) err += 2 * y + 1;
      else {
        x--;
        err += 2 * (y - x + 1);
      }
    }
    return;
  }
  const inner = r - thick / 2;
  const outer = r + thick / 2;
  for (let y = Math.floor(cy - outer - 1); y <= Math.ceil(cy + outer + 1); y++) {
    for (let x = Math.floor(cx - outer - 1); x <= Math.ceil(cx + outer + 1); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= inner && d <= outer) setPx(rgba, width, height, x, y, color);
    }
  }
}

function sourceOf(rgba: Uint8ClampedArray, width: number, height: number): SketchSource {
  return { x: 0, y: 0, width, height, rgba };
}

describe('findLineRegions', () => {
  it('finds nested circles with the ring inner point strictly inside the ring and background last', () => {
    const w = 160;
    const h = 160;
    const rgba = blank(w, h);
    drawCircle(rgba, w, h, 80, 80, 60, 2);
    drawCircle(rgba, w, h, 80, 80, 25, 2);

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 2, minArea: 20 });
    expect(result.areas).toHaveLength(3);
    expect(result.omitted).toBe(0);

    // Background touches canvas edge and is listed last.
    const bg = result.areas[result.areas.length - 1];
    expect(bg.background).toBe(true);
    expect(result.areas[0].background).toBeUndefined();
    expect(result.areas[1].background).toBeUndefined();

    // Interior areas sorted largest first: outer ring is larger than inner disk.
    expect(result.areas[0].share).toBeGreaterThan(result.areas[1].share);

    const ring = result.areas[0];
    const disk = result.areas[1];
    // Ring centroid would be (80, 80) which is inside the inner disk! Deepest point must lie inside the ring.
    expect(result.labels[ring.y * w + ring.x]).toBe(ring.id);
    const ringDistFromCenter = Math.hypot(ring.x - 80, ring.y - 80);
    expect(ringDistFromCenter).toBeGreaterThan(28);
    expect(ringDistFromCenter).toBeLessThan(57);

    // Inner disk deepest point sits near the center (80, 80).
    expect(result.labels[disk.y * w + disk.x]).toBe(disk.id);
    expect(Math.hypot(disk.x - 80, disk.y - 80)).toBeLessThan(4);
  });

  it('separates touching areas sharing a single wall and sorts largest first', () => {
    const w = 140;
    const h = 100;
    const rgba = blank(w, h);
    drawRect(rgba, w, h, 10, 10, 40, 80, 2);
    drawRect(rgba, w, h, 49, 10, 80, 80, 2);

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 2, minArea: 10 });
    expect(result.areas).toHaveLength(3);
    expect(result.areas[0].x).toBeGreaterThan(50);
    expect(result.areas[1].x).toBeLessThan(50);
    expect(result.areas[0].share).toBeGreaterThan(result.areas[1].share);
    expect(result.areas[2].background).toBe(true);
  });

  it('closes gaps up to closeGap and leaves larger gaps open', () => {
    const w = 120;
    const h = 120;
    const makeWithGap = (gap: number) => {
      const rgba = blank(w, h);
      drawRect(rgba, w, h, 20, 20, 80, 80, 2);
      // Erase a gap of `gap` pixels along the top wall.
      for (let x = 55; x < 55 + gap; x++) {
        setPx(rgba, w, h, x, 20, [0, 0, 0, 0]);
        setPx(rgba, w, h, x, 21, [0, 0, 0, 0]);
      }
      return rgba;
    };

    const closed4 = findLineRegions(sourceOf(makeWithGap(4), w, h), w, h, { closeGap: 4, minArea: 20 });
    expect(closed4.areas).toHaveLength(2);
    expect(closed4.areas[0].background).toBeUndefined();
    expect(closed4.areas[1].background).toBe(true);

    const open5 = findLineRegions(sourceOf(makeWithGap(5), w, h), w, h, { closeGap: 4, minArea: 20 });
    expect(open5.areas).toHaveLength(1);
    expect(open5.areas[0].background).toBe(true);

    // Odd closeGap = 3 closes a 3 px gap and leaves a 4 px gap open.
    const closed3 = findLineRegions(sourceOf(makeWithGap(3), w, h), w, h, { closeGap: 3, minArea: 20 });
    expect(closed3.areas).toHaveLength(2);
    const open4 = findLineRegions(sourceOf(makeWithGap(4), w, h), w, h, { closeGap: 3, minArea: 20 });
    expect(open4.areas).toHaveLength(1);
  });

  it('works on a scan with opaque white or off-white paper', () => {
    const w = 120;
    const h = 120;
    const rgba = blank(w, h, [246, 242, 234, 255]);
    drawRect(rgba, w, h, 20, 20, 80, 80, 2, [45, 42, 40, 255]);

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 4, minArea: 20 });
    expect(result.areas).toHaveLength(2);
    expect(result.areas[0].background).toBeUndefined();
    expect(result.areas[1].background).toBe(true);
    expect(result.labels[60 * w + 60]).toBe(result.areas[0].id);
  });

  it('places the inner point inside a C-shaped area whose centroid lies outside it', () => {
    const w = 140;
    const h = 140;
    const rgba = blank(w, h);
    // Draw a closed C-shape polygon (two concentric arcs joined at top-right and bottom-right).
    const cx = 70;
    const cy = 70;
    const rOuter = 55;
    const rInner = 35;
    const insideC = (x: number, y: number) => {
      const dx = x - cx;
      const dy = y - cy;
      const r = Math.hypot(dx, dy);
      if (r < rInner || r > rOuter) return false;
      const angle = Math.atan2(dy, dx);
      // Open mouth on the right (-45 deg to +45 deg).
      return Math.abs(angle) > Math.PI / 4;
    };
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        if (!insideC(x, y)) continue;
        if (!insideC(x - 1, y) || !insideC(x + 1, y) || !insideC(x, y - 1) || !insideC(x, y + 1)) {
          setPx(rgba, w, h, x, y, [0, 0, 0, 255]);
        }
      }
    }

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 0, minArea: 20 });
    expect(result.areas).toHaveLength(2);
    const cArea = result.areas[0];
    // Centroid of this C-shape lies in the hollow center / mouth; inner point must be strictly inside the C body.
    expect(result.labels[cArea.y * w + cArea.x]).toBe(cArea.id);
    expect(insideC(cArea.x, cArea.y)).toBe(true);
  });

  it('handles 1 px lines including 1 px Bresenham circles without leaking', () => {
    const w = 120;
    const h = 120;
    const rgba = blank(w, h);
    drawCircle(rgba, w, h, 60, 60, 40, 1);

    for (const closeGap of [0, 4]) {
      const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap, minArea: 20 });
      expect(result.areas).toHaveLength(2);
      expect(result.labels[60 * w + 60]).toBe(result.areas[0].id);
      expect(result.areas[1].background).toBe(true);
    }
  });

  it('caps at 200 areas, sorted largest first, and reports how many smaller ones were omitted', () => {
    // 15x15 = 225 closed cells + 1 background = 226 total areas.
    const cols = 15;
    const rows = 15;
    const cell = 12;
    const pad = 4;
    const w = cols * cell + pad * 2 + 1;
    const h = rows * cell + pad * 2 + 1;
    const rgba = blank(w, h);
    for (let r = 0; r <= rows; r++) {
      const y = pad + r * cell;
      for (let x = pad; x <= pad + cols * cell; x++) setPx(rgba, w, h, x, y, [0, 0, 0, 255]);
    }
    for (let c = 0; c <= cols; c++) {
      const x = pad + c * cell;
      for (let y = pad; y <= pad + rows * cell; y++) setPx(rgba, w, h, x, y, [0, 0, 0, 255]);
    }

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 0, minArea: 10 });
    expect(result.areas).toHaveLength(200);
    expect(result.areas[199].background).toBe(true);
    expect(result.omitted).toBe(225 - 199);
    // All kept interior areas have sequential IDs 1..199, background is 200.
    expect(result.areas[0].id).toBe(1);
    expect(result.areas[199].id).toBe(200);
  });

  it('handles areas touching the canvas edge and lists background last', () => {
    const w = 120;
    const h = 100;
    const rgba = blank(w, h);
    // Draw a U-shape resting against the bottom canvas edge (like a character torso cropped at bottom).
    for (let y = 50; y < h; y++) {
      setPx(rgba, w, h, 30, y, [0, 0, 0, 255]);
      setPx(rgba, w, h, 90, y, [0, 0, 0, 255]);
    }
    for (let x = 30; x <= 90; x++) setPx(rgba, w, h, x, 50, [0, 0, 0, 255]);

    const result = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 2, minArea: 20 });
    expect(result.areas).toHaveLength(2);
    // The U-shape touching bottom edge is area 1; the larger surrounding sky is background (last).
    expect(result.areas[0].background).toBeUndefined();
    expect(result.areas[1].background).toBe(true);
    expect(result.labels[75 * w + 60]).toBe(result.areas[0].id);
    expect(result.labels[10 * w + 10]).toBe(result.areas[1].id);
  });
});

describe('fillLineRegions', () => {
  it('grows under ink by expand with a soft edge only under ink and never crosses into a neighbour', () => {
    const w = 60;
    const h = 40;
    const rgba = blank(w, h);
    // Left box (x=4..25) and right box (x=25..55) separated by a 1 px wall at x=25.
    drawRect(rgba, w, h, 4, 4, 22, 32, 1);
    drawRect(rgba, w, h, 25, 4, 30, 32, 1);

    const regions = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 0, minArea: 10 });
    const leftId = regions.labels[20 * w + 12];
    const rightId = regions.labels[20 * w + 40];
    expect(leftId).toBeGreaterThan(0);
    expect(rightId).toBeGreaterThan(0);
    expect(leftId).not.toBe(rightId);

    // Pre-existing paint in the right box that must stay untouched.
    const existing = blank(w, h);
    setPx(existing, w, h, 40, 20, [10, 20, 30, 255]);

    // Fill ONLY the left box with huge expand=8: must never cross the 1 px wall at x=25 into x=26!
    const filled = fillLineRegions(
      regions,
      { x: 0, y: 0, width: w, height: h, rgba: existing },
      [{ area: leftId, color: [220, 40, 40] }],
      { expand: 8, opacity: 1 }
    );
    expect(filled).not.toBeNull();
    const px = (x: number, y: number) => {
      const i = ((y - filled!.rect.y) * filled!.rect.width + (x - filled!.rect.x)) * 4;
      if (x < filled!.rect.x || y < filled!.rect.y || x >= filled!.rect.x + filled!.rect.width || y >= filled!.rect.y + filled!.rect.height) {
        const j = (y * w + x) * 4;
        return [existing[j], existing[j + 1], existing[j + 2], existing[j + 3]];
      }
      return [filled!.rgba[i], filled!.rgba[i + 1], filled!.rgba[i + 2], filled!.rgba[i + 3]];
    };

    // Inside left box: solid flat red.
    expect(px(12, 20)).toEqual([220, 40, 40, 255]);
    // On the 1 px ink wall at x=25: expanded under ink, non-zero alpha.
    expect(px(25, 20)[3]).toBeGreaterThan(0);
    // Immediately across the wall in the right box (x=26): MUST BE COMPLETELY UNTOUCHED (alpha 0)!
    expect(px(26, 20)).toEqual([0, 0, 0, 0]);
    // Existing paint in the right box preserved!
    expect(px(40, 20)).toEqual([10, 20, 30, 255]);
  });

  it('produces a soft edge under thick ink and stops at the ink centerline', () => {
    const w = 60;
    const h = 40;
    const rgba = blank(w, h);
    // Two boxes separated by a 4 px thick ink wall at x=24..27.
    drawRect(rgba, w, h, 4, 4, 24, 32, 4);
    drawRect(rgba, w, h, 24, 4, 32, 32, 4);

    const alphaAt = (filled: NonNullable<ReturnType<typeof fillLineRegions>>, x: number, y: number) => {
      if (
        x < filled.rect.x ||
        y < filled.rect.y ||
        x >= filled.rect.x + filled.rect.width ||
        y >= filled.rect.y + filled.rect.height
      ) {
        return 0;
      }
      return filled.rgba[((y - filled.rect.y) * filled.rect.width + (x - filled.rect.x)) * 4 + 3];
    };

    const regions = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 0, minArea: 10 });
    const leftId = regions.labels[20 * w + 14];
    const filled = fillLineRegions(regions, null, [{ area: leftId, color: [50, 120, 240] }], { expand: 2, opacity: 1 })!;

    // Interior x=23 is solid (255).
    expect(alphaAt(filled, 23, 20)).toBe(255);
    // dist=1 under ink (x=24) is solid (255), dist=2 outer edge under ink (x=25) is soft (0 < alpha < 255).
    expect(alphaAt(filled, 24, 20)).toBe(255);
    expect(alphaAt(filled, 25, 20)).toBeGreaterThan(0);
    expect(alphaAt(filled, 25, 20)).toBeLessThan(255);
    // Past expand (x=26, x=27) and right box (x=28) are untouched (0).
    expect(alphaAt(filled, 26, 20)).toBe(0);
    expect(alphaAt(filled, 28, 20)).toBe(0);

    // Even with expand=6 across the 4 px wall (x=24..27), fill stops at the centerline (x=25) and never enters x=26..28.
    const wide = fillLineRegions(regions, null, [{ area: leftId, color: [50, 120, 240] }], { expand: 6, opacity: 1 })!;
    expect(alphaAt(wide, 24, 20)).toBe(255);
    expect(alphaAt(wide, 25, 20)).toBe(255);
    expect(alphaAt(wide, 26, 20)).toBe(0);
    expect(alphaAt(wide, 27, 20)).toBe(0);
    expect(alphaAt(wide, 28, 20)).toBe(0);
  });
});

describe('renderRegionMap & fingerprintSketch', () => {
  it('renders a tinted preview scaled to at most 1024 with dark digits and a light edge at each inner point', () => {
    const w = 1600;
    const h = 800;
    const rgba = blank(w, h);
    drawRect(rgba, w, h, 100, 100, 600, 600, 3);
    const regions = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 4, minArea: 50 });
    const map = renderRegionMap(regions, 1024);

    expect(Math.max(map.width, map.height)).toBe(1024);
    expect(map.width).toBe(1024);
    expect(map.height).toBe(512);

    // Check around area 1's mapped inner point for both dark glyph pixels and bright white halo pixels.
    const a1 = regions.areas[0];
    const cx = Math.round(((a1.x + 0.5) * map.width) / w);
    const cy = Math.round(((a1.y + 0.5) * map.height) / h);
    let dark = 0;
    let light = 0;
    for (let y = cy - 12; y <= cy + 12; y++) {
      for (let x = cx - 12; x <= cx + 12; x++) {
        const i = (y * map.width + x) * 4;
        const r = map.rgba[i];
        const g = map.rgba[i + 1];
        const b = map.rgba[i + 2];
        if (r < 40 && g < 40 && b < 40) dark++;
        if (r > 245 && g > 245 && b > 245) light++;
      }
    }
    expect(dark).toBeGreaterThan(5);
    expect(light).toBeGreaterThan(5);
  });

  it('fingerprints sketch pixels and detects a single pixel change', () => {
    const w = 32;
    const h = 32;
    const rgba = blank(w, h);
    drawRect(rgba, w, h, 4, 4, 20, 20, 1);
    const fp1 = fingerprintSketch(sourceOf(rgba, w, h), w, h);
    const fp2 = fingerprintSketch(sourceOf(rgba, w, h), w, h);
    expect(fp1).toBe(fp2);

    const copy = new Uint8ClampedArray(rgba);
    copy[0] = 1;
    const fp3 = fingerprintSketch(sourceOf(copy, w, h), w, h);
    expect(fp3).not.toBe(fp1);
  });

  it('processes a 2480x3508 page in under 2 seconds', () => {
    const w = 2480;
    const h = 3508;
    const rgba = blank(w, h);
    // Draw a realistic comic-page grid of panels and character shapes.
    drawRect(rgba, w, h, 120, 120, 2240, 3268, 4);
    drawRect(rgba, w, h, 120, 120, 1100, 1600, 4);
    drawRect(rgba, w, h, 1260, 120, 1100, 1600, 4);
    drawCircle(rgba, w, h, 670, 900, 320, 3);
    drawCircle(rgba, w, h, 670, 900, 140, 3);
    drawCircle(rgba, w, h, 1800, 2500, 420, 3);

    const t0 = performance.now();
    const regions = findLineRegions(sourceOf(rgba, w, h), w, h, { closeGap: 4 });
    const map = renderRegionMap(regions, 1024);
    const elapsedMs = performance.now() - t0;

    expect(regions.areas.length).toBeGreaterThanOrEqual(6);
    expect(Math.max(map.width, map.height)).toBe(1024);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('findLineRegionsAsync falls back synchronously when Worker is unavailable', async () => {
    const w = 64;
    const h = 64;
    const rgba = blank(w, h);
    drawRect(rgba, w, h, 10, 10, 44, 44, 2);
    const out = await findLineRegionsAsync(sourceOf(rgba, w, h), w, h, { closeGap: 2, minArea: 10 }, 512);
    expect(out.result.areas).toHaveLength(2);
    expect(out.preview.width).toBe(64);
    expect(out.preview.height).toBe(64);
  });

  it('gives every pixel of an area the same number, up to its line, when gaps are closed', () => {
    const size = 240;
    const rgba = blank(size, size);
    drawCircle(rgba, size, size, 120, 120, 100, 5);
    for (const cx of [80, 160]) drawCircle(rgba, size, size, cx, 110, 22, 4);
    const r = findLineRegions({ x: 0, y: 0, width: size, height: size, rgba }, size, size, { closeGap: 6 });
    for (const cx of [80, 160]) {
      const own = r.labels[110 * size + cx];
      const seen = new Set<number>();
      for (let y = 88; y <= 132; y++) {
        for (let x = cx - 22; x <= cx + 22; x++) {
          const p = y * size + x;
          if (Math.hypot(x - cx, y - 110) < 19 && r.ink[p] === 0) seen.add(r.labels[p]);
        }
      }
      expect([...seen]).toEqual([own]);
    }
  });

  it('leaves no paper showing under a grainy, see-through line between two filled areas', () => {
    const size = 80;
    const rgba = blank(size, size);
    const pencil: [number, number, number, number] = [50, 50, 50, 130];
    drawRect(rgba, size, size, 5, 5, 70, 70, 5, pencil);
    for (let y = 5; y < 75; y++) for (let x = 38; x < 43; x++) setPx(rgba, size, size, x, y, pencil);
    // Paper grain: holes in the middle of the line.
    for (let y = 12; y < 70; y += 6) for (const dy of [0, 1]) setPx(rgba, size, size, 40, y + dy, [0, 0, 0, 0]);
    const r = findLineRegions({ x: 0, y: 0, width: size, height: size, rgba }, size, size, { closeGap: 2, minArea: 100 });
    const inside = r.areas.filter((a) => !a.background);
    expect(inside).toHaveLength(2);
    const filled = fillLineRegions(r, null, inside.map((a) => ({ area: a.id, color: [200, 80, 40] as [number, number, number] })))!;
    for (let y = 12; y < 68; y++) {
      for (let x = 12; x < 68; x++) {
        expect(filled.rgba[((y - filled.rect.y) * filled.rect.width + (x - filled.rect.x)) * 4 + 3], `${x},${y}`).toBe(255);
      }
    }
  });

  it('counts closed areas that are too small to number, so they are not left white unnoticed', () => {
    const rgba = blank(100, 100);
    drawRect(rgba, 100, 100, 10, 10, 60, 60, 2);
    drawRect(rgba, 100, 100, 80, 80, 10, 10, 1);
    const at = (minArea: number) => findLineRegions({ x: 0, y: 0, width: 100, height: 100, rgba }, 100, 100, { closeGap: 0, minArea });
    expect(at(100)).toMatchObject({ small: 1, omitted: 0 });
    expect(at(100).areas).toHaveLength(2);
    expect(at(30)).toMatchObject({ small: 0 });
    expect(at(30).areas).toHaveLength(3);
  });
});
