import { describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import type { PaintTransaction } from '../batchTransaction';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import type { McpStroke } from '../mcpIpc';

const layer = (id: string): LayerItem =>
  ({ id, name: id, type: 'raster', visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId: null }) as LayerItem;

/** An editor with a real undo history: each entry holds the strokes on the canvas at that point. */
function editor() {
  let sessions = 0;
  const session = `s${++sessions}-${Math.random()}`;
  let made = 0;
  let history: { id: string; strokes: McpStroke[] }[] = [{ id: 'base', strokes: [] }];
  let index = 0;
  const push = (strokes: McpStroke[]) => {
    const id = `e${++made}`;
    history = [...history.slice(0, index + 1), { id, strokes: [...history[index].strokes, ...strokes] }];
    index++;
    return id;
  };
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Test', width: 800, height: 600, colorMode: 'color',
    layers: [layer('ink')], activeLayerId: 'ink', timeline: null,
  };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${index}:${history[index].id}:${history.length}`,
    getHistoryPosition: async (_doc: string, id: string) => {
      const at = history.findIndex((e) => e.id === id);
      return at < 0 ? null : at;
    },
    getBusyReason: vi.fn(async () => null as string | null),
    getArtistInputCount: () => 0,
    isLayerEffectivelyVisible: () => true,
    getColors: () => ({ foreground: '#aa3311', background: '#ffffff', recent: [], palettes: [] }),
    resolveBrush: async () => null,
    // White paper with a black pixel at each tenth point of the canvas.
    renderPreview: vi.fn(async () => {
      const rgba = new Uint8Array(80 * 60 * 4).fill(255);
      for (const stroke of history[index].strokes) {
        for (const p of stroke.points) rgba.fill(0, (Math.floor(p.y / 10) * 80 + Math.floor(p.x / 10)) * 4, (Math.floor(p.y / 10) * 80 + Math.floor(p.x / 10)) * 4 + 3);
      }
      return { width: 80, height: 60, rgba, frame: null };
    }),
    afterAgentEdit: vi.fn(),
    undoTo: vi.fn(async (_doc: string, to: number) => {
      index = to;
    }),
    paintTransaction: vi.fn(async (tx: PaintTransaction) => {
      const [op] = tx.operations;
      if (op.tool !== 'draw_strokes') throw new Error('unexpected');
      return { modified: true, entryId: push(op.params.strokes), changedLayerIds: ['ink'] };
    }),
    groups: {},
  } as unknown as McpEditorAdapter;
  let calls = 0;
  const call = async (args: Record<string, unknown>, clientId = 'a') => {
    const ctx = { sessionId: session, requestId: `r${++calls}`, docId: 'doc-1', clientId };
    const expectedRevision = computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
    const result = await dispatchMcpTool(ctx, args.action ? 'stroke_live' : 'agent_undo', { expectedRevision, ...args }, adapter);
    const text = result.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join(' ');
    return { result, text, error: result.isError ? String(result.structuredContent?.error) : null };
  };
  return {
    adapter,
    call,
    canvas: () => history[index].strokes,
    entries: () => index,
    artistDraws: () => push([{ color: '#FF0000', size: 1, opacity: 1, points: [] }]),
  };
}

const start = { action: 'start', layerId: 'ink', size: 6, points: [[0, 0], [100, 0]] };
const ends = (stroke: McpStroke) => [stroke.points[0].pressure, stroke.points[stroke.points.length - 1].pressure];
const lastX = (stroke: McpStroke) => stroke.points[stroke.points.length - 1].x;

describe('stroke_live', () => {
  it('stays one stroke and one undo step while it grows, shrinks and is finished', async () => {
    const at = editor();
    const times: Record<string, number> = {};
    const timed = async (args: Record<string, unknown>) => {
      const began = performance.now();
      const res = await at.call(args);
      times[String(args.action)] = performance.now() - began;
      expect(res.error).toBeNull();
      expect([at.canvas().length, at.entries()]).toEqual([1, 1]);
      return res;
    };

    const first = await timed(start);
    expect(first.text).toMatch(/drawing as it now is; the moving nib is only for the artist/);
    expect(at.canvas()[0]).toMatchObject({ ink: true, color: '#000000', size: 6 });
    // Open: the start tapers, the end stays blunt.
    expect(ends(at.canvas()[0])[0]).toBeLessThan(0.5);
    expect(ends(at.canvas()[0])[1]).toBe(1);

    await timed({ action: 'add', points: [[200, 0], [300, 0]] });
    expect(lastX(at.canvas()[0])).toBe(300);
    await timed({ action: 'back' });
    expect(lastX(at.canvas()[0])).toBe(200);
    await timed({ action: 'finish' });
    expect(ends(at.canvas()[0])[1]).toBeLessThan(0.5);
    expect((await at.call({ action: 'add', points: [[400, 0]] })).error).toMatch(/No stroke is open/);

    // One undo takes the whole stroke.
    expect((await at.call({})).error).toBeNull();
    expect(at.canvas()).toEqual([]);
    console.log(`stroke_live with a mocked adapter, ms: ${Object.entries(times).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ')}`);
  });

  it('answers with the close-up and the whole canvas', async () => {
    const at = editor();
    const { result } = await at.call(start);
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(2);
  });

  it('cancel takes the stroke back', async () => {
    const at = editor();
    await at.call(start);
    expect((await at.call({ action: 'cancel' })).error).toBeNull();
    expect(at.canvas()).toEqual([]);
    expect((await at.call({ action: 'back' })).error).toMatch(/No stroke is open/);
  });

  it('leaves everything alone once the artist has drawn in between', async () => {
    for (const action of ['add', 'back', 'cancel', 'finish']) {
      const at = editor();
      await at.call(start);
      at.artistDraws();
      const before = at.canvas();
      const res = await at.call({ action, ...(action === 'add' ? { points: [[200, 0]] } : {}) });
      expect(res.error ?? res.text).toMatch(/stays as it is and is closed/);
      expect(at.canvas()).toBe(before);
      expect(at.adapter.undoTo).not.toHaveBeenCalled();
      expect((await at.call({ action: 'finish' })).error).toMatch(/No stroke is open/);
    }
  });

  it('keeps each client its own stroke, and does not touch another agent\'s', async () => {
    const at = editor();
    await at.call(start);
    await at.call({ ...start, points: [[0, 50], [100, 50]] }, 'b');
    expect((await at.call({ action: 'add', points: [[200, 0]] })).error).toMatch(/stays as it is/);
    expect(at.canvas()).toHaveLength(2);
    expect((await at.call({ action: 'add', points: [[200, 50]] }, 'b')).error).toBeNull();
    expect(at.canvas()).toHaveLength(2);
  });

  it('keeps the points to put back when the new stroke cannot be committed', async () => {
    const at = editor();
    await at.call(start);
    vi.mocked(at.adapter.paintTransaction).mockRejectedValueOnce(new Error('the artist is drawing'));
    const failed = await at.call({ action: 'add', points: [[200, 0]] });
    expect(failed.error).toMatch(/not drawn: the artist is drawing\. The open stroke is off the canvas/);
    expect(at.canvas()).toEqual([]);
    expect((await at.call({ action: 'finish' })).error).toBeNull();
    expect(lastX(at.canvas()[0])).toBe(200);
  });

  it('refuses what it cannot do without touching the drawing', async () => {
    const at = editor();
    expect((await at.call({ action: 'start', points: [[0, 0]] })).error).toMatch(/layerId and points/);
    await at.call(start);
    expect((await at.call({ action: 'back', count: 2 })).error).toMatch(/use cancel/);
    expect((await at.call({ action: 'add' })).error).toMatch(/needs points/);
    expect(at.canvas()).toHaveLength(1);
    expect(lastX(at.canvas()[0])).toBe(100);
  });
});
