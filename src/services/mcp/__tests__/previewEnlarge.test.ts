import { afterEach, describe, expect, it, vi } from 'vitest';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import type { LayerItem } from '../../../types/editor';
import { decodePng, shrinkRgba, type Rect } from '../../../utils/pixelPatch';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { McpCallToolResult } from '../mcpIpc';

const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };

/** A white document with black marks; renders give a crop at its own size unless `maxSize` is smaller, as the engine does. */
function editor(width = 801, height = 599, marks: Rect[] = []) {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width, height, colorMode: 'color', activeLayerId: 'ink', timeline: null,
    layers: [{ id: 'ink', name: 'ink', type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null } as LayerItem],
  };
  const draw = (maxSize: number, crop: Rect | null | undefined) => {
    const area = crop ?? { x: 0, y: 0, width, height };
    const rgba = new Uint8ClampedArray(area.width * area.height * 4).fill(255);
    for (let y = 0; y < area.height; y++) {
      for (let x = 0; x < area.width; x++) {
        const inside = marks.some((m) => area.x + x >= m.x && area.x + x < m.x + m.width && area.y + y >= m.y && area.y + y < m.y + m.height);
        if (inside) rgba.set([0, 0, 0], (y * area.width + x) * 4);
      }
    }
    return shrinkRgba({ width: area.width, height: area.height, rgba }, maxSize);
  };
  const renderPreview = vi.fn(async (_doc: string, maxSize: number, view: { crop?: Rect } = {}) => ({ ...draw(maxSize, view.crop), frame: null }));
  const render = vi.fn(async (_doc: string, view: { maxSize: number; crop: Rect | null }) => draw(view.maxSize, view.crop));
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => 'h1',
    getBusyReason: async () => null,
    getArtistInputCount: () => 0,
    isLayerEffectivelyVisible: () => true,
    afterAgentEdit: () => {},
    renderPreview,
    groups: { raster: { render } },
  } as unknown as McpEditorAdapter;
  const call = async (tool: string, args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, tool, args, adapter, {});
  return { adapter, snapshot, renderPreview, render, call, revision: computeMcpRevision(snapshot, 'h1') };
}

const picture = (res: McpCallToolResult) => {
  const image = res.content.find((c) => c.type === 'image');
  return decodePng(Uint8Array.from(atob(image?.type === 'image' ? image.data : ''), (c) => c.charCodeAt(0)));
};
const said = (res: McpCallToolResult) => res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join(' ');

/** Where the one dark mark of a picture is, in document pixels, read with the multiplier and offset of the text alone. */
function markFromText(res: McpCallToolResult) {
  const found = said(res).match(/Multiply preview pixels by ([\d.]+)(?: and add \((\d+), (\d+)\))? to get document pixels/);
  expect(found).not.toBeNull();
  const [, by, dx = '0', dy = '0'] = found!;
  const { width, height, rgba } = picture(res);
  let sum = 0, x = 0, y = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const dark = 255 - rgba[(row * width + column) * 4];
      sum += dark;
      x += (column + 0.5) * dark;
      y += (row + 0.5) * dark;
    }
  }
  return { x: (x / sum) * Number(by) + Number(dx), y: (y / sum) * Number(by) + Number(dy) };
}

/** A 3x3 mark inside each crop, and where its middle is. */
const CASES: Array<[string, Rect, Rect]> = [
  ['the far corner', { x: 764, y: 576, width: 37, height: 23 }, { x: 793, y: 590, width: 3, height: 3 }],
  ['the near corner', { x: 0, y: 0, width: 131, height: 77 }, { x: 5, y: 66, width: 3, height: 3 }],
  ['a tall odd crop', { x: 101, y: 33, width: 53, height: 331 }, { x: 120, y: 340, width: 3, height: 3 }],
];

afterEach(() => {
  useReferenceOverlayStore.setState({ guides: {} });
});

describe.each(['canvas_preview', 'full_preview'])('%s with a small crop', (tool) => {
  it.each(CASES)('maps a mark back within half a pixel at %s', async (_where, crop, mark) => {
    const e = editor(801, 599, [mark]);
    const res = await e.call(tool, { crop, enlarge: 8, maxSize: 1000 });
    expect(res.isError).toBeUndefined();
    const at = markFromText(res);
    expect(Math.abs(at.x - (mark.x + 1.5))).toBeLessThanOrEqual(0.5);
    expect(Math.abs(at.y - (mark.y + 1.5))).toBeLessThanOrEqual(0.5);
    // Sharp is the default: a whole number of times.
    const factor = Math.floor(Math.min(8, 1000 / Math.max(crop.width, crop.height)));
    expect(res.structuredContent?.scale).toBeCloseTo(factor, 10);
    expect(res.structuredContent).toMatchObject({ width: Math.round(crop.width * factor), height: Math.round(crop.height * factor) });
  });

  it('gives its own size for enlarge 1, and never enlarges a crop larger than maxSize', async () => {
    const e = editor();
    const own = await e.call(tool, { crop: { x: 1, y: 1, width: 41, height: 31 }, enlarge: 1 });
    expect([picture(own).width, picture(own).height]).toEqual([41, 31]);
    const big = await e.call(tool, { crop: { x: 0, y: 0, width: 700, height: 350 }, maxSize: 200, enlarge: 8 });
    expect([picture(big).width, picture(big).height]).toEqual([200, 100]);
    expect(big.structuredContent?.scale).toBeCloseTo(200 / 700, 10);
    expect(said(big)).toContain('Multiply preview pixels by 3.5000 and add (0, 0)');
  });

  it('refuses enlarge without crop, in a plain sentence, and renders nothing', async () => {
    const e = editor();
    const res = await e.call(tool, { enlarge: 2 });
    expect(res.isError).toBe(true);
    expect(said(res)).toContain('enlarge only works with crop');
    expect(e.renderPreview).not.toHaveBeenCalled();
    expect(e.render).not.toHaveBeenCalled();
    expect((await e.call(tool, { enlarge: 1 })).isError).toBeUndefined();
    expect((await e.call(tool, { crop: { x: 0, y: 0, width: 10, height: 10 }, enlarge: 9 })).isError).toBe(true);
  });
});

describe('the default size', () => {
  const crop = { x: 10, y: 10, width: 100, height: 50 };

  it('canvas_preview fills maxSize with a crop, and leaves the whole canvas as it was', async () => {
    const e = editor();
    expect(picture(await e.call('canvas_preview', { crop })).width).toBe(500);
    expect(picture(await e.call('canvas_preview', { crop, pixels: 'smooth' })).width).toBe(512);
    const tiny = await e.call('canvas_preview', { crop: { ...crop, width: 20, height: 10 } });
    expect(picture(tiny).width).toBe(160);
    const whole = await e.call('canvas_preview', {});
    expect(picture(whole).width).toBe(512);
    expect(whole.structuredContent?.scale).toBe(512 / 801);
  });

  it('full_preview shows actual pixels, and takes 1568 as the limit once enlarge is given', async () => {
    const e = editor();
    const actual = await e.call('full_preview', { crop });
    expect(picture(actual).width).toBe(100);
    expect(said(actual)).not.toContain('Multiply');
    expect(actual.structuredContent).not.toHaveProperty('scale');
    const larger = await e.call('full_preview', { crop, enlarge: 8 });
    expect(picture(larger).width).toBe(800);
    const limited = await e.call('full_preview', { crop: { ...crop, width: 400 }, enlarge: 8 });
    expect(picture(limited).width).toBe(1200);
    const smooth = await e.call('full_preview', { crop: { ...crop, width: 400 }, enlarge: 8, pixels: 'smooth' });
    expect(picture(smooth).width).toBe(1568);
  });

  it('full_preview says how to map a shrunk picture', async () => {
    const e = editor();
    const res = await e.call('full_preview', { maxSize: 200 });
    expect(said(res)).toContain('Multiply preview pixels by 4.0050 to get document pixels.');
  });

  it('keeps the tracing guide in line on an enlarged crop', async () => {
    // A guide that is opaque red in the single document pixel (30, 20).
    useReferenceOverlayStore.setState({
      guides: {
        'doc-1': {
          image: { width: 1, height: 1, rgba: new Uint8ClampedArray([255, 0, 0, 255]) },
          x: 30, y: 20, width: 1, height: 1, opacity: 1, visible: true,
        },
      } as never,
    });
    const e = editor();
    const res = await e.call('full_preview', { crop: { x: 25, y: 15, width: 13, height: 11 }, enlarge: 8, guide: true });
    const { width, height, rgba } = picture(res);
    expect([width, height]).toEqual([104, 88]);
    const red: Array<[number, number]> = [];
    for (let i = 0; i < width * height; i++) if (rgba[i * 4 + 1] === 0) red.push([i % width, Math.floor(i / width)]);
    // Document pixel (30, 20) is 5 pixels into the crop, so preview pixels 40..47.
    expect([Math.min(...red.map((p) => p[0])), Math.max(...red.map((p) => p[0]))]).toEqual([40, 47]);
    expect([Math.min(...red.map((p) => p[1])), Math.max(...red.map((p) => p[1]))]).toEqual([40, 47]);
  });
});

describe.each(['canvas_preview', 'full_preview'])('%s pixels', (tool) => {
  const crop = { x: 0, y: 0, width: 20, height: 10 };
  const colours = (res: McpCallToolResult) => {
    const { rgba } = picture(res);
    return new Set(Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4]));
  };

  it('is sharp unless smooth is asked for, and says which', async () => {
    const e = editor(801, 599, [{ x: 5, y: 0, width: 5, height: 10 }]);
    const sharp = await e.call(tool, { crop, enlarge: 8 });
    expect(colours(sharp)).toEqual(new Set([0, 255]));
    expect(said(sharp)).toContain('Enlarged sharp.');
    const smooth = await e.call(tool, { crop, enlarge: 8, pixels: 'smooth' });
    expect(colours(smooth).size).toBeGreaterThan(2);
    expect(said(smooth)).toContain('Enlarged smooth.');
  });
});

describe.each(['canvas_preview', 'full_preview'])('%s with a green backing', (tool) => {
  /** Cel paint on transparency with a 1 px hole and a half-clear strip, over a paper layer. */
  function painted() {
    const e = editor(40, 30);
    e.snapshot.layers.push({ ...e.snapshot.layers[0], id: 'layer-bg-doc-1', name: 'Background' });
    const render = vi.fn(async (_doc: string, view: { maxSize: number; crop: Rect | null; visibility: Record<string, boolean> }) => {
      const area = view.crop ?? { x: 0, y: 0, width: 40, height: 30 };
      const rgba = new Uint8ClampedArray(area.width * area.height * 4);
      for (let y = 0; y < area.height; y++) {
        for (let x = 0; x < area.width; x++) {
          const [dx, dy] = [area.x + x, area.y + y];
          if (dx < 5 || dx >= 30 || dy < 5 || dy >= 25 || (dx === 10 && dy === 10)) continue;
          rgba.set([0, 0, 0, dx >= 20 && dx < 22 ? 128 : 255], (y * area.width + x) * 4);
        }
      }
      return shrinkRgba({ width: area.width, height: area.height, rgba }, view.maxSize);
    });
    e.adapter.groups.raster.render = render as never;
    return { ...e, render };
  }
  const pixel = (res: McpCallToolResult, x: number, y: number) => {
    const { width, rgba } = picture(res);
    return Array.from(rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));
  };

  it('shows holes green, a half-clear edge as a mix, solid paint as it is, and counts the misses', async () => {
    const e = painted();
    const res = await e.call(tool, { backing: 'green' });
    expect(res.isError).toBeUndefined();
    expect(e.render.mock.calls[0][1].visibility).toMatchObject({ 'layer-bg-doc-1': false });
    expect(pixel(res, 10, 10)).toEqual([0, 255, 0, 255]);
    expect(pixel(res, 8, 8)).toEqual([0, 0, 0, 255]);
    expect(pixel(res, 20, 12)).toEqual([0, 127, 0, 255]);
    expect(pixel(res, 0, 0)).toEqual([0, 255, 0, 255]);
    // The strip is 40 pixels; two at each of its ends pass for the outline's soft edge.
    expect(res.structuredContent?.coverage).toMatchObject({ seeThrough: 1, halfThrough: 32 });
    expect(said(res)).toContain('1 see-through and 32 half-through');
    expect(said(res)).toContain('(10, 10) 1x1');
  });

  it('counts at document size before shrinking, and boxes are document pixels', async () => {
    const e = painted();
    const res = await e.call(tool, { backing: 'green', maxSize: 64, crop: { x: 8, y: 8, width: 8, height: 8 } });
    expect(res.structuredContent?.coverage).toMatchObject({
      seeThrough: 1,
      halfThrough: 0,
      boxes: [{ x: 10, y: 10, width: 1, height: 1, pixels: 1 }],
    });
  });
});
