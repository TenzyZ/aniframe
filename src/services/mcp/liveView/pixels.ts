/**
 * The view of every tool that changes pixels: what differs between a small render made before
 * the action and one made after it. A refused stale write gets the same comparison, against the
 * picture of the revision the agent still holds.
 */
import type { AnimationTimeline, LayerItem } from '../../../types/editor';
import { isFolderLikeLayer } from '../../../types/editor';
import {
  findTrackOfLayer,
  getCelSpans,
  getShownCelIds,
  getTimelineCelIds,
  listAnimationTracks,
  trackView,
} from '../../../utils/animationEngine';
import { addOnionGhosts, composeContactSheet, layoutContactSheet, type RgbaImage } from '../../../utils/contactSheet';
import { MAX_ENLARGE, enlargeRgba, enlargement, intersectRect } from '../../../utils/pixelPatch';
import { computeMcpRevision, type McpCrop, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpToolKit';
import type { LiveView, LiveViewCall, LiveViewer } from './types';

const COMPARE_SIZE = 512;
const WIDE_SIZE = 768;
/** Six tiles of about 192 px. */
const SHEET_SIZE = 640;
const MAX_FRAMES = 6;
const MIN_PADDING = 24;
const PADDING_SHARE = 0.15;
/** Above this share of the canvas, a crop says less than the whole frame. */
const WHOLE_SHARE = 0.6;
const LEAK_SHARE = 0.5;
const CACHE_SIZE = 4;
/** No layer is rendered larger than this to ghost it on a close-up. */
const GHOST_SIZE = 2048;
/** The second picture of `both` is not started this close to the deadline. */
const SECOND_MARGIN_MS = 4_000;
/**
 * Two renders of an unchanged document are the same, but an edit has its tiles scaled down again,
 * which moves far pixels by one level. The faintest marks worth seeing differ by two or more.
 */
const NOISE = 1;
const RED: [number, number, number] = [230, 50, 50];
const BLUE: [number, number, number] = [40, 90, 230];

/** Tools whose result is judged against the drawings around it. Colour is judged clean. */
const DRAWING_TOOLS = new Set([
  'draw_strokes', 'draw_path', 'draw_shape', 'vector_draw', 'vector_edit', 'ink_over', 'liquify_stroke', 'retouch_stroke',
  'layer_warp', 'layer_transform',
]);
const COLOUR_TOOLS = new Set([
  'fill_area', 'fill_enclosed', 'fill_polygon', 'regions_fill', 'gradient_fill', 'layer_adjust', 'layer_color', 'adjustment_layer',
]);
const ORDER_TOOLS = new Set(['layer_create', 'layer_duplicate', 'layer_move', 'layer_update']);
/** A `layer_update` with no other field than these leaves the picture as it was. */
const UNSEEN_PATCH = new Set(['expectedRevision', 'layerId', 'name', 'alphaLocked', 'isReference']);
const LEAK_ADVICE: Record<string, string> = {
  fill_area: 'If that is more than you meant, it leaked: undo it, or set closeGap or boundaryLayerId.',
  fill_enclosed: 'If that is more than you meant, it leaked: undo it, or set closeGap.',
  fill_polygon: 'If that is more than you meant, undo it and check the outline points.',
  regions_fill: 'If that is more than you meant, an open gap let it spill: undo it, or run regions_find with a larger closeGap.',
};

export interface ViewStep {
  tool: string;
  arguments: Record<string, unknown>;
}

export const stepsOf = ({ tool, args }: LiveViewCall): ViewStep[] =>
  tool === 'batch_edit' ? (args.steps as ViewStep[]) : [{ tool, arguments: args }];

/** The changed box of two pictures, in their pixels, and how many pixels differ. */
export function findDifference(before: RgbaImage, after: RgbaImage): (McpCrop & { pixels: number }) | null {
  const { width, height, rgba } = after;
  if (before.width !== width || before.height !== height) return { x: 0, y: 0, width, height, pixels: width * height };
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  let pixels = 0;
  const same = (i: number) => Math.abs(rgba[i] - before.rgba[i]) <= NOISE;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      if (same(i) && same(i + 1) && same(i + 2) && same(i + 3)) continue;
      pixels++;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  return pixels === 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels };
}

interface Size {
  width: number;
  height: number;
}

/** A box of a whole-canvas picture, in document pixels. */
function inDocument(box: McpCrop, picture: Size, doc: Size): McpCrop {
  const x = Math.floor((box.x * doc.width) / picture.width);
  const y = Math.floor((box.y * doc.height) / picture.height);
  return {
    x,
    y,
    width: Math.min(doc.width, Math.ceil(((box.x + box.width) * doc.width) / picture.width)) - x,
    height: Math.min(doc.height, Math.ceil(((box.y + box.height) * doc.height) / picture.height)) - y,
  };
}

/** The same box with room around it for context. */
export function areaAround(box: McpCrop, picture: Size, doc: Size): McpCrop {
  const area = inDocument(box, picture, doc);
  const pad = (start: number, length: number, full: number) => {
    const padding = Math.max(MIN_PADDING, Math.ceil(length * PADDING_SHARE));
    const low = Math.max(0, start - padding);
    return [low, Math.min(full, start + length + padding) - low];
  };
  const [x, width] = pad(area.x, area.width, doc.width);
  const [y, height] = pad(area.y, area.height, doc.height);
  return { x, y, width, height };
}

/** `area` of a picture of the whole canvas, sampled to the size of the picture it goes on. */
function cutTo(image: RgbaImage, area: McpCrop, doc: Size, { width, height }: Size): RgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 1, Math.floor(((area.y + ((y + 0.5) * area.height) / height) * image.height) / doc.height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 1, Math.floor(((area.x + ((x + 0.5) * area.width) / width) * image.width) / doc.width));
      const from = (sy * image.width + sx) * 4;
      rgba.set(image.rgba.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return { width, height, rgba };
}

interface Kept {
  docId: string;
  frame: number | null;
  revision: string;
  /** How much the artist had done: view settings change the picture without changing the revision. */
  inputs: number;
  image: RgbaImage;
}

const cache = new WeakMap<McpEditorAdapter, Kept[]>();

const findKept = (adapter: McpEditorAdapter, docId: string, frame: number | null, revision: unknown) =>
  cache.get(adapter)?.find((k) => k.docId === docId && k.frame === frame && k.revision === revision);

function keep(adapter: McpEditorAdapter, entry: Kept): void {
  const others = (cache.get(adapter) ?? []).filter((k) => k.docId !== entry.docId || k.frame !== entry.frame);
  cache.set(adapter, [...others, entry].slice(-CACHE_SIZE));
}

export async function render(
  adapter: McpEditorAdapter,
  docId: string,
  maxSize: number,
  frame: number | null,
  crop?: McpCrop
): Promise<RgbaImage> {
  const image = await adapter.renderPreview(docId, maxSize, {
    ...(frame === null ? {} : { frame }),
    ...(crop ? { crop } : {}),
  });
  if (!image) throw new Error('The preview could not be rendered.');
  return image;
}

/** The cel that is, or holds, the layer. */
function celOf(snapshot: McpEditorSnapshot, layerId: string): string | null {
  const cels = new Set(snapshot.timeline ? getTimelineCelIds(snapshot.timeline) : []);
  for (let id: string | null | undefined = layerId; id; id = snapshot.layers.find((l) => l.id === id)?.parentId) {
    if (cels.has(id)) return id;
  }
  return null;
}

/** The current frame while it shows the cel, else the cel's first frame. */
function frameOfCel(timeline: AnimationTimeline, cel: string): number {
  if (getShownCelIds(timeline, timeline.currentFrame).includes(cel)) return timeline.currentFrame;
  for (const { cels } of listAnimationTracks(timeline)) {
    const first = Object.keys(cels).map(Number).sort((a, b) => a - b).find((f) => cels[f] === cel);
    if (first !== undefined) return first;
  }
  return timeline.currentFrame;
}

/** The layer a step changes, or the one its new layer is put above. */
function namedLayer({ tool, arguments: args }: ViewStep): string | undefined {
  const made = args.newLayer as { aboveLayerId?: string } | undefined;
  // `layer_move` moves `layerId`; `targetLayerId` is only where it goes.
  const id = tool === 'layer_move'
    ? args.layerId
    : args.targetLayerId ?? args.layerId ?? made?.aboveLayerId ?? args.aboveLayerId;
  return typeof id === 'string' ? id : undefined;
}

/** The frame a step is best seen at, or null without a timeline. */
export function frameOfStep(snapshot: McpEditorSnapshot, step: ViewStep): number | null {
  const { timeline } = snapshot;
  if (!timeline) return null;
  const id = namedLayer(step);
  const cel = id ? celOf(snapshot, id) : null;
  if (cel) return frameOfCel(timeline, cel);
  return (step.arguments.frame as number | undefined) ?? timeline.currentFrame;
}

/** The drawings before and after a cel on its own track, alone on a transparent ground. */
async function ghostsOf(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, layerId: string, frame: number, size: number) {
  const { timeline } = snapshot;
  const cel = celOf(snapshot, layerId);
  const track = timeline && cel ? findTrackOfLayer(timeline, cel) : null;
  const ghosts: Array<{ image: RgbaImage; tint: [number, number, number]; frame: number; side: 'before' | 'after' }> = [];
  if (!timeline || !track) return ghosts;
  const spans = getCelSpans(trackView(timeline, track), new Set(snapshot.layers.map((l) => l.id)));
  const here = spans.find((s) => s.layerId === cel && s.startFrame <= frame && frame < s.startFrame + s.duration)
    ?? spans.find((s) => s.layerId === cel);
  if (!here) return ghosts;
  const before = spans.filter((s) => s.startFrame < here.startFrame && s.layerId !== cel).pop();
  const after = spans.find((s) => s.startFrame > here.startFrame && s.layerId !== cel);
  for (const [span, tint, side] of [[before, RED, 'before'], [after, BLUE, 'after']] as const) {
    if (!span) continue;
    const image = await adapter.groups.storyboard.renderLayers(snapshot.docId, [span.layerId], size);
    if (image) ghosts.push({ image, tint, frame: span.startFrame, side });
  }
  return ghosts;
}

/** Why a change may not show, saying only what was checked. */
async function whyUnseen(adapter: McpEditorAdapter, snapshot: McpEditorSnapshot, layerId: string, frame: number | null) {
  const layer = snapshot.layers.find((l) => l.id === layerId);
  if (!layer) return '';
  const chain: LayerItem[] = [];
  for (let at: LayerItem | undefined = layer; at; at = snapshot.layers.find((l) => l.id === at!.parentId)) chain.push(at);
  if (!adapter.isLayerEffectivelyVisible(layer.id)) return ` "${layer.name}" or a folder around it is hidden.`;
  if (chain.some((l) => l.opacity === 0)) return ` "${layer.name}" or a folder around it has 0 opacity.`;
  const cel = celOf(snapshot, layerId);
  if (cel && frame !== null && !getShownCelIds(snapshot.timeline!, frame).includes(cel)) {
    return ` The cel of "${layer.name}" is not shown on this frame: its track may be hidden.`;
  }
  if (isFolderLikeLayer(layer)) return '';
  const alone = await adapter.groups.storyboard?.renderLayers(snapshot.docId, [layer.id], COMPARE_SIZE);
  if (!alone) return '';
  return alone.rgba.some((value, i) => i % 4 === 3 && value > 0)
    ? ` "${layer.name}" has paint: the change may be under layers above it, or too small for a ${COMPARE_SIZE} px picture.`
    : ` "${layer.name}" has nothing painted inside the canvas.`;
}

/** Where the layer now sits among its neighbours. */
function placeOf(snapshot: McpEditorSnapshot, layerId: string): string {
  const layer = snapshot.layers.find((l) => l.id === layerId);
  if (!layer) return '';
  const siblings = snapshot.layers.filter((l) => (l.parentId ?? null) === (layer.parentId ?? null));
  const at = siblings.indexOf(layer);
  const above = siblings[at - 1];
  const below = siblings[at + 1];
  const folder = snapshot.layers.find((l) => l.id === layer.parentId);
  return ` "${layer.name}" is ${above ? `below "${above.name}"` : 'at the top'} and ${below ? `above "${below.name}"` : 'at the bottom'}` +
    `${folder ? `, in folder "${folder.name}"` : ''}.`;
}

export const ENLARGE_NEEDS_CROP = 'enlarge only works with crop: give the area to look at closely. Nothing was rendered.';

/** How preview pixels become document pixels. `scale` is preview pixels per document pixel. */
export const toDocumentPixels = (scale: number, crop?: McpCrop) =>
  `Multiply preview pixels by ${(1 / scale).toFixed(4)}${crop ? ` and add (${crop.x}, ${crop.y})` : ''} to get document pixels.`;

export function mapping(image: Size, doc: Size, crop: McpCrop | undefined, scale: number): string {
  const what = crop ? `the area at (${crop.x}, ${crop.y}), ${crop.width}x${crop.height}` : `a ${doc.width}x${doc.height} document`;
  return `Preview ${image.width}x${image.height} of ${what}. ${toDocumentPixels(scale, crop)}`;
}

const isLarge = (area: Size, doc: Size) => area.width * area.height > WHOLE_SHARE * doc.width * doc.height;

/**
 * One picture of a frame: the whole canvas, or a close-up of `crop`, which is enlarged. `overlay`
 * goes on at the render's own size, so that it is enlarged with the drawing.
 */
async function shoot(
  call: LiveViewCall,
  snapshot: McpEditorSnapshot,
  frame: number | null,
  crop: McpCrop | undefined,
  maxSize: number,
  overlay?: (image: RgbaImage, area: McpCrop) => Promise<RgbaImage>
) {
  const area = crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
  const rendered = await render(call.adapter, call.ctx.docId, maxSize, frame, crop);
  // The document holds no more detail than its own pixels, so the enlarging is done here.
  // A whole number of times, so that a close-up shows the document's own pixels.
  const factor = crop ? enlargement(crop, maxSize, MAX_ENLARGE, 'sharp') : 1;
  const scale = factor > 1 ? factor : rendered.width / area.width;
  const image = enlargeRgba(overlay ? await overlay(rendered, area) : rendered, factor, 'sharp');
  const meta = {
    frame,
    width: image.width,
    height: image.height,
    documentWidth: snapshot.width,
    documentHeight: snapshot.height,
    scale,
    ...(crop ? { crop } : {}),
  };
  return { image, text: `${frame === null ? '' : `Frame ${frame}. `}${mapping(image, snapshot, crop, scale)}`, meta };
}

/** The box a tool asks to be looked at, in place of all it changed. */
function focusOf(result: Record<string, unknown> | undefined, doc: Size): McpCrop | null {
  const focus = result?.focus as McpCrop | undefined;
  if (!focus || ![focus.x, focus.y, focus.width, focus.height].every(Number.isFinite)) return null;
  return intersectRect(focus, { x: 0, y: 0, width: doc.width, height: doc.height });
}

export const pixelView: LiveViewer = async (call) => {
  const { ctx, tool, adapter, before } = call;
  if (!before || before.docId !== ctx.docId) return async () => null;
  const steps = stepsOf(call);
  if (steps.every((s) => s.tool === 'layer_update' && Object.keys(s.arguments).every((key) => UNSEEN_PATCH.has(key)))) {
    return async () => ({ image: null, text: 'This does not change the picture.', meta: {} });
  }
  const revision = computeMcpRevision(before, await adapter.getHistoryKey(ctx.docId));
  // An undo names no layer: the change it takes back is where the last pictures were made.
  const last = tool === 'agent_undo'
    ? (cache.get(adapter) ?? []).filter((k) => k.docId === ctx.docId && k.revision === revision).map((k) => k.frame)
    : [];
  const frames = last.length > 0 ? last : [...new Set(steps.map((step) => frameOfStep(before, step)))];
  const checked = frames.slice(0, MAX_FRAMES);
  const inputs = adapter.getArtistInputCount?.() ?? 0;
  const earlier = new Map<number | null, RgbaImage>();
  for (const frame of checked) {
    const kept = findKept(adapter, ctx.docId, frame, revision);
    earlier.set(frame, kept?.inputs === inputs ? kept.image : await render(adapter, ctx.docId, COMPARE_SIZE, frame));
  }

  return async (result): Promise<LiveView | null> => {
    const after = adapter.getSnapshot();
    if (adapter.getActiveDocId() !== ctx.docId || !after || after.docId !== ctx.docId) return null;
    const frame = checked[0];
    const onFrame = frame === null ? '' : ` on frame ${frame}`;
    if (result.structuredContent?.modified === false) {
      return { image: null, text: `No visible change${onFrame}: the tool changed no pixels.`, meta: { frame } };
    }

    const resized = after.width !== before.width || after.height !== before.height;
    const now = computeMcpRevision(after, await adapter.getHistoryKey(ctx.docId));
    const changed: Array<{ frame: number | null; image: RgbaImage; box: McpCrop; share: number; pixels: number }> = [];
    for (const at of checked) {
      const image = await render(adapter, ctx.docId, COMPARE_SIZE, at);
      // Only a picture of the revision the action reported may be reused under it.
      if (now === result.structuredContent?.revision) {
        keep(adapter, { docId: ctx.docId, frame: at, revision: now, inputs: adapter.getArtistInputCount?.() ?? 0, image });
      }
      const found = findDifference(earlier.get(at)!, image);
      if (found) {
        const { pixels, ...box } = found;
        changed.push({ frame: at, image, box, pixels, share: pixels / (image.width * image.height) });
      }
    }

    const names = (result.structuredContent?.layers ?? {}) as Record<string, string>;
    const layerOf = (step: ViewStep) => {
      const id = namedLayer(step);
      return id?.startsWith('$') ? names[id.slice(1)] : id;
    };
    const unchecked = frames.length - checked.length;
    const more = unchecked > 0 ? ` ${unchecked} more frame(s) this call touched were not checked.` : '';
    const ordered = ORDER_TOOLS.has(tool)
      ? placeOf(after, (result.structuredContent?.layerId as string | undefined) ?? (call.args.layerId as string))
      : '';
    const leaked = steps.find((step) => step.tool in LEAK_ADVICE);
    const share = Math.max(0, ...changed.map((c) => c.share));
    // In a batch the other steps changed pixels too, so the share is not the fill's alone.
    const covered = tool === 'batch_edit' ? 'This batch, which has a fill, changed' : 'The fill covered';
    const leak = leaked && share > LEAK_SHARE
      ? ` ${covered} ${Math.round(share * 100)}% of the canvas. ${LEAK_ADVICE[leaked.tool]}`
      : '';

    if (changed.length === 0) {
      const id = layerOf(steps[steps.length - 1]);
      const why = tool === 'ruler_set' || (tool === 'canvas_setup' && call.args.grid !== undefined)
        ? ' Rulers and the grid are not part of the picture.'
        : id ? await whyUnseen(adapter, after, id, frame) : '';
      const where = checked.length > 1 ? ` on frames ${checked.join(', ')}` : onFrame;
      return { image: null, text: `No visible change${where}.${why}${ordered}${more}`, meta: { frame, changedPixels: 0 } };
    }

    if (changed.length > 1) {
      const layout = layoutContactSheet(changed.length, after.width, after.height, SHEET_SIZE);
      const image = composeContactSheet(layout, changed.map((c) => ({ image: c.image, label: `F${c.frame}` })));
      const listed = changed.map((c) => c.frame);
      return {
        image,
        text: `${changed.length} changed frames in reading order: ${listed.join(', ')}.${leak}${ordered}${more}`,
        meta: { frames: listed, width: image.width, height: image.height },
      };
    }

    const [one] = changed;
    const focus = focusOf(result.structuredContent, after);
    const area = focus ? areaAround(focus, after, after) : areaAround(one.box, one.image, after);
    const large = isLarge(area, after);
    const whole = resized || large || call.look === 'wide';
    const both = call.look === 'both';
    let ghostText = '';
    let ghostFrames: number[] = [];
    const drawn = steps.find((step) => DRAWING_TOOLS.has(step.tool));
    const id = drawn && !steps.some((step) => COLOUR_TOOLS.has(step.tool)) ? layerOf(drawn) : undefined;
    const ghosted = id && one.frame !== null
      ? async (image: RgbaImage, cut: McpCrop) => {
          const longest = Math.max(after.width, after.height);
          const size = Math.min(longest, GHOST_SIZE, Math.ceil((image.width / cut.width) * longest));
          const ghosts = await ghostsOf(adapter, after, id, one.frame!, size);
          if (ghosts.length === 0) return image;
          ghostFrames = ghosts.map((g) => g.frame);
          ghostText = ` The drawing ${ghosts.map((g) => `${g.side} it (frame ${g.frame}) is tinted ${g.tint === RED ? 'red' : 'blue'}`).join(' and the one ')}.`;
          return addOnionGhosts(image, ghosts.map((g) => ({ image: cutTo(g.image, cut, after, image), tint: g.tint })));
        }
      : undefined;
    const shown = await shoot(call, after, one.frame, whole ? undefined : area, whole || both ? WIDE_SIZE : COMPARE_SIZE, ghosted);

    let label = '';
    let second: LiveView['second'];
    let wholeMeta: Record<string, unknown> | undefined;
    let skipped = '';
    if (both && whole) {
      label = `Whole canvas. ${resized ? 'It was resized' : 'The change covers most of it'}, so there is no close-up. `;
    } else if (both) {
      label = 'Close-up. ';
      if (Date.now() < (call.deadline ?? Infinity) - SECOND_MARGIN_MS) {
        try {
          const wide = await shoot(call, after, one.frame, undefined, WIDE_SIZE);
          second = { image: wide.image, text: `Whole canvas. ${wide.text}` };
          wholeMeta = { width: wide.meta.width, height: wide.meta.height, scale: wide.meta.scale };
        } catch (err) {
          console.warn('[MCP] The second picture failed', err);
        }
      }
      if (!second) skipped = ' The whole canvas picture was skipped.';
    }
    return {
      image: shown.image,
      text: `${label}${shown.text}${ghostText}${leak}${ordered}${more}${skipped}`,
      meta: {
        ...shown.meta,
        changed: inDocument(one.box, one.image, after),
        changedShare: Math.round(one.share * 10_000) / 10_000,
        changedPixels: one.pixels,
        ...(ghostFrames.length > 0 ? { ghosts: ghostFrames } : {}),
        ...(wholeMeta ? { whole: wholeMeta } : {}),
      },
      ...(second ? { second } : {}),
    };
  };
};

/**
 * What the artist changed since the revision a refused write was made for: the changed area when
 * a picture of that revision is kept, else the whole frame.
 */
export async function conflictView(call: LiveViewCall, held: unknown, current: string): Promise<LiveView | null> {
  const { ctx, adapter } = call;
  const snapshot = adapter.getSnapshot();
  if (adapter.getActiveDocId() !== ctx.docId || !snapshot || snapshot.docId !== ctx.docId) return null;
  const frame = frameOfStep(snapshot, stepsOf(call)[0]);
  const kept = findKept(adapter, ctx.docId, frame, held);
  const picture = await render(adapter, ctx.docId, COMPARE_SIZE, frame);
  keep(adapter, { docId: ctx.docId, frame, revision: current, inputs: adapter.getArtistInputCount?.() ?? 0, image: picture });
  const found = kept ? findDifference(kept.image, picture) : null;
  if (found) {
    const area = areaAround(found, picture, snapshot);
    // One picture is enough to see what the artist did, so `both` is `wide` here.
    const whole = call.look !== 'auto' || isLarge(area, snapshot);
    const shown = await shoot(call, snapshot, frame, whole ? undefined : area, whole ? WIDE_SIZE : COMPARE_SIZE);
    const changed = inDocument(found, picture, snapshot);
    return {
      image: shown.image,
      text: `Changed since your last read: the area at (${changed.x}, ${changed.y}), ${changed.width}x${changed.height}. ${shown.text}`,
      meta: { ...shown.meta, changed },
    };
  }
  const why = kept
    ? 'This frame looks as it did at your last read, so the change is elsewhere'
    : 'No picture of your last read is kept, so this is the whole frame as it is now';
  return {
    image: picture,
    text: `${why}. ${frame === null ? '' : `Frame ${frame}. `}${mapping(picture, snapshot, undefined, picture.width / snapshot.width)}`,
    meta: { frame, width: picture.width, height: picture.height },
  };
}
