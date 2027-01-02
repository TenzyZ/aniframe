/**
 * Colour trace lines (色トレス): the pen lines that separate shadow, highlight and midtone areas in
 * genga and douga. Agents pass an id as `brushId`; the line is the ink pen's solid hard line, so
 * areas and gaps are found along it as along black line art.
 */
export const TRACE_LINES = [
  { id: 'shadow-blue', name: 'Shadow trace', color: '#0044CC', description: 'Colour trace line around shadow areas.' },
  { id: 'highlight-red', name: 'Highlight trace', color: '#CC2222', description: 'Colour trace line around highlight areas.' },
  { id: 'midtone-green', name: 'Midtone trace', color: '#008844', description: 'Colour trace line around second shadows and midtones.' },
] as const;

/** Line width listed for the trace lines, in document pixels. */
export const TRACE_LINE_SIZE = 2;

/** A stroke naming a trace line as the ink pen stroke it stands for; any other stroke unchanged. */
export function asTraceStroke<T extends { brushId?: string; tool?: string; color?: string }>(stroke: T): T {
  const trace = TRACE_LINES.find((line) => line.id === stroke.brushId);
  if (!trace) return stroke;
  const { brushId: _named, ...rest } = stroke;
  return { ...rest, tool: stroke.tool === 'eraser' ? 'eraser' : 'ink', color: stroke.color ?? trace.color } as T;
}
