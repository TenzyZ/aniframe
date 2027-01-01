/** Editor side of `services/mcp/tools/vector.ts`. */
import { documentStoreActions } from '../../stores';
import type { LayerItem } from '../../types/editor';
import { commitNativeVectorEdit, type NativeVectorEdit } from '../../utils/nativeEngineBridge';
import type { VectorAdapter, VectorExtras } from '../../services/mcp/tools/vector';
import { applyNativeStrokes } from '../layerManager/useVectorLayerSync';
import { newLayerBase, placeAbove, type AdapterKit } from './adapterKit';

export function createVectorAdapter(kit: AdapterKit): VectorAdapter {
  /** Writes, then tells the editor what else changed in that step: the next call reads it. */
  const write = async (
    docId: string,
    layerId: string,
    change: NativeVectorEdit,
    options: NonNullable<Parameters<typeof commitNativeVectorEdit>[3]>,
    extras: VectorExtras | undefined
  ) => {
    kit.ensureActive(docId);
    const before = extras?.timeline && kit.currentTimeline();
    // The artist's place on the timeline is theirs, whenever the new timing was worked out.
    const after = before && { ...extras!.timeline!, currentFrame: before.currentFrame, isPlaying: false };
    const opacities = Object.entries(extras?.opacities ?? {}).map(([id, opacity]) => ({ layerId: id, opacity }));
    const step = extras && {
      ...(after ? { timeline: { before: { ...before!, isPlaying: false }, after } } : {}),
      ...(opacities.length ? { opacities } : {}),
    };
    const result = kit.requireResult(
      await commitNativeVectorEdit(docId, layerId, change, step ? { ...options, step } : options),
      'The strokes could not be saved. Nothing was changed.'
    );
    kit.ensureActive(docId);
    if (after) documentStoreActions.setAnimationTimeline(after, true);
    return result;
  };

  const faded = (layers: LayerItem[], extras: VectorExtras | undefined) =>
    extras?.opacities
      ? layers.map((l) => (l.id in extras.opacities! ? { ...l, opacity: extras.opacities![l.id] } : l))
      : layers;

  return {
    async commit(docId, layerId, change, label, extras) {
      const result = await write(docId, layerId, change, { label }, extras);
      // The next call reads this list, so it does not wait for the change event.
      const layers = applyNativeStrokes(kit.props().layersRef.current, [{ layerId, strokes: result.strokes }]);
      kit.setLayers(faded(layers, extras));
      return { addedIds: result.addedIds };
    },

    async addLayer(docId, { name, aboveLayerId, id }, change, label, extras) {
      const layerId = id ?? kit.newAgentLayerId();
      const { index, parentId } = placeAbove(kit.props().layersRef.current, aboveLayerId);
      const layer: LayerItem = { ...newLayerBase(), id: layerId, name, type: 'vector', parentId };
      const result = await write(docId, layerId, change, { label, newLayer: { layer, insertIndex: index } }, extras);
      const layers = kit.props().layersRef.current;
      kit.setLayers(faded([
        ...layers.slice(0, index),
        { ...layer, vectorStrokes: result.strokes },
        ...layers.slice(index),
      ], extras));
      return { layerId, addedIds: result.addedIds };
    },
  };
}
