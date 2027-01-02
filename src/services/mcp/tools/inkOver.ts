/**
 * `ink_over`: pen lines that follow a pencil sketch. The agent says which lines matter and roughly
 * where they run; each is moved to the middle of the pencil marks beside it and drawn as one clean,
 * editable stroke above the sketch.
 */
import type { AnimationTimeline, LayerItem, VectorKnot, VectorStroke } from '../../../types/editor';
import { exposeWithSketch, getInkedSketchId, getShownFrames, getTimelineCelIds, listAnimationTracks, newInkCelId } from '../../../utils/animationEngine';
import { tessellateStroke } from '../../../utils/vectorEngine';
import { playLive, type LivePlay } from '../liveInk';
import { inkOver, type InkStroke, type InkedLine, type Pt, type RoughLine } from '../../../utils/inkOver';
import { MCP_LIMITS, layerId, objectSchema, paintColor, revision, unitInterval } from '../mcpSchema';
import {
  ToolError,
  findLayer,
  isBackgroundLayer,
  isLockedWithAncestors,
  type McpEditorSnapshot,
  type McpTool,
  type McpToolContext,
} from '../mcpToolKit';
import { isSketchLocked } from '../sketchLock';
import { guardCommit } from './commitGuard';
import { addStrokes, bounded, pointCount, vectorDestination, type VectorExtras } from './vector';

const NOTHING = 'Nothing was changed.';
/** What the engine lets one vector layer hold (`vector_layer.rs`), as for `line_trace`. */
const MAX_STROKES = 5_000;
const MAX_POINTS = 200_000;
/** All rough paths together, so that one call cannot keep the app busy. */
const MAX_PATH = 200_000;

interface WireLine {
  points: Pt[];
  width?: number;
  color?: string;
  closed?: boolean;
}

function roughLines(lines: WireLine[]): RoughLine[] {
  let length = 0;
  return lines.map(({ points, width, closed }, i) => {
    points.forEach(([x, y], n) => {
      if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= MCP_LIMITS.maxCoordinate)) {
        throw new ToolError(`lines[${i}].points[${n}] is out of range. ${NOTHING}`);
      }
      if (n) length += Math.hypot(x - points[n - 1][0], y - points[n - 1][1]);
    });
    if (length > MAX_PATH) throw new ToolError(`Those paths are over ${MAX_PATH} px together. Send fewer lines. ${NOTHING}`);
    return { points, width: width ?? 4, closed };
  });
}

const hundredth = (v: number) => Math.round(v * 100) / 100;

function vectorStroke({ knots, closed }: InkStroke, width: number, color: string, target: string): VectorStroke {
  const handle = ([x, y]: Pt) => ({ x: hundredth(x), y: hundredth(y) });
  return bounded({
    id: '',
    layerId: target,
    tool: 'pen',
    curveType: 'bezier',
    closed,
    knots: knots.map(
      (k): VectorKnot => ({
        x: hundredth(k.x),
        y: hundredth(k.y),
        width: hundredth(k.width),
        pressure: Math.min(1, hundredth(k.width / width)),
        timestamp: 0,
        ...(k.in ? { handleIn: handle(k.in) } : {}),
        ...(k.out ? { handleOut: handle(k.out) } : {}),
      })
    ),
    color,
    baseWidth: width,
    opacity: 1,
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
  });
}

/** What the agent should know about one line, counted from 1, or null when all of it was drawn. */
function problem(line: InkedLine, index: number, reach: number): string | null {
  if (line.strokes.length && !line.skipped.length) return null;
  const distances = line.skipped.flatMap((s) => (s.nearest === null ? [] : [s.nearest]));
  const nearest = distances.length ? ` (nearest ${Math.round(Math.min(...distances))} px)` : '';
  if (line.strokes.length) {
    const at = (p: Pt) => `(${Math.round(p[0])},${Math.round(p[1])})`;
    const where = line.skipped.slice(0, 4).map((s) => `${at(s.from)} to ${at(s.to)}`);
    return `Line ${index}: left out ${where.join(', ')}, no pencil there${nearest}.`;
  }
  const why = !line.skipped.length || line.support >= 0.4
    ? 'it is too short'
    : line.support < 0.05
      ? `no pencil within ${reach} px${nearest}`
      : `only ${Math.round(line.support * 100)}% of it has pencil within ${reach} px${nearest}`;
  return `Line ${index} was not drawn: ${why}.`;
}

/** The whole canvas pixels the strokes cover. */
function boxOf(strokes: VectorStroke[], canvas: McpEditorSnapshot) {
  const clamp = (v: number, most: number) => Math.max(0, Math.min(most, v));
  const x = clamp(Math.floor(Math.min(...strokes.map((s) => s.bounds.minX))), canvas.width - 1);
  const y = clamp(Math.floor(Math.min(...strokes.map((s) => s.bounds.minY))), canvas.height - 1);
  const right = clamp(Math.ceil(Math.max(...strokes.map((s) => s.bounds.maxX))), canvas.width);
  const bottom = clamp(Math.ceil(Math.max(...strokes.map((s) => s.bounds.maxY))), canvas.height);
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}

/** Whether the sketch fades under its new lines: not if it already is as faint or not the agent's to change. */
function fading({ args }: McpToolContext, snapshot: McpEditorSnapshot, sketchId: string) {
  const sketch = findLayer(snapshot, sketchId);
  const wanted = (args.sketchOpacity as number | undefined) ?? 0.3;
  const percent = (v: number) => `${Math.round(v * 100)}%`;
  const kept = (why: string) => ({
    opacity: sketch.opacity,
    faded: false,
    note: `${why}, so the sketch stays at ${percent(sketch.opacity)}.`,
  });
  if (sketch.opacity <= wanted) {
    return { opacity: sketch.opacity, faded: false, note: `The sketch is at ${percent(sketch.opacity)} opacity.` };
  }
  if (isBackgroundLayer(sketch)) return kept('The Background paper layer is reserved for the artist');
  if (isLockedWithAncestors(snapshot, sketch)) return kept('The artist has locked it');
  if (isSketchLocked(snapshot.docId, sketch.id)) return kept('sketch_lock protects it');
  return { opacity: wanted, faded: true, note: `The sketch is now at ${percent(wanted)} opacity.` };
}

/** The timeline drawings that are this layer or a folder around it. */
function drawingsAround(snapshot: McpEditorSnapshot, layerId: string | null): string {
  const drawings = new Set(snapshot.timeline ? getTimelineCelIds(snapshot.timeline) : []);
  const around: string[] = [];
  for (let id = layerId; id; id = snapshot.layers.find((l) => l.id === id)?.parentId ?? null) {
    if (drawings.has(id)) around.push(id);
  }
  return around.join();
}

const onHiddenTrack = (timeline: AnimationTimeline, layerId: string) =>
  listAnimationTracks(timeline).some((track) => track.hidden && Object.values(track.cels).includes(layerId));

/** Frames as "0-2, 5". */
function ranges(frames: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const first = frames[i];
    while (frames[i + 1] === frames[i] + 1) i++;
    out.push(first === frames[i] ? `${first}` : `${first}-${frames[i]}`);
  }
  return out.join(', ') || 'none';
}

interface Place {
  target: ReturnType<typeof vectorDestination>;
  /** New timing, when the ink drawing has to be put on the sketch's frames. */
  timeline?: AnimationTimeline;
  cel?: { trackId: string; track: string; frames: number[]; realigned: boolean };
  /** The ink is kept in the drawing folder of the sketch. */
  inFolder?: boolean;
}

/**
 * Where the lines go, so that they show on the frames where the sketch shows and on no others. A
 * drawing that is itself on the timeline gets a vector cel held like it; a sketch inside a drawing
 * folder gets a layer in that folder; anything else is as for a still picture.
 */
function placeInk(tool: McpToolContext, sketch: LayerItem): Place {
  const { args, snapshot, adapter } = tool;
  const { timeline, layers } = snapshot;
  const wanted = args.newLayer as { name: string; aboveLayerId?: string } | undefined;
  const targetId = args.targetLayerId as string | undefined;
  const shown = timeline ? getShownFrames(timeline, layers, sketch.id) : null;
  const isDrawing = Boolean(timeline && getTimelineCelIds(timeline).includes(sketch.id));

  if (shown?.length === 0) {
    throw new ToolError(
      `"${sketch.name}" is on no frame, so no ink could follow it. Put it on a frame with cel_assign first. ${NOTHING}`
    );
  }
  if (timeline && shown && onHiddenTrack(timeline, sketch.id)) {
    throw new ToolError(`"${sketch.name}" is on a hidden animation track. Show it with track_update first. ${NOTHING}`);
  }

  /** A vector layer of the timeline is often not on screen, which `requireEditableLayer` refuses. */
  const usable = (layer: LayerItem, instead: string) => {
    if (isLockedWithAncestors(snapshot, layer)) {
      throw new ToolError(`Layer "${layer.name}" is locked by the artist. ${NOTHING} ${instead}`);
    }
    if (!adapter.isLayerEffectivelyVisible(layer.id) || onHiddenTrack(timeline!, layer.id)) {
      throw new ToolError(`Layer "${layer.name}" or its track is hidden. ${NOTHING} ${instead}`);
    }
  };
  const follow = (inkId: string, existed: boolean): Pick<Place, 'timeline' | 'cel'> => {
    const exposure = exposeWithSketch(timeline!, sketch.id, inkId);
    if (exposure === 'unassigned') throw new ToolError(`"${sketch.name}" is on no frame. ${NOTHING}`);
    if (exposure === 'full') {
      throw new ToolError(`No animation track is left for the ink. Delete an unused track first. ${NOTHING}`);
    }
    const moved = exposure.timeline !== timeline;
    return {
      ...(moved ? { timeline: exposure.timeline } : {}),
      cel: { trackId: exposure.trackId, track: exposure.trackName, frames: exposure.frames, realigned: existed && moved },
    };
  };

  if (targetId !== undefined) {
    if (!shown) return { target: vectorDestination({ ...tool, args: { layerId: targetId } }) };
    const target = findLayer(snapshot, targetId);
    if (target.type !== 'vector') {
      throw new ToolError(`Layer "${target.name}" is a ${target.type} layer. Strokes live on vector layers. ${NOTHING}`);
    }
    usable(target, 'Leave targetLayerId out for a new ink layer.');
    if (isDrawing && getInkedSketchId(target.id) === sketch.id) return { target: { id: target.id }, ...follow(target.id, true) };
    const theirs = getShownFrames(timeline!, layers, target.id);
    if (theirs?.join() !== shown.join()) {
      const where = theirs ? `shows on frames ${ranges(theirs)}` : 'is not part of the timeline and shows on every frame';
      throw new ToolError(
        `Layer "${target.name}" ${where}, but the sketch shows on frames ${ranges(shown)}. ${NOTHING} ` +
          'Leave targetLayerId out for ink that follows the sketch.'
      );
    }
    return { target: { id: target.id } };
  }

  // The sketch's earlier ink takes the new lines too, unless a new layer is asked for.
  if (isDrawing && !wanted) {
    const earlier = layers.find((l) => l.type === 'vector' && getInkedSketchId(l.id) === sketch.id);
    if (earlier) {
      usable(earlier, 'Give newLayer for another ink layer.');
      return { target: { id: earlier.id }, ...follow(earlier.id, true) };
    }
  }

  const newLayer = { name: wanted?.name ?? 'Ink', aboveLayerId: wanted?.aboveLayerId ?? sketch.id };
  const { request } = vectorDestination({ ...tool, args: { newLayer } });
  if (!timeline) return { target: { request: request! } };
  const beside = findLayer(snapshot, newLayer.aboveLayerId).parentId ?? null;
  if (drawingsAround(snapshot, beside) !== drawingsAround(snapshot, sketch.parentId ?? null)) {
    throw new ToolError(`A layer there would not show on the same frames as the sketch. Leave aboveLayerId out. ${NOTHING}`);
  }
  if (!isDrawing) return { target: { request: request! }, inFolder: shown !== null };
  const id = newInkCelId(sketch.id);
  return { target: { request: { ...request!, id } }, ...follow(id, false) };
}

/** Shows the lines being drawn before they are saved, where there is a layer to show them on at full strength. */
async function show(tool: McpToolContext, made: VectorStroke[], targetId: string | undefined, sketch: LayerItem): Promise<LivePlay> {
  const { adapter, options, ctx } = tool;
  const announce = () => options.onCursor?.(made.map((s) => s.knots));
  // A new layer is not in the engine yet; the sketch below it serves, unless it is faded already.
  const layer = targetId ?? (sketch.opacity > 0.99 ? sketch.id : undefined);
  if (layer === undefined) {
    announce();
    return { played: false, end: () => {} };
  }
  const strokes = made.map((s) => ({
    color: s.color,
    size: s.baseWidth,
    opacity: 1,
    ink: true,
    points: tessellateStroke(s, 4).map((k) => ({ x: k.x, y: k.y, pressure: Math.min(1, k.width / s.baseWidth) })),
  }));
  const play = await playLive({ adapter, options, ctx, announce, parts: [{ layerId: layer, strokes }] });
  // Input while the lines were shown changed nothing, or the play would have stopped.
  if (play.played) tool.strokeKit?.shown();
  return play;
}

export const inkOverTools: McpTool[] = [
  {
    name: 'ink_over',
    title: 'Ink over a sketch',
    description:
      'Draw clean pen lines over a pencil sketch (layerId): give each line that matters as a rough path. It moves to the middle of the pencil marks within maxDistance, so a line sketched twice becomes one, with tapered ends, on an editable vector layer above; the sketch fades to sketchOpacity. Lines far from any mark are reported, not drawn. For an animation cel the ink is a cel on an Ink track, on the same frames; later calls add to it.',
    schema: objectSchema(
      {
        expectedRevision: revision,
        layerId: { ...layerId, description: 'The sketch: a drawn raster layer or cel.' },
        lines: {
          type: 'array',
          minItems: 1,
          maxItems: MCP_LIMITS.maxStrokes,
          items: objectSchema(
            {
              points: {
                type: 'array',
                minItems: 2,
                maxItems: 256,
                description: 'Rough path as [x,y].',
                items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              },
              width: { type: 'number', minimum: 0.5, maximum: 64, description: 'Default 4.' },
              color: { ...paintColor, description: 'Default #000000.' },
              closed: { type: 'boolean' },
            },
            ['points']
          ),
        },
        newLayer: objectSchema(
          { name: { type: 'string', minLength: 1, maxLength: MCP_LIMITS.maxLayerName }, aboveLayerId: layerId },
          ['name']
        ),
        targetLayerId: { ...layerId, description: 'Add to this vector layer instead of a new one.' },
        maxDistance: { type: 'number', minimum: 1, maximum: 64, description: 'Default 12 px.' },
        sketchOpacity: { ...unitInterval, description: 'Default 0.3; 1 leaves the sketch as it is.' },
      },
      ['expectedRevision', 'layerId', 'lines']
    ),
    kind: 'write',
    async run(tool) {
      const { args, ctx, adapter, snapshot } = tool;
      const sketch = findLayer(snapshot, args.layerId as string);
      if (sketch.type !== 'raster') {
        throw new ToolError(
          `Layer "${sketch.name}" is a ${sketch.type} layer; ink_over draws over a sketch on a raster layer or cel. ${NOTHING}`
        );
      }
      if (args.newLayer !== undefined && args.targetLayerId !== undefined) {
        throw new ToolError(`Give newLayer or targetLayerId, not both. ${NOTHING}`);
      }
      const lines = args.lines as WireLine[];
      const rough = roughLines(lines);
      const reach = (args.maxDistance as number | undefined) ?? 12;

      const check = await guardCommit(tool);
      // A target that cannot take strokes is refused before the slow part.
      placeInk(tool, sketch);
      const painted = await adapter.groups.raster.readLayer(ctx.docId, sketch.id);
      if (!painted) throw new ToolError(`"${sketch.name}" has nothing drawn on it. ${NOTHING}`);
      const results = inkOver(painted, rough, reach);
      const problems = results.flatMap((line, i) => problem(line, i + 1, reach) ?? []);
      if (!results.some((line) => line.strokes.length)) {
        throw new ToolError(`No line could be drawn, so nothing was changed. ${problems.join(' ')}`);
      }

      const now = await check();
      const { target, timeline, cel, inFolder } = placeInk({ ...tool, snapshot: now }, findLayer(now, sketch.id));
      const made = results.flatMap((line, i) =>
        line.strokes.map((stroke) =>
          vectorStroke(stroke, rough[i].width, (lines[i].color ?? '#000000').toUpperCase(), target.id ?? '')
        )
      );
      const held = target.id === undefined ? [] : (findLayer(now, target.id).vectorStrokes ?? []);
      const total = held.length + made.length;
      const points = [...held, ...made].reduce((n, s) => n + pointCount(s), 0);
      if (total > MAX_STROKES || points > MAX_POINTS) {
        throw new ToolError(
          `That would make ${total} strokes and ${points} points on one layer, which holds ${MAX_STROKES} and ${MAX_POINTS}. ${NOTHING} Use another layer.`
        );
      }

      const live = await show(tool, made, target.id, sketch);
      const sketchNow = fading(tool, now, sketch.id);
      const extras: VectorExtras = {
        ...(timeline ? { timeline } : {}),
        ...(sketchNow.faded ? { opacities: { [sketch.id]: sketchNow.opacity } } : {}),
      };
      // The lines, the timing and the fade are one undo step.
      const { layerId: written, addedIds } = await addStrokes(
        tool, target, made, 'Agent: ink over sketch', timeline || sketchNow.faded ? extras : undefined
      ).finally(() => live.end());

      let next = 0;
      const report = results.map((line, i) => {
        const ids = addedIds.slice(next, (next += line.strokes.length));
        return {
          index: i + 1,
          drawn: line.strokes.length > 0,
          ids,
          moved: Math.round(line.moved * 10) / 10,
          skipped: line.skipped.map(({ from, to, nearest }) => ({
            from: from.map(Math.round),
            to: to.map(Math.round),
            ...(nearest === null ? {} : { nearest: Math.round(nearest) }),
          })),
        };
      });
      const where = cel
        ? `It is an ink cel on track "${cel.track || 'main'}" (${cel.trackId}), on the sketch's frames ${ranges(cel.frames)}.` +
          `${cel.realigned ? ' Its frames were moved to match the sketch again.' : ''}` +
          ' It follows when the sketch is retimed.'
        : inFolder
          ? 'It is in the cel folder of the sketch and shows with it.'
          : '';
      const drawn = report.filter((line) => line.drawn).length;
      return tool.finishWrite(
        [`Drew ${drawn} of ${results.length} line(s) on vector layer ${written}.`, where, sketchNow.note, ...problems]
          .filter(Boolean)
          .join(' '),
        sketchNow.faded ? [written, sketch.id] : [written],
        {
          layerId: written,
          ids: addedIds,
          lines: report,
          sketchOpacity: sketchNow.opacity,
          focus: boxOf(made, now),
          ...(cel ? { inkCel: { layerId: written, trackId: cel.trackId, track: cel.track, frames: cel.frames } } : {}),
        }
      );
    },
  },
];
