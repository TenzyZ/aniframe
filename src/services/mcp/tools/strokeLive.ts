/**
 * `stroke_live`: one stroke drawn in parts, with a real picture of the result after each part, so
 * that an agent can look, take the end back and go on. It stays one undo step throughout: each
 * part takes the agent's own last entry back and commits the whole stroke as it now is.
 */
import { expandStrokeGeometry } from '../compactGeometry';
import { playLive } from '../liveInk';
import type { McpBrushTip, McpStroke } from '../mcpIpc';
import { MCP_LIMITS, layerId, objectSchema, paintColor, revision, unitInterval } from '../mcpSchema';
import { ToolError, type McpTool, type McpToolContext } from '../mcpToolKit';
import { paintTarget } from '../celTargeting';

/** What the dispatcher lends this tool: its stroke preparation and its record of agent changes. */
export interface StrokeKit {
  prepare(args: Record<string, unknown>): Promise<{ strokes: McpStroke[]; tips: McpBrushTip[] }>;
  /** The artist saw the ink grow: input until now changed nothing. */
  shown(): void;
  /** Takes back this agent's latest change, if it is the history entry `entry`. */
  takeBack(entry: string): Promise<boolean>;
}

declare module '../mcpToolKit' {
  interface McpToolContext {
    strokeKit?: StrokeKit;
  }
}

type Point = { x: number; y: number; pressure?: number };

interface OpenStroke {
  docId: string;
  layerId: string;
  tool: 'ink' | 'pen' | 'pencil' | 'brush' | 'eraser';
  color: string;
  size: number;
  opacity: number;
  points: Point[];
  /** The history entry that holds the stroke, or null while it is not on the canvas. */
  entry: string | null;
}

/** By connection and client, so each agent has one and none outlives its access. */
const open = new Map<string, OpenStroke>();

const NOTE = 'This picture is the drawing as it now is; the moving nib is only for the artist.';
const DEFAULT_SIZE = 4;

const entryOf = async ({ adapter, ctx }: McpToolContext) => (await adapter.getHistoryKey(ctx.docId)).split(':')[1] ?? '';

const lengthOf = (points: Point[]) =>
  points.reduce((n, p, i) => (i ? n + Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y) : 0), 0);

/** The stroke as `draw_strokes` would take it. While it is open its end stays blunt. */
function strokeArgs(stroke: OpenStroke, finished: boolean): Record<string, unknown> {
  const { tool, color, size, opacity, points } = stroke;
  const base = { tool, color, size, opacity };
  if (finished) return { strokes: [{ ...base, points }] };
  if (tool === 'ink') {
    const start = Math.min(2 * size, 0.12 * lengthOf(points));
    return { strokes: [{ ...base, points, taper: [start, 0] }] };
  }
  return { strokes: [{ ...base, points: points.map((p) => ({ pressure: 1, ...p })) }] };
}

function parsePoints(value: unknown): Point[] {
  return (expandStrokeGeometry({ strokes: [{ points: value }] }).strokes as Array<{ points: Point[] }>)[0].points;
}

/** Replaces what is on the canvas of the open stroke with `stroke`, or with nothing. */
async function redraw(
  tool: McpToolContext,
  stroke: OpenStroke,
  { finished = false, from = Number.MAX_VALUE, remove = false } = {}
) {
  const { ctx, adapter, options, strokeKit } = tool;
  const { layer } = paintTarget(adapter, tool.readSnapshot(), stroke.layerId);
  const prepared = remove ? null : await strokeKit!.prepare(strokeArgs(stroke, finished));
  const live = prepared
    ? await playLive({ adapter, options, ctx, from, parts: [{ layerId: layer.id, strokes: prepared.strokes }] })
    : null;
  try {
    if (live?.played) strokeKit!.shown();
    let takenBack = false;
    if (stroke.entry !== null) {
      takenBack = await strokeKit!.takeBack(stroke.entry);
      if (!takenBack) throw new ToolError('The drawing changed meanwhile, so the stroke stays as it is.');
      stroke.entry = null;
    }
    if (!prepared) return { layer, takenBack, modified: false, entryId: null };
    const receipt = await adapter
      .paintTransaction({
        ...ctx,
        historyKey: await adapter.getHistoryKey(ctx.docId),
        operations: [{ tool: 'draw_strokes', params: { layerId: layer.id, strokes: prepared.strokes } }],
        tips: prepared.tips,
      })
      .catch((err: unknown) => {
        const reason = (err instanceof Error ? err.message : String(err)).replace(/^Step 1: /, '');
        const off = takenBack ? ' The open stroke is off the canvas for now; add or finish puts it back.' : '';
        throw new ToolError(`The stroke was not drawn: ${reason}.${off}`.replace(/\.\./g, '.'), { retryable: true });
      });
    stroke.entry = receipt.entryId;
    return { layer, takenBack, modified: receipt.modified, entryId: receipt.entryId };
  } finally {
    live?.end();
  }
}

export const strokeLiveTools: McpTool[] = [
  {
    name: 'stroke_live',
    title: 'Draw a stroke in parts',
    description:
      'Draw one stroke in parts and look after each: start with its first points, add more, back takes the last count points off, then finish or cancel. Each reply shows the real result so far. One undo step.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        action: { type: 'string', enum: ['start', 'add', 'back', 'finish', 'cancel'] },
        layerId: { ...layerId, description: 'start only.' },
        tool: { type: 'string', enum: ['ink', 'pen', 'pencil', 'brush', 'eraser'], description: 'start only. Default ink.' },
        color: { ...paintColor, description: 'start only.' },
        size: { type: 'number', minimum: MCP_LIMITS.minBrushSize, maximum: MCP_LIMITS.maxBrushSize },
        opacity: unitInterval,
        points: {
          type: 'array',
          minItems: 1,
          maxItems: 256,
          description: '[x,y] or [x,y,pressure].',
          items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3 },
        },
        count: { type: 'integer', minimum: 1, maximum: 4096 },
      },
      ['expectedRevision', 'action']
    ),
    kind: 'write',
    batch: false,
    async run(tool) {
      const { ctx, args, adapter, snapshot, finishWrite, finishPaint } = tool;
      const action = args.action as 'start' | 'add' | 'back' | 'finish' | 'cancel';
      const owner = `${ctx.sessionId}:${ctx.clientId ?? ''}`;
      /** `finishPaint` records the history entry the commit named, which `finishWrite` cannot. */
      const answer = (summary: string, done: Awaited<ReturnType<typeof redraw>> | null) => {
        const text = `${summary} ${NOTE}`;
        if (done?.modified) return finishPaint(done, done.layer, text, text);
        const taken = done?.takenBack ?? false;
        return finishWrite(text, taken ? [done!.layer.id] : [], { modified: taken }, taken);
      };

      if (action === 'start') {
        if (typeof args.layerId !== 'string' || !args.points) throw new ToolError('start needs layerId and points.');
        const kind = (args.tool as OpenStroke['tool'] | undefined) ?? 'ink';
        const stroke: OpenStroke = {
          docId: ctx.docId,
          layerId: paintTarget(adapter, snapshot, args.layerId).layer.id,
          tool: kind,
          color: (args.color as string | undefined) ?? (kind === 'ink' ? '#000000' : adapter.getColors().foreground),
          size: (args.size as number | undefined) ?? DEFAULT_SIZE,
          opacity: (args.opacity as number | undefined) ?? (kind === 'pencil' ? 0.65 : 1),
          points: parsePoints(args.points),
          entry: null,
        };
        // A stroke left open stays as it was drawn.
        open.delete(owner);
        const done = await redraw(tool, stroke, { from: 0 });
        open.set(owner, stroke);
        return answer(`Started a stroke with ${stroke.points.length} point(s).`, done);
      }

      const stroke = open.get(owner);
      if (!stroke || stroke.docId !== ctx.docId) {
        open.delete(owner);
        throw new ToolError('No stroke is open. Use action start.');
      }
      if (stroke.entry !== null && (await entryOf(tool)) !== stroke.entry) {
        open.delete(owner);
        const stays = 'Something else changed the drawing since the last part, so the stroke stays as it is and is closed';
        if (action === 'finish') return answer(`${stays}, without the tapered end.`, null);
        throw new ToolError(`${stays}. Nothing was changed now; start a new stroke.`);
      }

      if (action === 'cancel') {
        const done = await redraw(tool, stroke, { remove: true });
        open.delete(owner);
        return answer('Took the stroke back.', done);
      }

      const before = stroke.points;
      let from = Number.MAX_VALUE;
      if (action === 'add') {
        if (!args.points) throw new ToolError('add needs points.');
        const more = parsePoints(args.points);
        if (before.length + more.length > MCP_LIMITS.maxPointsTotal) {
          throw new ToolError(`A stroke can have at most ${MCP_LIMITS.maxPointsTotal} points.`);
        }
        stroke.points = [...before, ...more];
        from = lengthOf(before);
      } else if (action === 'back') {
        const count = (args.count as number | undefined) ?? 1;
        if (count >= before.length) throw new ToolError(`The stroke has ${before.length} point(s). To remove all of it use cancel.`);
        stroke.points = before.slice(0, -count);
      }
      let done;
      try {
        done = await redraw(tool, stroke, { finished: action === 'finish', from });
      } catch (err) {
        // Still on the canvas as it was, so the points are too.
        if (stroke.entry !== null) stroke.points = before;
        throw err;
      }
      if (action === 'finish') open.delete(owner);
      const summary = {
        add: `The stroke now has ${stroke.points.length} points.`,
        back: `Took points off; ${stroke.points.length} are left.`,
        finish: `Finished the stroke of ${stroke.points.length} points. It is one undo step.`,
      }[action];
      return answer(summary, done);
    },
  },
];
