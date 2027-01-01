/** Studio brushes: pencil opacity, Solid Graphite, the painterly set and the colour trace lines. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { findLineGaps } from '../../../utils/lineGaps';
import { findLineRegions } from '../../../utils/lineRegions';
import { encodeRgbaPng, bytesToBase64 } from '../pngEncode';
import { listAgentBrushes, resolveAgentBrush } from '../mcpBrushes';
import { computeMcpRevision, dispatchMcpTool, toNativeStrokes, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { McpStroke } from '../mcpIpc';
import { TRACE_LINES } from '../traceLines';

const PAINTERLY = ['gouache-flat', 'foliage-dab', 'cloud-soft', 'dry-brush'];
const points = [{ x: 10, y: 10 }, { x: 90, y: 10 }];

/** The last picture each tip generator drew, as the canvas would have held it. */
let drawn: Uint8ClampedArray | null = null;

beforeAll(() => {
  let size = { width: 0, height: 0 };
  const context = {
    createImageData: (width: number, height: number) => {
      size = { width, height };
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData: (image: ImageData) => (drawn = image.data),
    clearRect: () => {},
    // Paper textures draw with the canvas itself; their look is not under test.
    getImageData: () => ({ data: new Uint8ClampedArray(size.width * size.height * 4) }),
    drawImage: () => {},
    fillRect: () => {},
  };
  const stub = {
    createElement: () => ({
      width: 0,
      height: 0,
      ownerDocument: stub,
      getContext: () => context,
      toDataURL: () => `data:image/png;base64,${bytesToBase64(encodeRgbaPng(1, 1, drawn?.slice(0, 4) ?? new Uint8ClampedArray(4)))}`,
    }),
  };
  vi.stubGlobal('document', stub);
});

afterAll(() => vi.unstubAllGlobals());

describe('pencil opacity', () => {
  const opacity = (stroke: object) => toNativeStrokes([{ size: 4, points, ...stroke }])[0].opacity;

  it('stays 0.65 when none is given and is the asked one when it is', () => {
    expect(opacity({ tool: 'pencil' })).toBe(0.65);
    expect(opacity({ tool: 'pencil', opacity: 1 })).toBe(1);
    expect(opacity({ tool: 'pencil', opacity: 0.8 })).toBe(0.8);
    expect(opacity({ tool: 'pen' })).toBe(1);
    expect(opacity({})).toBe(1);
  });
});

describe('Solid Graphite', () => {
  it('is a sketch brush for agents at its true size, with no tip, paper or simplification', async () => {
    const listed = listAgentBrushes('sketch').find((b) => b.id === 'solid-graphite');
    expect(listed).toMatchObject({ name: 'Solid Graphite', defaultSize: 6 });
    expect(listed?.simplified).toBeUndefined();
    const brush = await resolveAgentBrush('solid-graphite');
    expect(brush?.tips).toEqual([]);
    expect(brush?.config).toMatchObject({ hardness: 1, flow: 1, opacity: 1, grain: 0, minSizeFactor: 0.08 });
    expect(brush?.config.surfaceTextureId ?? null).toBeNull();
    const [stroke] = toNativeStrokes([{ brushId: 'solid-graphite', size: 5, points }], '#000000', new Map([['solid-graphite', brush!]]));
    expect(stroke).toMatchObject({ size: 5, opacity: 1, brush: { hardness: 1 } });
  });
});

describe('painterly background brushes', () => {
  it('are offered to agents and painted on the CPU as on the GPU', async () => {
    const listed = listAgentBrushes('brush');
    for (const id of PAINTERLY) {
      const info = listed.find((b) => b.id === id);
      expect(info, id).toBeDefined();
      expect(info?.simplified, id).toBeUndefined();
      const brush = await resolveAgentBrush(id);
      expect(brush!.tips.length, id).toBeGreaterThan(0);
    }
  });

  it('send their own shapes, turn and scatter', async () => {
    const config = async (id: string) => (await resolveAgentBrush(id))!.config as Record<string, any>;
    const foliage = await config('foliage-dab');
    expect(foliage.subTipKeys).toHaveLength(3);
    expect(foliage.dynamics).toMatchObject({ angleJitter: 1, sizeJitter: 0.35, scatter: 0.3 });
    expect((await config('cloud-soft')).subTipKeys).toHaveLength(3);
    expect(await config('gouache-flat')).toMatchObject({ opacity: 1, flow: 1, customTipAngleDynamics: 'direction' });
    expect(await config('dry-brush')).toMatchObject({ surfaceTextureId: 'gesso-board', customTipAngleDynamics: 'direction' });
  });
});

describe('colour trace lines', () => {
  const layer = { id: 'line', name: 'line', type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, parentId: null } as LayerItem;
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width: 200, height: 200, colorMode: 'color', layers: [layer], activeLayerId: 'line', timeline: null,
  };

  function editor() {
    const painted: McpStroke[] = [];
    const resolveBrush = vi.fn(async () => null);
    const adapter = {
      getActiveDocId: () => 'doc-1',
      getSnapshot: () => snapshot,
      getHistoryKey: async () => '0:e:1',
      getBusyReason: async () => null,
      getArtistInputCount: () => 0,
      isLayerEffectivelyVisible: () => true,
      getColors: () => ({ foreground: '#123456', background: '#ffffff', recent: [], palettes: [] }),
      listBrushes: (category?: 'pen') => listAgentBrushes(category),
      resolveBrush,
      drawStrokes: async (_ctx: unknown, _layerId: string, strokes: McpStroke[]) => {
        painted.push(...strokes);
        return { modified: true };
      },
      renderPreview: async () => ({ width: 20, height: 20, rgba: new Uint8Array(1600).fill(255), frame: null }),
      afterAgentEdit: () => {},
      groups: {},
    } as unknown as McpEditorAdapter;
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      dispatchMcpTool({ sessionId: 's', requestId: `r-${name}`, docId: 'doc-1' }, name, args, adapter);
    const draw = async (strokes: object[]) =>
      call('draw_strokes', { expectedRevision: computeMcpRevision(snapshot, '0:e:1'), layerId: 'line', strokes });
    return { painted, resolveBrush, call, draw };
  }

  it('brush_list names them with their colours', async () => {
    const res = await editor().call('brush_list', { category: 'pen' });
    const { brushes } = res.structuredContent as { brushes: Array<{ id: string; color?: string }> };
    expect(brushes.filter((b) => b.color).map((b) => [b.id, b.color])).toEqual([
      ['shadow-blue', '#0044CC'], ['highlight-red', '#CC2222'], ['midtone-green', '#008844'],
    ]);
  });

  it('draws a solid hard line in the trace colour unless one is given', async () => {
    const { painted, resolveBrush, draw } = editor();
    const res = await draw([
      { brushId: 'shadow-blue', size: 2, points },
      { brushId: 'highlight-red', size: 2, points },
      { brushId: 'midtone-green', size: 2, color: '#00aa55', points },
    ]);
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
    expect(painted.map((s) => [s.color, s.ink, s.opacity, s.brush])).toEqual([
      ['#0044CC', true, 1, undefined], ['#CC2222', true, 1, undefined], ['#00AA55', true, 1, undefined],
    ]);
    expect(resolveBrush).not.toHaveBeenCalled();
  });

  /** A 2 px square outline of one colour, on a clear ground or on white paper, open for `gap` px at the top. */
  function outline(color: string, paper: boolean, gap = 0) {
    const size = 100;
    const rgba = new Uint8ClampedArray(size * size * 4).fill(paper ? 255 : 0);
    const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
    for (let y = 20; y < 80; y++) {
      for (let x = 20; x < 80; x++) {
        const edge = x < 22 || x >= 78 || y < 22 || y >= 78;
        const open = y < 22 && x >= 50 && x < 50 + gap;
        if (edge && !open) rgba.set([...rgb, 255], (y * size + x) * 4);
      }
    }
    return { x: 0, y: 0, width: size, height: size, rgba };
  }

  it.each(TRACE_LINES.flatMap((line) => [[line.id, line.color, false], [line.id, line.color, true]] as const))(
    '%s (%s, paper %s) closes areas and shows its openings like black line art',
    (_id, color, paper) => {
      const closed = findLineRegions(outline(color, paper), 100, 100, { closeGap: 4 });
      // The paper around the square and its inside, which the line keeps apart.
      expect(closed.areas.find((a) => !a.background)?.box).toMatchObject({ width: 56, height: 56 });
      expect(findLineGaps(outline(color, paper), 100, 100).gaps).toEqual([]);
      expect(findLineGaps(outline(color, paper, 5), 100, 100).gaps).toHaveLength(1);
    }
  );
});
