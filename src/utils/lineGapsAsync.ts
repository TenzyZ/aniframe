import { findLineGaps, type GapOptions, type LineGapsResult } from './lineGaps';
import type { SketchSource } from './lineRegions';

/** Runs `findLineGaps` in a worker so large pages do not block the window. */
export function findLineGapsAsync(
  source: SketchSource | null,
  width: number,
  height: number,
  options: GapOptions = {}
): Promise<LineGapsResult> {
  if (typeof Worker === 'undefined') return Promise.resolve(findLineGaps(source, width, height, options));
  const worker = new Worker(new URL('../workers/lineGaps.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<LineGapsResult>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<LineGapsResult>) => resolve(event.data);
    worker.onerror = (event) => reject(new Error(event.message || 'Could not look for gaps.'));
    worker.postMessage({ source, width, height, options });
  }).finally(() => worker.terminate());
}
