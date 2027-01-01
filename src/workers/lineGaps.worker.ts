import { findLineGaps, type GapOptions, type LineGapsResult } from '../utils/lineGaps';
import type { SketchSource } from '../utils/lineRegions';

export interface LineGapsJob {
  source: SketchSource | null;
  width: number;
  height: number;
  options: GapOptions;
}

const scope = self as unknown as {
  onmessage: (event: MessageEvent<LineGapsJob>) => void;
  postMessage(message: LineGapsResult, transfer: Transferable[]): void;
};

scope.onmessage = ({ data: { source, width, height, options } }) => {
  const result = findLineGaps(source, width, height, options);
  scope.postMessage(result, [result.ink.buffer]);
};
