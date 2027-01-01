import {
  findLineRegions,
  renderRegionMap,
  type LineRegionsResult,
  type PreviewImage,
  type RegionOptions,
  type SketchSource,
} from '../utils/lineRegions';

export interface LineRegionsJob {
  source: SketchSource | null;
  width: number;
  height: number;
  options: RegionOptions;
  previewMaxSide: number;
}

export interface LineRegionsWorkerOutput {
  result: LineRegionsResult;
  preview: PreviewImage;
}

const scope = self as unknown as {
  onmessage: (event: MessageEvent<LineRegionsJob>) => void;
  postMessage(message: LineRegionsWorkerOutput, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: { source, width, height, options, previewMaxSide } }) => {
  const result = findLineRegions(source, width, height, options);
  const preview = renderRegionMap(result, previewMaxSide);
  scope.postMessage({ result, preview }, [result.labels.buffer, result.ink.buffer, preview.rgba.buffer]);
};
