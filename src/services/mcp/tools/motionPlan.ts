/** `motion_plan`: arcs, ground lines, spacing marks and pose numbers over the canvas. Never artwork. */
import {
  MARK_KINDS,
  clearMotionPlan,
  emptyPlan,
  markShapes,
  paintShapes,
  spacingDistances,
  updatePlan,
  useMotionPlanStore,
  type MarkKind,
  type MotionPlan,
} from '../../../stores/useMotionPlanStore';
import { MCP_LIMITS, coordinate, objectSchema, type JsonSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool } from '../mcpToolKit';
import { pngResult } from './raster';

const pointList = (minItems: number): JsonSchema => ({
  type: 'array',
  minItems,
  maxItems: 256,
  items: { type: 'array', items: coordinate, minItems: 2, maxItems: 2 },
});
const label: JsonSchema = { type: 'string', maxLength: 24 };
const list = (item: JsonSchema): JsonSchema => ({ type: 'array', maxItems: 64, items: item });

/** What is planned, in words: the picture cannot write labels, and distances are what matters. */
function describe(plan: MotionPlan): string {
  const counts = MARK_KINDS.filter((kind) => plan[kind].length).map(
    (kind) => `${plan[kind].length} ${kind}${plan.show[kind] ? '' : ' (hidden)'}`
  );
  const spacing = plan.spacing.map(
    (mark, i) => `Spacing ${mark.label || i + 1}: ${spacingDistances(mark).join(', ')} px between neighbours.`
  );
  const labels = [...plan.arcs, ...plan.ground].flatMap((mark) => (mark.label ? [mark.label] : []));
  return [
    counts.length ? `Marks: ${counts.join(', ')}.` : 'There are no marks.',
    ...spacing,
    labels.length ? `Labels: ${labels.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

export const motionPlanTools: McpTool[] = [
  {
    name: 'motion_plan',
    title: 'Plan motion',
    description:
      'Draw temporary planning marks over the canvas: arcs, ground lines, spacing marks (positions along a move), numbered poses. A given kind replaces that kind. show switches kinds on or off; clear removes all. Never saved in the artwork or exported.',
    schema: objectSchema({
      arcs: list(objectSchema({ points: pointList(2), label }, ['points'])),
      ground: list(objectSchema({ points: pointList(2), label }, ['points'])),
      spacing: list(objectSchema({ points: pointList(2), label }, ['points'])),
      poses: list(
        objectSchema(
          { x: coordinate, y: coordinate, number: { type: 'integer', minimum: 0, maximum: 999 }, frame: { type: 'integer', minimum: 0, maximum: MCP_LIMITS.maxFrames - 1 } },
          ['x', 'y', 'number']
        )
      ),
      show: objectSchema({ arcs: { type: 'boolean' }, ground: { type: 'boolean' }, spacing: { type: 'boolean' }, poses: { type: 'boolean' } }),
      clear: { type: 'boolean' },
    }),
    kind: 'editor',
    async run(tool) {
      const { args, ctx, adapter, options } = tool;
      if (args.clear) clearMotionPlan(ctx.docId);
      const given = MARK_KINDS.filter((kind) => args[kind] !== undefined);
      const show = args.show as Partial<Record<MarkKind, boolean>> | undefined;
      if (given.length || show) {
        updatePlan(ctx.docId, (plan) => ({
          ...plan,
          ...Object.fromEntries(given.map((kind) => [kind, args[kind]])),
          // A kind just given is shown, unless the same call hides it.
          show: { ...plan.show, ...Object.fromEntries(given.map((kind) => [kind, true])), ...show },
        }));
      }

      const plan = useMotionPlanStore.getState().plans[ctx.docId] ?? emptyPlan();
      const image = await adapter.renderPreview(ctx.docId, MCP_LIMITS.maxPreviewSize);
      // The marks are up by now, so only lost access stops the picture, not an artist at work.
      if (options.isRevoked?.()) throw new ToolError('Agent access was turned off.');
      const snapshot = tool.readSnapshot();
      if (!image) return textResult(`${describe(plan)} The picture could not be rendered.`, { show: plan.show });
      // A copy: the marks go on the picture for the reply and nowhere else.
      const marked = { width: image.width, height: image.height, rgba: new Uint8ClampedArray(image.rgba) };
      const scale = image.width / snapshot.width;
      paintShapes(marked, markShapes(plan, image.frame, (x, y) => ({ x: x * scale, y: y * scale })));
      return pngResult(
        marked,
        `${describe(plan)} The picture shows ${image.frame === null ? 'the canvas' : `frame ${image.frame}`} with the marks. ` +
          'They are not artwork: nothing was drawn, saved or changed.',
        { frame: image.frame, show: plan.show, counts: Object.fromEntries(MARK_KINDS.map((kind) => [kind, plan[kind].length])) }
      );
    },
  },
];
