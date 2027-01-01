import {
  findLineRegions,
  renderRegionMap,
  type LineRegionsResult,
  type PreviewImage,
  type RegionOptions,
  type SketchSource,
} from './lineRegions';

export interface LineRegionsOutput {
  result: LineRegionsResult;
  preview: PreviewImage;
}

/** Runs `findLineRegions` and `renderRegionMap` in a worker so large pages do not block the window. */
export function findLineRegionsAsync(
  source: SketchSource | null,
  width: number,
  height: number,
  options: RegionOptions = {},
  previewMaxSide = 1024
): Promise<LineRegionsOutput> {
  if (typeof Worker === 'undefined') {
    const result = findLineRegions(source, width, height, options);
    const preview = renderRegionMap(result, previewMaxSide);
    return Promise.resolve({ result, preview });
  }
  const worker = new Worker(new URL('../workers/lineRegions.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<LineRegionsOutput>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<LineRegionsOutput>) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message || 'Could not find line regions.'));
    worker.postMessage({ source, width, height, options, previewMaxSide });
  }).finally(() => worker.terminate());
}
