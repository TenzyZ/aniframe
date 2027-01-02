/** `gaps_find`: openings in line art that a fill would leak through, found without changing a pixel. */
import { useGapStore } from '../../../stores/useGapStore';
import { renderGapClose, renderGapMap, type LineGap } from '../../../utils/lineGaps';
import { findLineGapsAsync } from '../../../utils/lineGapsAsync';
import { layerId, objectSchema } from '../mcpSchema';
import { ToolError, findLayer, type McpCrop, type McpTool } from '../mcpToolKit';
import { requireIdle } from './commitGuard';
import { pngResult, rectSchema } from './raster';
import { readSketchPixels } from './regions';

/** Openings that get an enlarged picture of their own. */
const CLOSE_UPS = 3;
/** Openings named in the text; all of them are in the structured result. */
const NAMED = 12;

/** A `canvas_preview` crop that shows one opening with its surroundings. */
function cropOf(gap: LineGap, width: number, height: number): McpCrop {
  const side = Math.min(width, height, Math.max(64, gap.width * 8));
  const within = (middle: number, most: number) => Math.max(0, Math.min(most - side, Math.round(middle - side / 2)));
  return { x: within(gap.middle.x, width), y: within(gap.middle.y, height), width: side, height: side };
}

function line(gap: LineGap, i: number, width: number, height: number): string {
  const [a, b] = gap.ends;
  const look = i < CLOSE_UPS ? '' : ` Look with canvas_preview crop ${JSON.stringify(cropOf(gap, width, height))}.`;
  return (
    `${i + 1}. ${gap.kind} (${gap.reason}), ${gap.width} px at (${gap.middle.x},${gap.middle.y}), ` +
    `ends (${a.x},${a.y}) and (${b.x},${b.y}), joins ${gap.areas[0].name} and ${gap.areas[1].name}.${look}`
  );
}

export const gapTools: McpTool[] = [
  {
    name: 'gaps_find',
    title: 'Find gaps in lines',
    description:
      'Before filling: list openings in the lines of a layer up to maxGap px, with place, width and which areas leak together, on a marked picture. Compares strict lines with gaps closed. Changes nothing.',
    schema: objectSchema(
      {
        layerId,
        maxGap: { type: 'integer', minimum: 1, maximum: 20, description: 'Default 8.' },
        area: rectSchema,
        show: { type: 'boolean', description: "Also mark them on the artist's screen. Default true." },
      },
      ['layerId']
    ),
    kind: 'editor',
    async run({ args, ctx, adapter, snapshot, options }) {
      const layer = findLayer(snapshot, args.layerId as string);
      if (layer.type !== 'raster' && layer.type !== 'vector') {
        throw new ToolError(`Layer "${layer.name}" is a ${layer.type} layer. Give a raster or vector layer with lines.`);
      }
      // Reading a layer ends a stroke in progress.
      await requireIdle(adapter, options);
      const historyKey = await adapter.getHistoryKey(ctx.docId);
      const { width, height } = snapshot;
      const maxGap = (args.maxGap as number | undefined) ?? 8;
      const source = await readSketchPixels(adapter, snapshot, layer);
      const result = await findLineGapsAsync(source, width, height, { maxGap });
      if (!result.hasInk) throw new ToolError(`Layer "${layer.name}" has no lines drawn on it. Give the line art layer.`);

      const area = args.area as McpCrop | undefined;
      const gaps = area
        ? result.gaps.filter(
            ({ middle }) =>
              middle.x >= area.x && middle.x < area.x + area.width && middle.y >= area.y && middle.y < area.y + area.height
          )
        : result.gaps;
      if (args.show !== false) {
        const store = useGapStore.getState();
        if (gaps.length) store.show(ctx.docId, { layerId: layer.id, gaps, historyKey });
        else store.clear(ctx.docId);
      }

      const leaks = gaps.filter((g) => g.kind === 'leak').length;
      const text = [
        gaps.length
          ? `${gaps.length} opening(s) up to ${maxGap} px in "${layer.name}", ${leaks} probably unintended.`
          : `No opening up to ${maxGap} px in "${layer.name}".`,
        `Areas: ${result.strictAreas} with the lines as they are, ${result.bridgedAreas} with openings closed.`,
        ...gaps.slice(0, NAMED).map((gap, i) => line(gap, i, width, height)),
        gaps.length > NAMED ? `${gaps.length - NAMED} more are in the structured result.` : '',
        result.omitted ? `${result.omitted} more opening(s) left out; give an area.` : '',
      ].filter(Boolean).join('\n');
      const structured = {
        layerId: layer.id,
        maxGap,
        strictAreas: result.strictAreas,
        bridgedAreas: result.bridgedAreas,
        lineWidth: result.lineWidth,
        gaps: gaps.map((gap, i) => ({ number: i + 1, ...gap })),
        omitted: result.omitted,
      };
      const marked = pngResult(renderGapMap(result, gaps), text, structured);
      const closeUps = gaps
        .slice(0, CLOSE_UPS)
        .map((gap, i) => pngResult(renderGapClose(result, gap, i + 1), '', {}).content[0]);
      return { ...marked, content: [...marked.content, ...closeUps] };
    },
  },
];
