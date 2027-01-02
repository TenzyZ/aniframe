/** `compare_guide`: an approved reference or another drawing laid over the current one, with head proportions. */
import { getFolderDescendantIds } from '../../../hooks/layerManager/layerTreeOps';
import {
  alignment,
  guideShapes,
  proportions,
  removeCompareGuide,
  setCompareGuide,
  tintPicture,
  useCompareGuideStore,
  type CompareGuide,
  type HeadMarks,
} from '../../../stores/useCompareGuideStore';
import { paintShapes } from '../../../stores/useMotionPlanStore';
import { getActiveTrackId, listAnimationTracks } from '../../../utils/animationEngine';
import { shrinkRgba, type Rgba } from '../../../utils/pixelPatch';
import { compositeOver } from '../../../utils/scene3dMath';
import { MCP_LIMITS, coordinate, docPoint, frame, layerId, objectSchema, unitInterval } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  requireTimeline,
  textResult,
  type McpEditorSnapshot,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { requireIdle } from './commitGuard';
import { pngResult } from './raster';
import { readReference, requireShared } from './references';

const mark = { type: 'array', items: coordinate, minItems: 2, maxItems: 2 } as const;
const marks = (description: string) => ({
  ...objectSchema({ top: mark, chin: mark, eyes: mark, jawLeft: mark, jawRight: mark }, ['top', 'chin']),
  description,
});

/** The most pixels on a side kept of the picture compared with. */
const SOURCE_SIZE = 2048;
const DEFAULT_OPACITY = 0.35;

const ASK =
  'Give source (top and chin of the skull, and eyes, jawLeft, jawRight) in the pixels of the picture compared with, ' +
  'and target, the same marks in the current drawing. Look first (reference_view or canvas_preview). Nothing was guessed or changed.';

function checkHead(head: HeadMarks, name: string): HeadMarks {
  if (Math.hypot(head.chin[0] - head.top[0], head.chin[1] - head.top[1]) < 1) {
    throw new ToolError(`${name}.top and ${name}.chin are the same point. Nothing was changed.`);
  }
  return head;
}

/** Only these layers, on a clear ground, in document pixels for the source marks. */
async function drawingPicture(tool: McpToolContext, ids: string[], what: string) {
  const { adapter, ctx, snapshot } = tool;
  const maxSize = Math.min(SOURCE_SIZE, Math.max(snapshot.width, snapshot.height));
  const image = await adapter.groups.storyboard.renderLayers(ctx.docId, ids, maxSize);
  if (!image) throw new ToolError('The drawing could not be rendered. The GPU canvas may not be ready.');
  if (!image.rgba.some((value, i) => i % 4 === 3 && value > 0)) throw new ToolError(`${what} has nothing painted.`);
  return {
    picture: { width: image.width, height: image.height, rgba: new Uint8ClampedArray(image.rgba) },
    pixelsPerUnit: image.width / snapshot.width,
  };
}

/** A layer and, for a folder, what is inside it; what the artist hid in there stays hidden. */
export const withInside = (snapshot: McpEditorSnapshot, layerId: string): string[] => [
  layerId,
  ...getFolderDescendantIds(snapshot.layers, layerId).filter((id) => snapshot.layers.some((l) => l.id === id && l.visible)),
];

/** The drawing shown at a frame of the current track. */
export function celAtFrame(snapshot: McpEditorSnapshot, at: number): string {
  const timeline = requireTimeline(snapshot);
  const trackId = getActiveTrackId(timeline);
  const cel = listAnimationTracks(timeline).find((track) => track.id === trackId)?.cels[at];
  if (!cel || !snapshot.layers.some((l) => l.id === cel)) {
    throw new ToolError(`Frame ${at} has no drawing on the current track. Nothing was changed.`);
  }
  return cel;
}

/** The picture compared with: a shared reference, a layer, or the drawing at a frame of the current track. */
async function loadSource(tool: McpToolContext): Promise<{ picture: Rgba; pixelsPerUnit: number; fromReferences: boolean }> {
  const { args, snapshot } = tool;
  if (args.referenceId !== undefined) {
    const { picture } = await readReference({ ...tool, args: { id: args.referenceId } });
    const small = shrinkRgba(picture, SOURCE_SIZE);
    return { picture: small, pixelsPerUnit: small.width / picture.width, fromReferences: true };
  }
  if (args.layerId !== undefined) {
    const layer = findLayer(snapshot, args.layerId as string);
    return { ...(await drawingPicture(tool, withInside(snapshot, layer.id), `"${layer.name}"`)), fromReferences: false };
  }
  const at = args.frame as number;
  const cel = celAtFrame(snapshot, at);
  return { ...(await drawingPicture(tool, withInside(snapshot, cel), `Frame ${at}`)), fromReferences: false };
}

/** The differences in one plain sentence; percent means percent of the head's height. */
function sentence(source: HeadMarks, target: HeadMarks, other: string) {
  const [a, b] = [proportions(source), proportions(target)];
  const difference: { eyeHeight?: number; jawWidth?: number } = {};
  const parts: string[] = [];
  if (a.eyeHeight !== undefined && b.eyeHeight !== undefined) {
    const by = (difference.eyeHeight = Math.round((b.eyeHeight - a.eyeHeight) * 10) / 10);
    parts.push(Math.abs(by) < 1 ? 'eyes sit at the same height' : `eyes sit ${Math.abs(by)} % ${by > 0 ? 'lower' : 'higher'}`);
  }
  if (a.jawWidth !== undefined && b.jawWidth !== undefined) {
    const by = (difference.jawWidth = Math.round((b.jawWidth - a.jawWidth) * 10) / 10);
    parts.push(Math.abs(by) < 1 ? 'the jaw is as wide' : `the jaw is ${Math.abs(by)} % ${by > 0 ? 'wider' : 'narrower'}`);
  }
  const text = parts.length
    ? `Compared with ${other}: ${parts.join(' and ')} (percent of head height).`
    : 'Give eyes, jawLeft and jawRight in both source and target to get the differences.';
  return { source: a, target: b, difference, text };
}

async function reply(tool: McpToolContext, guide: CompareGuide) {
  const { adapter, ctx, snapshot, options } = tool;
  const rendered = await adapter.renderPreview(ctx.docId, MCP_LIMITS.maxPreviewSize);
  // The guide is up by now, so only lost access or sharing stops the picture, not an artist at work.
  if (options.isRevoked?.()) throw new ToolError('Agent access was turned off.');
  if (guide.fromReferences) requireShared(tool);
  const compared = sentence(guide.source, guide.target, guide.fromReferences ? 'the reference' : 'the other drawing');
  const { scale, degrees, toSource } = alignment(guide);
  const data = {
    source: compared.source,
    target: compared.target,
    difference: compared.difference,
    scale: Math.round(scale * 1000) / 1000,
    turnedDegrees: Math.round(degrees * 10) / 10,
    opacity: guide.opacity,
    lines: guide.lines,
    visible: guide.visible,
    offset: guide.offset,
  };
  const words = `${compared.text} The guide is not artwork and nothing was changed in the drawing.` +
    (guide.visible ? '' : ' It is hidden on the artist\'s screen.');
  if (!rendered) return textResult(`${words} The picture could not be rendered.`, data);

  const k = rendered.width / snapshot.width;
  const sampled = new Uint8ClampedArray(rendered.rgba.length);
  for (let y = 0; y < rendered.height; y++) {
    for (let x = 0; x < rendered.width; x++) {
      const p = toSource((x + 0.5) / k, (y + 0.5) / k);
      const u = Math.floor(p.x * guide.pixelsPerUnit);
      const v = Math.floor(p.y * guide.pixelsPerUnit);
      if (u < 0 || v < 0 || u >= guide.image.width || v >= guide.image.height) continue;
      const from = (v * guide.image.width + u) * 4;
      sampled.set(guide.image.rgba.subarray(from, from + 4), (y * rendered.width + x) * 4);
    }
  }
  const image = {
    width: rendered.width,
    height: rendered.height,
    rgba: compositeOver(new Uint8ClampedArray(rendered.rgba), sampled, guide.opacity),
  };
  paintShapes(image, guideShapes(guide, (x, y) => ({ x: x * k, y: y * k })));
  return pngResult(image, `${words} Blue is the picture compared with, red are the marks of this drawing.`, data);
}

export const compareGuideTools: McpTool[] = [
  {
    name: 'compare_guide',
    title: 'Compare proportions',
    description:
      'Check a character stays the same: lay a shared reference (referenceId) or another drawing (layerId or frame) over this one, aligned from skull top to chin, with lines for eyes and jaw, and get the differences in percent. Changes no drawing. clear removes it.',
    schema: objectSchema({
      referenceId: { type: 'string', minLength: 1, maxLength: 200 },
      layerId,
      frame,
      source: marks('[x,y] marks in the picture compared with, in its own pixels.'),
      target: marks('The same marks in the current drawing.'),
      opacity: unitInterval,
      lines: { type: 'boolean' },
      visible: { type: 'boolean' },
      offset: docPoint,
      clear: { type: 'boolean' },
    }),
    kind: 'editor',
    async run(tool) {
      const { args, ctx, adapter, options } = tool;
      if (args.clear) {
        removeCompareGuide(ctx.docId);
        return textResult('The comparison guide is removed.');
      }
      const chosen = [args.referenceId, args.layerId, args.frame].filter((value) => value !== undefined).length;
      if (chosen > 1) throw new ToolError('Give one of referenceId, layerId or frame.');
      const existing = useCompareGuideStore.getState().guides[ctx.docId];
      const source = args.source as HeadMarks | undefined;
      const target = args.target as HeadMarks | undefined;
      if (chosen ? !source || !target : !existing) {
        throw new ToolError(chosen ? ASK : `Give referenceId, layerId or frame. ${ASK}`);
      }
      // A guide made from a reference is one of the artist's pictures, used only while they share them.
      if (!chosen && existing.fromReferences) requireShared(tool);
      if (source) checkHead(source, 'source');
      if (target) checkHead(target, 'target');

      const loaded = chosen ? await loadSource(tool) : null;
      await requireIdle(adapter, options);
      tool.readSnapshot();
      if (loaded?.fromReferences) requireShared(tool);

      // Read again: the artist may have hidden or removed it while the picture loaded.
      const current = useCompareGuideStore.getState().guides[ctx.docId];
      if (!loaded && !current) throw new ToolError('The artist removed the comparison guide. Nothing was changed.');
      const guide: CompareGuide = {
        ...(loaded
          ? { image: tintPicture(loaded.picture), pixelsPerUnit: loaded.pixelsPerUnit, fromReferences: loaded.fromReferences }
          : current!),
        source: source ?? current!.source,
        target: target ?? current!.target,
        offset: (args.offset as { x: number; y: number } | undefined) ?? (loaded ? { x: 0, y: 0 } : current!.offset),
        opacity: (args.opacity as number | undefined) ?? current?.opacity ?? DEFAULT_OPACITY,
        lines: (args.lines as boolean | undefined) ?? current?.lines ?? true,
        visible: (args.visible as boolean | undefined) ?? (loaded ? true : current!.visible),
      };
      setCompareGuide(ctx.docId, guide);
      return reply(tool, guide);
    },
  },
];
