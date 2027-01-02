/**
 * Storyboards: `storyboard_create` lays panels out in the open canvas, `animation_preview`
 * shows several moments of an animation at once.
 */
import { getFolderDescendantIds } from '../../../hooks/layerManager/layerTreeOps';
import { t } from '../../../i18n';
import type { AnimationTimeline } from '../../../types/editor';
import {
  getCelSpanAtFrame,
  getCelSpans,
  getDrawingStartFrames,
  getOnionSkinFrames,
  getShownCelIds,
  MAIN_TRACK_ID,
  trackView,
} from '../../../utils/animationEngine';
import { addOnionGhosts, composeContactSheet, layoutContactSheet, type RgbaImage } from '../../../utils/contactSheet';
import { PANEL_ASPECTS, fitRect, layoutStoryboard, paintStoryboardPage, type PanelAspect } from '../../../utils/storyboardLayout';
import type { McpCallToolResult } from '../mcpIpc';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { MCP_LIMITS, celTrack, frame, objectSchema, revision, type JsonSchema } from '../mcpSchema';
import { ToolError, isLockedWithAncestors, requireTimeline, requireTrack, type McpTool, type McpToolContext } from '../mcpToolKit';

export interface StoryboardText {
  text: string;
  x: number;
  y: number;
  size: number;
  maxWidth: number;
}

export interface StoryboardLayerSpec {
  kind: 'folder' | 'raster' | 'text' | 'cel';
  name: string;
  /** Index of the folder this is in, earlier in the list. */
  parent?: number;
  /** The words of a `text` layer, or notes drawn onto a `cel`. */
  text?: StoryboardText;
  /** `cel` only: the frame it starts at. */
  frame?: number;
  /** `raster` only: the pixels it starts with, the size of the canvas. */
  picture?: { width: number; height: number; rgba: Uint8Array };
}

/** What goes into the same undo step as the new layers. */
export interface StoryboardExtras {
  /** Words drawn onto an existing empty layer. */
  notes?: { layerId: string; text: StoryboardText };
  /** The animation timing, given the IDs of the new layers. */
  timing?: (layerIds: string[]) => AnimationTimeline;
}

export interface StoryboardAdapter {
  /** Adds the layers, listed top first, above everything else, with their pixels, as one undo step. */
  addLayers(docId: string, specs: StoryboardLayerSpec[], extras?: StoryboardExtras): Promise<string[]>;
  /** Whether anything but the paper shows at this frame. */
  hasArtwork(docId: string, frame: number): Promise<boolean>;
  /** Only these layers on a transparent background. */
  renderLayers(docId: string, layerIds: string[], maxSize: number): Promise<RgbaImage | null>;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    storyboard: StoryboardAdapter;
  }
}

const MAX_PANELS = 24;
/** A storyboard page is painted as one picture, so very large canvases are refused. */
const MAX_PAGE_SIDE = 8192;

const NOTE_LENGTHS = { camera: 80, action: 240, dialogue: 240, sound: 80 } as const;
type Note = keyof typeof NOTE_LENGTHS;
type Panel = Partial<Record<Note, string>> & { shot?: string; frames?: number };

const noteLabels = (): Record<Note, string> => ({
  camera: t('Camera'),
  action: t('Action'),
  dialogue: t('Dialogue'),
  sound: t('Sound'),
});

const text = (maxLength: number): JsonSchema => ({ type: 'string', minLength: 1, maxLength });

const panelSchema = objectSchema({
  shot: { ...text(24), description: 'Shot name, e.g. "C01". Defaults to the panel number.' },
  camera: { ...text(NOTE_LENGTHS.camera), description: 'Framing and camera move.' },
  action: text(NOTE_LENGTHS.action),
  dialogue: text(NOTE_LENGTHS.dialogue),
  sound: text(NOTE_LENGTHS.sound),
  frames: {
    type: 'integer', minimum: 1, maximum: MCP_LIMITS.maxFrames,
    description: 'How long the panel lasts, in frames. In an animatic it defaults to one second.',
  },
});

function noteLines(panel: Panel): string[] {
  const labels = noteLabels();
  return (Object.keys(NOTE_LENGTHS) as Note[]).flatMap((key) => (panel[key] ? [`${labels[key]}: ${panel[key]}`] : []));
}

const panelName = (panel: Panel, i: number) => panel.shot?.trim() || t('Panel {n}', { n: i + 1 });

async function createSheet(tool: McpToolContext, panels: Panel[], aspect: number) {
  const { adapter, ctx, snapshot } = tool;
  const { width, height } = snapshot;
  if (Math.max(width, height) > MAX_PAGE_SIDE) {
    throw new ToolError(`A storyboard page is at most ${MAX_PAGE_SIDE} px on a side. Make the canvas smaller with canvas_resize.`);
  }
  const names = panels.map(panelName);
  const layout = layoutStoryboard(
    width,
    height,
    aspect,
    panels.map((panel, i) => [
      panel.frames === undefined ? names[i] : `${names[i]} · ${t('{n} frames', { n: panel.frames })}`,
      ...noteLines(panel),
    ])
  );
  if (!layout) {
    throw new ToolError(`${panels.length} panels do not fit on ${width}x${height}. Use fewer panels or a larger canvas (canvas_resize).`);
  }

  const specs: StoryboardLayerSpec[] = [{ kind: 'folder', name: t('Storyboard') }];
  const drawings: number[] = [];
  layout.panels.forEach((panel, i) => {
    const folder = specs.push({ kind: 'folder', name: names[i], parent: 0 }) - 1;
    const words = { text: panel.lines.join('\n'), ...panel.text, size: layout.fontSize, maxWidth: panel.text.width };
    specs.push({ kind: 'text', name: t('{name} notes', { name: names[i] }), parent: folder, text: words });
    drawings.push(specs.push({ kind: 'raster', name: t('{name} drawing', { name: names[i] }), parent: folder }) - 1);
  });
  const rgba = paintStoryboardPage(width, height, layout.panels.map((panel) => panel.picture));
  const page = specs.push({ kind: 'raster', name: t('Storyboard page'), parent: 0, picture: { width, height, rgba } }) - 1;

  const ids = await adapter.groups.storyboard.addLayers(ctx.docId, specs);
  adapter.selectLayer(ctx.docId, ids[drawings[0]]);

  const shortened = layout.panels.flatMap((panel, i) => (panel.truncated ? [i + 1] : []));
  return tool.finishWrite(
    `Laid out ${panels.length} panel(s) in a ${layout.columns}x${layout.rows} grid on a white page above the existing layers. ` +
      'Draw each panel on its layerId, inside its picture rectangle.' +
      (shortened.length > 0 ? ` The notes of panel(s) ${shortened.join(', ')} were shortened to fit.` : ''),
    [ids[page]],
    {
      layout: 'sheet',
      layerId: ids[drawings[0]],
      folderId: ids[0],
      panels: panels.map((panel, i) => ({
        panel: i + 1,
        shot: names[i],
        layerId: ids[drawings[i]],
        picture: layout.panels[i].picture,
        ...(panel.frames === undefined ? {} : { frames: panel.frames }),
      })),
    }
  );
}

async function createAnimatic(tool: McpToolContext, panels: Panel[], aspect: number, showNotes: boolean) {
  const { adapter, ctx, snapshot } = tool;
  const timeline = requireTimeline(snapshot);
  const { width, height } = snapshot;
  const lengths = panels.map((panel) => panel.frames ?? timeline.fps);
  const total = lengths.reduce((sum, n) => sum + n, 0);
  if (total > MCP_LIMITS.maxFrames) {
    throw new ToolError(
      `These panels need ${total} frames and an animation holds ${MCP_LIMITS.maxFrames}. Give panels fewer frames, make two animatics, ` +
        'or lower the frame rate first (timeline_set_fps) and give frames to match.'
    );
  }

  const valid = new Set(snapshot.layers.map((l) => l.id));
  const spans = getCelSpans(timeline, valid);
  // The animatic takes over the main track, so drawings on other tracks would lose their places.
  const elsewhere = (timeline.tracks ?? []).some((track) => Object.values(track.cels).some((id) => valid.has(id)));
  if (elsewhere || spans.length > 1 || (await adapter.groups.storyboard.hasArtwork(ctx.docId, spans[0]?.startFrame ?? 0))) {
    throw new ToolError(
      'This animation already has drawings, and an animatic would replace its timing. Open a new one with canvas_new (mode animation), or ask the artist.'
    );
  }
  // The empty first cel of a new animation becomes panel 1, so no spare layer is left behind.
  const first = snapshot.layers.find((l) => l.id === spans[0]?.layerId);
  if (first && (isLockedWithAncestors(snapshot, first) || !adapter.isLayerEffectivelyVisible(first.id) || first.type !== 'raster')) {
    throw new ToolError(`The cel layer "${first.name}" is locked or hidden. Ask the artist, or open a new animation.`);
  }

  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((sum, n) => sum + n, 0));
  const pictures = { x: 0, y: 0, width, height };
  const picture = fitRect(pictures, aspect);
  let words: StoryboardText[] = [];
  if (showNotes) {
    // Small enough for one 1024 px chunk of the text renderer.
    const size = Math.max(12, Math.min(28, Math.round(Math.min(width, height) / 30)));
    const inset = Math.round(size / 2);
    words = panels.map((panel, i) => {
      const lines = [panelName(panel, i), ...noteLines(panel)];
      return { text: lines.join('\n'), x: inset, y: inset, size, maxWidth: Math.min(900, width - 2 * inset) };
    });
  }

  const added = panels
    .map((_, i): StoryboardLayerSpec => ({ kind: 'cel', name: '', frame: starts[i], ...(words[i] ? { text: words[i] } : {}) }))
    .slice(first ? 1 : 0);
  const panelLayers = (newIds: string[]) => (first ? [first.id, ...newIds] : newIds);
  // The layers, their notes and the timing are one step, so Undo and Redo never separate them.
  const made = await adapter.groups.storyboard.addLayers(ctx.docId, added, {
    ...(first && words[0] ? { notes: { layerId: first.id, text: words[0] } } : {}),
    timing: (newIds) => {
      const cels: Record<number, string> = {};
      panelLayers(newIds).forEach((id, i) => {
        for (let f = starts[i]; f < starts[i] + lengths[i]; f++) cels[f] = id;
      });
      return { ...timeline, cels, totalFrames: total, currentFrame: 0, isPlaying: false };
    },
  });
  const ids = panelLayers(made);
  await adapter.selectFrame(ctx.docId, 0);

  return tool.finishWrite(
    `Laid out an animatic of ${panels.length} panel(s), ${total} frames at ${timeline.fps} fps. Draw each panel on its layerId.` +
      `${showNotes ? ' The notes are drawn on the cels.' : ''}`,
    ids,
    {
      layout: 'animatic',
      layerId: ids[0],
      fps: timeline.fps,
      totalFrames: total,
      panels: panels.map(({ frames: _, shot: __, ...notes }, i) => ({
        panel: i + 1,
        shot: panelName(panels[i], i),
        layerId: ids[i],
        picture,
        startFrame: starts[i],
        endFrame: starts[i] + lengths[i] - 1,
        ...notes,
      })),
    }
  );
}

const storyboardCreate: McpTool = {
  name: 'storyboard_create',
  title: 'Create storyboard',
  description:
    'Use this whenever asked to make, draw or plan a storyboard, animatic, shot list or panel sequence: Aniframe lays out the panels in its open canvas, ready for you to draw. In a drawing it makes a storyboard page (picture boxes with shot, camera, action and dialogue notes, one layer to draw on per panel). In an animation it makes an animatic: one cel per panel, held for its length. Returns each panel\'s layerId and picture rectangle. One agent_undo removes it all.',
  schema: objectSchema(
    {
      expectedRevision: revision,
      panels: { type: 'array', minItems: 1, maxItems: MAX_PANELS, items: panelSchema },
      layout: {
        type: 'string',
        enum: ['sheet', 'animatic'],
        description: 'sheet needs a drawing canvas, animatic an animation. Defaults to what the open canvas is.',
      },
      aspect: {
        type: 'string',
        enum: Object.keys(PANEL_ASPECTS),
        description: 'Shape of the pictures. Defaults to 16:9 on a sheet and the whole canvas in an animatic.',
      },
      showNotes: { type: 'boolean', description: 'animatic only: also write the notes on each cel. Defaults to false.' },
    },
    ['expectedRevision', 'panels']
  ),
  kind: 'write',
  batch: false,
  async run(tool) {
    const panels = tool.args.panels as Panel[];
    const animated = tool.snapshot.timeline !== null;
    const layout = (tool.args.layout as 'sheet' | 'animatic' | undefined) ?? (animated ? 'animatic' : 'sheet');
    const aspect = tool.args.aspect as PanelAspect | undefined;
    if (layout === 'sheet') {
      if (animated) throw new ToolError('A storyboard sheet needs a drawing canvas, and this is an animation. Use layout animatic, or canvas_new with mode drawing.');
      if (tool.args.showNotes !== undefined) throw new ToolError('showNotes is for an animatic. A sheet always shows the notes.');
      return createSheet(tool, panels, PANEL_ASPECTS[aspect ?? '16:9']);
    }
    if (!animated) throw new ToolError('An animatic needs an animation, and this is a drawing. Use layout sheet, or canvas_new with mode animation.');
    const own = tool.snapshot.width / tool.snapshot.height;
    return createAnimatic(tool, panels, aspect ? PANEL_ASPECTS[aspect] : own, tool.args.showNotes === true);
  },
};

const MAX_TILES = 24;
const SHEET_SIZE = MCP_LIMITS.maxPreviewSize;
const BEFORE: [number, number, number] = [0, 188, 212];
const AFTER: [number, number, number] = [236, 72, 153];
const MAX_ONION_SIDE = 5;

function parseHexTint(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!hex || !hex.startsWith('#')) return fallback;
  const raw = hex.slice(1);
  if (raw.length === 3 && /^[0-9a-fA-F]{3}$/.test(raw)) {
    return [
      parseInt(raw[0] + raw[0], 16),
      parseInt(raw[1] + raw[1], 16),
      parseInt(raw[2] + raw[2], 16),
    ];
  }
  if (raw.length === 6 && /^[0-9a-fA-F]{6}$/.test(raw)) {
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  return fallback;
}

/** What `renderLayers` gives, measured: where the paint is and how much of it there is per pixel. */
function paintedCentre(image: RgbaImage | null): { x: number; y: number } | null {
  if (!image) return null;
  let x = 0;
  let y = 0;
  let total = 0;
  for (let i = 3; i < image.rgba.length; i += 4) {
    const alpha = image.rgba[i];
    if (!alpha) continue;
    const pixel = (i - 3) / 4;
    x += ((pixel % image.width) + 0.5) * alpha;
    y += (Math.floor(pixel / image.width) + 0.5) * alpha;
    total += alpha;
  }
  return total ? { x: x / total, y: y / total } : null;
}

/** 0 for the same paint in the same place, 100 for two drawings that share no pixel. */
function differentPercent(a: RgbaImage, b: RgbaImage): number {
  let apart = 0;
  let all = 0;
  for (let i = 3; i < a.rgba.length; i += 4) {
    const other = b.rgba[i] ?? 0;
    const same = Math.abs(a.rgba[i - 3] - (b.rgba[i - 3] ?? 0)) + Math.abs(a.rgba[i - 2] - (b.rgba[i - 2] ?? 0)) +
      Math.abs(a.rgba[i - 1] - (b.rgba[i - 1] ?? 0));
    const alpha = Math.max(a.rgba[i], other);
    // Paint of another colour in the same place differs too.
    apart += Math.max(Math.abs(a.rgba[i] - other), Math.min(a.rgba[i], other) * (same / 765));
    all += alpha;
  }
  return all ? Math.round((apart / all) * 100) : 0;
}

/** Each stretch of `from..to` that shows the same drawings, empty stretches included. */
function drawingsBetween(timeline: AnimationTimeline, from: number, to: number, valid: ReadonlySet<string>) {
  const drawings: Array<{ frame: number; hold: number; ids: string[] }> = [];
  for (let f = from; f <= to; f++) {
    const ids = getShownCelIds(timeline, f, valid);
    const last = drawings[drawings.length - 1];
    if (last && last.ids.join('\n') === ids.join('\n')) last.hold++;
    else drawings.push({ frame: f, hold: 1, ids });
  }
  return drawings;
}

/** Each drawing in the range with its time on screen, and how far it moved from the one before. */
async function timingSheet({ ctx, args, adapter, snapshot }: McpToolContext) {
  const timeline = requireTimeline(snapshot);
  const { fps, totalFrames } = timeline;
  const from = (args.from as number | undefined) ?? 0;
  const to = (args.to as number | undefined) ?? totalFrames - 1;
  if (from > to || to >= totalFrames) throw new ToolError(`from and to must lie in 0..${totalFrames - 1}, from first.`);

  const byId = new Map(snapshot.layers.map((l) => [l.id, l]));
  const all = drawingsBetween(timeline, from, to, new Set(byId.keys()));
  const drawings = all.slice(0, MAX_TILES);
  const layout = layoutContactSheet(drawings.length, snapshot.width, snapshot.height, SHEET_SIZE);
  const size = Math.max(layout.tileWidth, layout.tileHeight);
  const longest = Math.max(...drawings.map((drawing) => drawing.hold));

  const tiles = [];
  const listed: Array<{ frame: number; hold: number; ms: number; empty: boolean; sameAsFrame?: number }> = [];
  const changes: Array<{ from: number; to: number; moved: number; dx: number; dy: number; differentPercent: number }> = [];
  const seen = new Map<string, number>();
  let before: { frame: number; ids: string[] } | null = null;
  // Only the drawings that changed, on a clear ground: a still one on another track, the paper and
  // backgrounds would hold the centre back. A drawing can be a folder, whose paint is inside it.
  const measured = new Map<string, Promise<{ image: RgbaImage; centre: { x: number; y: number } } | null>>();
  const measure = (drawn: string[]) => {
    const key = drawn.join('\n');
    const known = measured.get(key);
    if (known) return known;
    const shown = drawn
      .flatMap((id) => [id, ...getFolderDescendantIds(snapshot.layers, id)])
      .filter((id) => adapter.isLayerEffectivelyVisible(id));
    const found = (async () => {
      const image = shown.length ? await adapter.groups.storyboard.renderLayers(ctx.docId, shown, 512) : null;
      const centre = paintedCentre(image);
      return image && centre ? { image, centre } : null;
    })();
    measured.set(key, found);
    return found;
  };

  for (const { frame: at, hold, ids } of drawings) {
    const image = await adapter.renderPreview(ctx.docId, size, { frame: at });
    if (!image) throw new ToolError('The preview could not be rendered. The GPU canvas may not be ready.');
    const ms = Math.round((hold * 1000) / fps);
    tiles.push({ image, label: `F${at} X${hold} ${ms}MS`, bar: hold / longest });
    const key = ids.join('\n');
    const sameAsFrame = key ? seen.get(key) : undefined;
    if (key && sameAsFrame === undefined) seen.set(key, at);
    listed.push({ frame: at, hold, ms, empty: !key, ...(sameAsFrame === undefined ? {} : { sameAsFrame }) });

    if (before) {
      const old = before.ids;
      const gone = await measure(old.filter((id) => !ids.includes(id)));
      const come = await measure(ids.filter((id) => !old.includes(id)));
      if (gone && come) {
        const dx = Math.round(((come.centre.x - gone.centre.x) * snapshot.width) / come.image.width);
        const dy = Math.round(((come.centre.y - gone.centre.y) * snapshot.height) / come.image.height);
        changes.push({
          from: before.frame, to: at, moved: Math.round(Math.hypot(dx, dy)), dx, dy,
          differentPercent: differentPercent(gone.image, come.image),
        });
      }
    }
    before = { frame: at, ids };
  }

  const left = all.length - drawings.length;
  const moves = changes.map((c) => `F${c.from}>F${c.to} ${c.moved} px, ${c.differentPercent}% different`).join('; ');
  return imageResult(
    composeContactSheet(layout, tiles),
    `${drawings.length} drawing(s) of frames ${from}..${to} at ${fps} fps, in reading order: frame, hold, time on screen; ` +
      'the bar under each shows the time to scale.' +
      (moves ? ` Moved (centre of the paint, document px): ${moves}.` : ' No movement to measure.') +
      (left > 0 ? ` ${left} more drawing(s): call again from frame ${all[MAX_TILES].frame}.` : ''),
    { fps, from, to, drawings: listed, changes }
  );
}

/** How long the picture at `frame` stays the same, on every track; 0 where nothing is drawn. */
export function holdAt(timeline: AnimationTimeline, frame: number, valid: ReadonlySet<string>): number {
  const key = (at: number) => getShownCelIds(timeline, at, valid).join('\n');
  const shown = key(frame);
  if (!shown) return 0;
  let start = frame;
  let end = frame + 1;
  while (start > 0 && key(start - 1) === shown) start--;
  while (end < timeline.totalFrames && key(end) === shown) end++;
  return end - start;
}

/** At most `max` items, spread over the whole list and keeping both ends. */
export function spread<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))]);
}

function imageResult(image: RgbaImage, summary: string, meta: Record<string, unknown>): McpCallToolResult {
  return {
    content: [
      { type: 'image', data: bytesToBase64(encodeRgbaPng(image.width, image.height, image.rgba)), mimeType: 'image/png' },
      { type: 'text', text: summary },
    ],
    structuredContent: { width: image.width, height: image.height, ...meta },
  };
}

const animationPreview: McpTool = {
  name: 'animation_preview',
  title: 'Animation preview',
  description:
    'See moments of an animation in one picture. Default: contact sheet (F12 X4 = frame 12, hold 4). mode onion follows document onion skin settings (up to 5 per side), with optional previousFrames/nextFrames overrides. mode timing (from..to): every drawing with its time on screen and how far it moved, to judge spacing.',
  schema: objectSchema({
    mode: { type: 'string', enum: ['sheet', 'onion', 'timing'], description: 'Defaults to sheet.' },
    from: { ...frame, description: 'timing only: first frame.' },
    to: { ...frame, description: 'timing only: last frame.' },
    frames: {
      type: 'array', minItems: 1, maxItems: MAX_TILES, items: frame,
      description: 'sheet only: frames to show (defaults to every cel start, max 24).',
    },
    frame: { ...frame, description: 'onion only: frame to inspect (defaults to current).' },
    track: { ...celTrack, description: 'onion only: track compared (defaults to main).' },
    previousFrames: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_ONION_SIDE,
      description: 'onion only: previous drawings (0..5).',
    },
    nextFrames: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_ONION_SIDE,
      description: 'onion only: next drawings (0..5).',
    },
  }),
  kind: 'read',
  async run(tool) {
    const { ctx, args, adapter, snapshot } = tool;
    const timeline = requireTimeline(snapshot);
    const { totalFrames } = timeline;
    if (args.mode === 'timing') {
      if (args.frames || args.frame !== undefined || args.track !== undefined || args.previousFrames !== undefined || args.nextFrames !== undefined) {
        throw new ToolError('Mode timing takes only from and to.');
      }
      return timingSheet(tool);
    }
    if (args.from !== undefined || args.to !== undefined) throw new ToolError('from and to are for mode timing.');
    const onion = args.mode === 'onion';
    const chosen = args.frames as number[] | undefined;
    if (onion && chosen) throw new ToolError('frames is for the sheet. For onion give frame.');
    if (!onion && args.frame !== undefined) throw new ToolError('frame is for mode onion. For the sheet give frames.');
    if (!onion && (args.previousFrames !== undefined || args.nextFrames !== undefined)) {
      throw new ToolError('previousFrames and nextFrames are for mode onion.');
    }
    const outside = [...(chosen ?? []), (args.frame as number | undefined) ?? 0].find((f) => f >= totalFrames);
    if (outside !== undefined) throw new ToolError(`The timeline has ${totalFrames} frames (0..${totalFrames - 1}).`);

    const valid = new Set(snapshot.layers.map((l) => l.id));
    const trackId = (args.track as string | undefined) ?? MAIN_TRACK_ID;
    if (!onion && args.track !== undefined) throw new ToolError('track is for mode onion. The sheet shows every track.');
    requireTrack(timeline, trackId);
    const view = trackView(timeline, trackId);
    const render = async (f: number, size: number) => {
      const image = await adapter.renderPreview(ctx.docId, size, { frame: f });
      if (!image) throw new ToolError('The preview could not be rendered. The GPU canvas may not be ready.');
      return image;
    };

    if (onion) {
      const at = (args.frame as number | undefined) ?? timeline.currentFrame;
      const docOnion = timeline.onionSkin;
      const prevCount = Math.max(
        0,
        Math.min(MAX_ONION_SIDE, (args.previousFrames as number | undefined) ?? docOnion?.prevFrames ?? 1)
      );
      const nextCount = Math.max(
        0,
        Math.min(MAX_ONION_SIDE, (args.nextFrames as number | undefined) ?? docOnion?.nextFrames ?? 1)
      );
      const prevTint = docOnion?.prevTint || '#00bcd4';
      const nextTint = docOnion?.nextTint || '#ec4899';
      const opacity = typeof docOnion?.opacity === 'number' && Number.isFinite(docOnion.opacity)
        ? Math.max(0.05, Math.min(1, docOnion.opacity))
        : 0.35;

      const onionTl: AnimationTimeline = {
        ...view,
        currentFrame: at,
        isPlaying: false,
        mainTrackHidden: false,
        onionSkin: {
          enabled: true,
          prevFrames: prevCount,
          nextFrames: nextCount,
          prevTint,
          nextTint,
          opacity,
        },
      };
      const found = getOnionSkinFrames(onionTl, valid);
      if (found.length === 0) {
        throw new ToolError(`There is no other drawing before or after frame ${at} to compare with.`);
      }

      const ghosts: Parameters<typeof addOnionGhosts>[1] = [];
      const prevStarts: number[] = [];
      const nextStarts: number[] = [];
      for (const ghost of found) {
        const spanStart = getCelSpanAtFrame(view, ghost.frame, valid)?.startFrame ?? ghost.frame;
        if (ghost.direction === 'prev') prevStarts.push(spanStart);
        else nextStarts.push(spanStart);
        const image = await adapter.groups.storyboard.renderLayers(ctx.docId, [ghost.layerId], SHEET_SIZE);
        if (!image) throw new ToolError('The onion skin could not be rendered. The GPU canvas may not be ready.');
        ghosts.push({
          image,
          tint: parseHexTint(ghost.tint, ghost.direction === 'prev' ? BEFORE : AFTER),
          opacity: ghost.opacity,
        });
      }
      prevStarts.sort((a, b) => a - b);
      nextStarts.sort((a, b) => a - b);
      const picture = addOnionGhosts(await render(at, SHEET_SIZE), ghosts);
      const parts = [
        prevStarts.length > 0 ? `previous frame(s) ${prevStarts.join(', ')} (tinted ${prevTint})` : null,
        nextStarts.length > 0 ? `next frame(s) ${nextStarts.join(', ')} (tinted ${nextTint})` : null,
      ].filter(Boolean).join(' and ');
      return imageResult(picture, `Frame ${at} with ${parts} at opacity ${opacity}.`, {
        frame: at,
        before: prevStarts.length > 0 ? prevStarts[prevStarts.length - 1] : null,
        after: nextStarts.length > 0 ? nextStarts[0] : null,
        previousFrames: prevStarts,
        nextFrames: nextStarts,
        prevTint,
        nextTint,
        opacity,
      });
    }

    const starts = getDrawingStartFrames(timeline, valid);
    const frames = chosen ?? spread(starts.length > 0 ? starts : [0], MAX_TILES);
    const layout = layoutContactSheet(frames.length, snapshot.width, snapshot.height, SHEET_SIZE);
    const size = Math.max(layout.tileWidth, layout.tileHeight);
    const tiles = [];
    const shown = [];
    for (const f of frames) {
      const hold = holdAt(timeline, f, valid);
      tiles.push({ image: await render(f, size), label: `F${f} ${hold ? `X${hold}` : '-'}` });
      shown.push({ frame: f, hold });
    }
    const left = chosen ? 0 : starts.length - frames.length;
    return imageResult(
      composeContactSheet(layout, tiles),
      `${frames.length} moment(s) of ${totalFrames} frames at ${timeline.fps} fps, in reading order.` +
        (left > 0 ? ` ${left} cel(s) are left out: give frames to see them.` : ''),
      { fps: timeline.fps, totalFrames, columns: layout.columns, tiles: shown }
    );
  },
};

export const storyboardTools: McpTool[] = [storyboardCreate, animationPreview];
