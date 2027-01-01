import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../types/editor';
import { fakeKit } from './layerKitFixture';

const native = vi.hoisted(() => ({
  commitNativeVectorEdit: vi.fn(),
  subscribeNativeVectorStrokes: vi.fn(),
}));
vi.mock('../../utils/nativeEngineBridge', () => native);

const setAnimationTimeline = vi.hoisted(() => vi.fn());
vi.mock('../../stores', () => ({ documentStoreActions: { setAnimationTimeline }, useDocumentStore: { getState: () => ({ colorMode: 'color' }) } }));

import { createVectorAdapter } from '../mcp/vectorAdapter';

const ink = { id: 'ink', name: 'Ink', type: 'raster', parentId: null } as LayerItem;
const hair = { id: 'hair', name: 'Hair', type: 'vector', parentId: null, vectorStrokes: [] } as unknown as LayerItem;

beforeEach(() => vi.clearAllMocks());

describe('vector adapter', () => {
  it('commits one change and takes the document\'s strokes', async () => {
    native.commitNativeVectorEdit.mockResolvedValue({ modified: true, addedIds: ['a'], strokes: [{ id: 'a' }] });
    const { kit, layersRef, setActiveLayerId } = fakeKit([hair, ink]);
    const res = await createVectorAdapter(kit).commit('doc-1', 'hair', { add: [] }, 'Draw');
    expect(native.commitNativeVectorEdit).toHaveBeenCalledWith('doc-1', 'hair', { add: [] }, { label: 'Draw' });
    expect(res.addedIds).toEqual(['a']);
    expect(layersRef.current[0].vectorStrokes).toEqual([{ id: 'a' }]);
    expect(setActiveLayerId).not.toHaveBeenCalled();
  });

  it('adds a layer above another with its strokes, without selecting it', async () => {
    native.commitNativeVectorEdit.mockResolvedValue({ modified: true, addedIds: ['a'], strokes: [{ id: 'a' }] });
    const { kit, layersRef, setActiveLayerId } = fakeKit([hair, ink]);
    const res = await createVectorAdapter(kit).addLayer('doc-1', { name: 'Lines', aboveLayerId: 'ink' }, { add: [] }, 'Draw');
    const [docId, layerId, , options] = native.commitNativeVectorEdit.mock.calls[0];
    expect([docId, layerId]).toEqual(['doc-1', res.layerId]);
    expect(options).toMatchObject({ label: 'Draw', newLayer: { insertIndex: 1, layer: { name: 'Lines', type: 'vector' } } });
    expect(layersRef.current.map((l) => l.id)).toEqual(['hair', res.layerId, 'ink']);
    expect(layersRef.current[1].vectorStrokes).toEqual([{ id: 'a' }]);
    expect(setActiveLayerId).not.toHaveBeenCalled();
  });

  it('sends timing and opacity with the strokes, and keeps the playhead where the artist has it', async () => {
    native.commitNativeVectorEdit.mockResolvedValue({ modified: true, addedIds: ['a'], strokes: [{ id: 'a' }] });
    const { kit, layersRef } = fakeKit([hair, ink]);
    const before = { currentFrame: 5, cels: { 0: 'ink' }, isPlaying: false };
    kit.currentTimeline = () => before as never;
    const timeline = { currentFrame: 0, cels: { 0: 'ink', 1: 'ink' } } as never;
    await createVectorAdapter(kit).commit('doc-1', 'hair', { add: [] }, 'Ink', { timeline, opacities: { ink: 0.3 } });
    const after = { currentFrame: 5, cels: { 0: 'ink', 1: 'ink' }, isPlaying: false };
    expect(native.commitNativeVectorEdit.mock.calls[0][3]).toEqual({
      label: 'Ink',
      step: { timeline: { before, after }, opacities: [{ layerId: 'ink', opacity: 0.3 }] },
    });
    expect(layersRef.current.find((l) => l.id === 'ink')!.opacity).toBe(0.3);
    expect(setAnimationTimeline).toHaveBeenCalledWith(after, true);
  });

  it('reports a change the document would not take', async () => {
    native.commitNativeVectorEdit.mockResolvedValue(null);
    const { kit } = fakeKit([hair]);
    await expect(createVectorAdapter(kit).commit('doc-1', 'hair', {}, 'Draw')).rejects.toThrow(/Nothing was changed/);
  });
});
