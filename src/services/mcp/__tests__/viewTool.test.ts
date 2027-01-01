import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import { createAdapterKit, type McpEditorBridgeProps } from '../../../hooks/mcp/adapterKit';
import { createViewAdapter } from '../../../hooks/mcp/viewAdapter';
import { useDocumentStore, useInspectStore } from '../../../stores';
import type { LayerItem } from '../../../types/editor';
import { recoveryService } from '../../recoveryService';
import { createAgentCamera, type AgentCamera, type AgentCameraDeps } from '../agentCamera';
import { dispatchMcpTool, type McpEditorAdapter } from '../mcpDispatcher';

const DOC = { id: 'doc-1', width: 2000, height: 1000 };

function setup(busy: string | null = null) {
  const sets: unknown[] = [];
  let camera = { pan: { x: 500, y: 400 }, zoom: 0.45, rotation: 0, flipX: false, flipY: false };
  const deps: AgentCameraDeps = {
    getCamera: () => camera,
    setCamera: (next) => {
      camera = next;
      sets.push(next);
    },
    viewport: () => ({ width: 1000, height: 800 }),
    document: () => DOC,
    now: () => 0,
    requestFrame: () => 1,
    cancelFrame: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    instant: () => true,
    following: () => false,
    pauseFollow: () => {},
    drawing: () => false,
  };
  const ref: { current: AgentCamera | null } = { current: createAgentCamera(deps) };
  const kit = createAdapterKit({ current: { layersSessionId: 'doc-1' } } as MutableRefObject<McpEditorBridgeProps>);
  const layers = [{ id: 'ink', name: 'Ink', type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal' } as LayerItem];
  const snapshot = { docId: 'doc-1', name: 'Doc', width: 2000, height: 1000, colorMode: 'color' as const, layers, activeLayerId: 'ink', timeline: null };
  const writes = { afterAgentEdit: vi.fn(), markDocumentClean: vi.fn(), selectLayer: vi.fn(), updateLayer: vi.fn() };
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => '3:entry:4',
    getBusyReason: async () => busy,
    isLayerEffectivelyVisible: () => true,
    isDocumentDirty: () => false,
    ...writes,
    groups: { view: createViewAdapter(kit, ref) },
  } as unknown as McpEditorAdapter;
  const call = (args: unknown, name = 'view_set') =>
    dispatchMcpTool({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, name, args, adapter);
  return { call, sets, writes, ref, camera: () => camera };
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((c) => c.text ?? '').join(' ');

describe('view_set', () => {
  beforeEach(() => {
    useDocumentStore.setState({ activeDocumentId: 'doc-1' });
  });
  afterEach(() => {
    useDocumentStore.setState({ activeDocumentId: null });
    vi.restoreAllMocks();
  });

  it('moves the view and leaves history, revision, dirty mark and recovery alone', async () => {
    const checkpoint = vi.spyOn(recoveryService, 'notifyExternalEdit');
    const { call, sets, writes } = setup();
    const before = (await call({}, 'canvas_state')).structuredContent!.revision;

    const result = await call({ area: { x: 100, y: 100, width: 200, height: 200 } });
    expect(result.isError).toBeFalsy();
    expect(sets).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({ rotation: 0, flipX: false, flipY: false });
    expect(textOf(result)).toContain('The drawing is unchanged.');

    expect((await call({}, 'canvas_state')).structuredContent!.revision).toBe(before);
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing to do', {}],
    ['two framings', { fit: true, zoom: 2 }],
    ['an area off the canvas', { area: { x: 5000, y: 0, width: 10, height: 10 } }],
    ['a zoom past the limit', { zoom: 100 }],
    ['an unknown field', { pan: 3 }],
    ['an unknown pixel setting', { pixels: 'blocky' }],
  ])('does nothing with %s', async (_name, args) => {
    const { call, sets } = setup();
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(sets).toHaveLength(0);
  });

  it('is refused, to be tried again, while the artist is at work', async () => {
    const { call, sets } = setup('The artist is drawing. Wait for them to finish the stroke.');
    const result = await call({ fit: true });
    expect(result.structuredContent).toMatchObject({ retryable: true });
    expect(sets).toHaveLength(0);
  });

  it('is refused right after the artist moved the view', async () => {
    const { call, sets, ref } = setup();
    ref.current!.canvasWheel();
    const result = await call({ fit: true });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ retryable: true });
    expect(sets).toHaveLength(0);
  });

  it('switches sharp pixels and the green backing, alone or with a move', async () => {
    const { call, sets, writes } = setup();
    const before = (await call({}, 'canvas_state')).structuredContent!.revision;

    const alone = await call({ pixels: 'sharp', backing: 'green' });
    expect(alone.isError).toBeFalsy();
    expect(useInspectStore.getState()).toMatchObject({ pixels: 'sharp', backing: true });
    expect(sets).toHaveLength(0);
    expect(textOf(alone)).toContain('Green backing on.');

    await call({ fit: true, backing: 'none', pixels: 'auto' });
    expect(useInspectStore.getState()).toMatchObject({ pixels: 'auto', backing: false });
    expect(sets).toHaveLength(1);

    expect((await call({}, 'canvas_state')).structuredContent!.revision).toBe(before);
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
  });

  it('switches nothing when the move it came with is refused', async () => {
    const { call, ref } = setup();
    ref.current!.canvasWheel();
    expect((await call({ fit: true, backing: 'green' })).isError).toBe(true);
    expect(useInspectStore.getState().backing).toBe(false);
  });

  it('is refused where there is no screen to move', async () => {
    const { call, ref } = setup();
    ref.current = null;
    expect((await call({ fit: true })).isError).toBe(true);
  });
});
