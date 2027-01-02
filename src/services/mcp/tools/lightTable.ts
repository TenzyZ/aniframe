/** `light_table`: other drawings pinned translucent over the canvas as guides for an in-between. */
import {
  MAX_LIGHT_PINS,
  clearLightPins,
  compositeLightPin,
  setLightPin,
  useLightTableStore,
  type LightPin,
} from '../../../stores/useLightTableStore';
import type { Rgba } from '../../../utils/pixelPatch';
import { MCP_LIMITS, frame, layerId, objectSchema, unitInterval, type JsonSchema } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  textResult,
  type McpCrop,
  type McpEditorAdapter,
  type McpEditorSnapshot,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { celAtFrame, withInside } from './compareGuide';
import { requireIdle } from './commitGuard';
import { pngResult } from './raster';

/** The most pixels on a side a pinned drawing is rendered at. */
const DRAWING_SIZE = 2048;

const offset: JsonSchema = { type: 'number', minimum: -MCP_LIMITS.maxCoordinate, maximum: MCP_LIMITS.maxCoordinate };

const pinsOf = (docId: string, snapshot: McpEditorSnapshot): LightPin[] =>
  (useLightTableStore.getState().pins[docId] ?? []).filter((pin) => snapshot.layers.some((l) => l.id === pin.layerId));

const named = (pins: LightPin[], snapshot: McpEditorSnapshot) =>
  pins.map((pin) => ({ ...pin, name: findLayer(snapshot, pin.layerId).name }));

/** `picture` of the document area `area` with the pinned drawings over it, and how many there are. */
export async function overLightTable(
  adapter: McpEditorAdapter,
  docId: string,
  snapshot: McpEditorSnapshot,
  picture: Rgba,
  area: McpCrop
): Promise<{ image: Rgba; shown: number }> {
  const pins = pinsOf(docId, snapshot);
  let image = picture;
  for (const pin of pins) {
    const maxSize = Math.min(DRAWING_SIZE, Math.max(snapshot.width, snapshot.height));
    const drawing = await adapter.groups.storyboard.renderLayers(docId, withInside(snapshot, pin.layerId), maxSize);
    if (!drawing) throw new ToolError('A pinned drawing could not be rendered. The GPU canvas may not be ready.');
    const rgba = { width: drawing.width, height: drawing.height, rgba: new Uint8ClampedArray(drawing.rgba) };
    image = compositeLightPin(image, area, rgba, pin, snapshot.width, snapshot.height);
  }
  return { image, shown: pins.length };
}

async function pictureReply(tool: McpToolContext, text: string) {
  const { adapter, ctx, snapshot, options } = tool;
  const data = { pins: named(pinsOf(ctx.docId, snapshot), snapshot) };
  const rendered = await adapter.renderPreview(ctx.docId, MCP_LIMITS.defaultPreviewSize);
  if (options.isRevoked?.()) throw new ToolError('Agent access was turned off.');
  if (!rendered) return textResult(`${text} The picture could not be rendered.`, data);
  const whole = { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
  const picture = { width: rendered.width, height: rendered.height, rgba: new Uint8ClampedArray(rendered.rgba) };
  const { image } = await overLightTable(adapter, ctx.docId, snapshot, picture, whole);
  return pngResult(image, text, data);
}

/** The layer named by `layerId` or `frame`, if either is given. */
function namedDrawing({ args, snapshot }: McpToolContext): string | undefined {
  if (args.layerId !== undefined && args.frame !== undefined) throw new ToolError('Give layerId or frame, not both.');
  if (args.layerId !== undefined) return findLayer(snapshot, args.layerId as string).id;
  return args.frame === undefined ? undefined : celAtFrame(snapshot, args.frame as number);
}

/** The drawing a `set` call means: the one it names, else the only pinned one. */
function pinTarget(tool: McpToolContext): string | undefined {
  const named = namedDrawing(tool);
  if (named !== undefined) return named;
  const pins = pinsOf(tool.ctx.docId, tool.snapshot);
  return pins.length === 1 ? pins[0].layerId : undefined;
}

const drawing = { layerId, frame };
const placement = {
  ...drawing,
  offsetX: offset,
  offsetY: offset,
  rotation: { type: 'number', minimum: -360, maximum: 360, description: 'Clockwise degrees about canvas centre.' },
  opacity: unitInterval,
} satisfies Record<string, JsonSchema>;

const lightTable: McpTool = {
  name: 'light_table',
  title: 'Light table',
  description: `Pin up to ${MAX_LIGHT_PINS} drawings as translucent guides. Set moves, turns and fades a pin. Clear removes one or all. Get lists pins. Visible in canvas_preview, never exported.`,
  schema: objectSchema({ action: { type: 'string', enum: ['set', 'clear', 'get'] }, ...placement }, ['action']),
  kind: 'editor',
  async run(tool) {
    const { args, ctx, adapter, options, snapshot } = tool;
    const pins = pinsOf(ctx.docId, snapshot);
    if (args.action === 'get') {
      const data = { pins: named(pins, snapshot) };
      return textResult(`${pins.length} drawing(s) on the light table. ${JSON.stringify(data.pins)}`, data);
    }
    if (args.action === 'clear') {
      const id = namedDrawing(tool);
      if (id && !pins.some((pin) => pin.layerId === id)) throw new ToolError('That drawing is not on the light table.');
      clearLightPins(ctx.docId, id);
      return textResult(id ? 'Took the drawing off the light table.' : 'Cleared the light table.');
    }
    const target = pinTarget(tool);
    if (!target) throw new ToolError('Give layerId or frame.');
    const patch = Object.fromEntries(
      (['offsetX', 'offsetY', 'rotation', 'opacity'] as const).flatMap((key) =>
        args[key] === undefined ? [] : [[key, args[key] as number]]
      )
    );
    await requireIdle(adapter, options);
    // During the wait a drawing can go, or a frame get another one: look again.
    const now = { ...tool, snapshot: tool.readSnapshot() };
    let still: string | undefined;
    try {
      still = pinTarget(now);
    } catch {
      still = undefined;
    }
    if (still !== target) {
      throw new ToolError('The drawing to pin changed while waiting. Nothing was changed. Read canvas_state and try again.', {
        retryable: true,
      });
    }
    setLightPin(ctx.docId, target, patch);
    return pictureReply(
      now,
      `Pinned "${findLayer(now.snapshot, target).name}" to the light table. It is a guide, not artwork; nothing in the drawing changed.`
    );
  },
};

export const lightTableTools: McpTool[] = [
  lightTable,
  {
    name: 'light_table_set',
    title: 'Pin drawing',
    description: 'Pin or adjust a light table guide by layerId or current track frame.',
    schema: objectSchema(placement),
    kind: 'editor',
    run: (tool) => lightTable.run({ ...tool, args: { ...tool.args, action: 'set' } }),
  },
  {
    name: 'light_table_clear',
    title: 'Unpin drawing',
    description: 'Remove a light table guide, or all if omitted.',
    schema: objectSchema(drawing),
    kind: 'editor',
    run: (tool) => lightTable.run({ ...tool, args: { ...tool.args, action: 'clear' } }),
  },
];
