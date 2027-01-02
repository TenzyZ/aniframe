/**
 * The pictures in the artist's References panel, by item ID. Agents reach them only while the
 * artist shares the panel, never learn where a picture came from and never change the panel.
 */
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { hydrateSubViewImages, useSubViewStore } from '../../../stores/useSubViewStore';
import { sanitizeImportedLayerName } from '../../../utils/fileDropImport';
import { cropRgba, fitSize, shrinkRgba, type Rect, type Rgba } from '../../../utils/pixelPatch';
import { celTrack, coordinate, frame, objectSchema, revision, unitInterval, type JsonSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool, type McpToolContext } from '../mcpToolKit';
import { encodeRgbaPng } from '../pngEncode';
import { guardCommit, requireIdle } from './commitGuard';
import { decodePicture, pngResult, putIntoDrawing, rectSchema, type PictureFit } from './raster';
import { composeContactSheet, gridLayout, type RgbaImage } from '../../../utils/contactSheet';

/** What `reference_view` shows a whole picture at, unless the agent asks for more. */
const VIEW_SIZE = 1024;

const referenceId: JsonSchema = { type: 'string', minLength: 1, maxLength: 200, description: 'An ID from reference_list.' };

/** Asked again after every slow step: the artist can stop sharing at any moment. */
export function requireShared({ options }: McpToolContext): void {
  if (!options.references) {
    throw new ToolError(
      'The artist has not shared the References panel. Ask them to open the robot button in Aniframe and turn on "Share References with agents". Nothing was changed.'
    );
  }
}

/** Pictures an agent pinned itself, and who holds them already. Gone when Aniframe closes. */
const ownPins = new Map<string, { src: string; owners: Set<string> }>();
const ownerOf = ({ ctx }: McpToolContext) => ctx.clientId || ctx.sessionId;

export function rememberOwnPin(id: string, src: string): void {
  ownPins.set(id, { src, owners: new Set() });
}

/** The agent sent these very bytes and the artist allowed them, so it may look at this item. */
export function grantOwnPin(tool: McpToolContext, id: string): void {
  ownPins.get(id)?.owners.add(ownerOf(tool));
}

/** `reference_view` alone: sharing, or the caller's own pin while the artist has not changed it. */
function requireLook(tool: McpToolContext, id: string): void {
  const pin = ownPins.get(id);
  if (pin?.owners.has(ownerOf(tool))) {
    const src = useSubViewStore.getState().items.find((item) => item.id === id)?.src;
    if (!src || src === pin.src) return;
  }
  requireShared(tool);
}

function findReference(id: string) {
  const found = useSubViewStore.getState().items.find((item) => item.id === id);
  if (!found) throw new ToolError(`There is no reference "${id}". Call reference_list.`);
  return found;
}

/** The named picture, waiting for it to load from storage. */
async function storedReference(tool: McpToolContext, gate: () => void = () => requireShared(tool)) {
  gate();
  const id = tool.args.id as string;
  let item = findReference(id);
  if (!item.src) {
    await hydrateSubViewImages();
    item = findReference(id);
  }
  if (!item.src) {
    throw new ToolError(`The picture "${item.name}" is no longer stored. Ask the artist to open it in References again.`);
  }
  gate();
  return item;
}

/** The picture file inside a data URL, which holds vector art as text now and then. */
function fileBytes(src: string): Uint8Array {
  const comma = src.indexOf(',');
  const body = src.slice(comma + 1);
  return src.slice(0, comma).endsWith(';base64')
    ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(body));
}

function cropPicture(picture: Rgba, crop: Rect | undefined): Rgba {
  if (!crop) return picture;
  if (crop.x + crop.width > picture.width || crop.y + crop.height > picture.height) {
    throw new ToolError(`The crop must lie inside the ${picture.width}x${picture.height} picture.`);
  }
  return { width: crop.width, height: crop.height, rgba: cropRgba({ x: 0, y: 0, ...picture }, crop) };
}

/** The pixels of the named picture, or of `args.crop` of it, at its own size. */
export async function readReference(tool: McpToolContext, gate: () => void = () => requireShared(tool)) {
  const item = await storedReference(tool, gate);
  const picture = cropPicture(await decodePicture(tool, fileBytes(item.src), 'original'), tool.args.crop as Rect | undefined);
  gate();
  return { item, picture };
}

/** The picture over white at a new size, each pixel the mean of the pixels it covers. */
function resample(image: RgbaImage, width: number, height: number): Rgba {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const top = Math.floor((y * image.height) / height);
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const left = Math.floor((x * image.width) / width);
      const right = Math.max(left + 1, Math.floor(((x + 1) * image.width) / width));
      const sums = [0, 0, 0];
      for (let row = top; row < bottom; row++) {
        for (let column = left; column < right; column++) {
          const at = (row * image.width + column) * 4;
          const alpha = image.rgba[at + 3] / 255;
          for (let c = 0; c < 3; c++) sums[c] += image.rgba[at + c] * alpha + 255 * (1 - alpha);
        }
      }
      const count = (bottom - top) * (right - left);
      rgba.set([sums[0] / count, sums[1] / count, sums[2] / count, 255], (y * width + x) * 4);
    }
  }
  return { width, height, rgba };
}

/** The reference left, the drawing right, at one height, so proportions can be compared. */
async function besideDrawing(tool: McpToolContext, name: string, picture: Rgba, gate: () => void) {
  const { args, ctx, adapter, snapshot, options } = tool;
  const { crop } = args.beside as { crop?: Rect };
  const area = crop ?? { x: 0, y: 0, width: snapshot.width, height: snapshot.height };
  if (area.x + area.width > snapshot.width || area.y + area.height > snapshot.height) {
    throw new ToolError(`beside.crop must lie inside the ${snapshot.width}x${snapshot.height} document.`);
  }
  const maxSize = (args.maxSize as number | undefined) ?? 1536;
  // Rendering ends a stroke in progress.
  await requireIdle(adapter, options);
  tool.readSnapshot();
  const drawing = await adapter.renderPreview(ctx.docId, maxSize, { crop });
  if (!drawing) throw new ToolError('The drawing could not be rendered. The GPU canvas may not be ready.');
  tool.readSnapshot();
  gate();

  const aspects = [picture.width / picture.height, area.width / area.height];
  // Two tiles, the gaps and the number under each fit inside maxSize.
  const height = Math.max(1, Math.floor(Math.min((maxSize - 18) / 2 / Math.max(...aspects), maxSize - 28, Math.max(picture.height, area.height))));
  const widths = aspects.map((aspect) => Math.max(1, Math.round(height * aspect)));
  const tile = Math.max(...widths);
  const tiles = [picture, drawing].map((image, side) => {
    const shown = resample(image, widths[side], height);
    const rgba = new Uint8ClampedArray(tile * height * 4);
    const left = Math.floor((tile - shown.width) / 2);
    for (let row = 0; row < height; row++) {
      rgba.set(shown.rgba.subarray(row * shown.width * 4, (row + 1) * shown.width * 4), (row * tile + left) * 4);
    }
    return { image: { width: tile, height, rgba }, label: `${side + 1}` };
  });
  const layout = gridLayout(2, 1, tile, height, Math.max(tile, height), Number.MAX_SAFE_INTEGER);
  const gap = (layout.width - 2 * tile) / 3;
  const sheet = composeContactSheet(layout, tiles);
  const referenceCrop = args.crop as Rect | undefined;
  const sides = [referenceCrop ?? { x: 0, y: 0 }, area].map((origin, side) => ({
    x: gap + side * (tile + gap) + Math.floor((tile - widths[side]) / 2),
    y: gap,
    width: widths[side],
    height,
    scale: height / (side === 0 ? picture.height : area.height),
    originX: origin.x,
    originY: origin.y,
  }));
  const [left, right] = sides;
  const mapping = (side: typeof left) =>
    `(sheet - (${side.x}, ${side.y})) / ${Number(side.scale.toFixed(4))} + (${side.originX}, ${side.originY})`;
  return pngResult(
    { width: sheet.width, height: sheet.height, rgba: new Uint8ClampedArray(sheet.rgba.buffer) },
    `1, left: "${name}". 2, right: the drawing. Reference pixel = ${mapping(left)}. Document pixel = ${mapping(right)}.`,
    { reference: left, drawing: right, width: sheet.width, height: sheet.height }
  );
}

/** A file to import: the stored one, or a PNG of a crop or of vector art, which the importers cannot read. */
async function referenceFile(tool: McpToolContext) {
  const item = await storedReference(tool);
  if (tool.args.crop === undefined && !item.src.startsWith('data:image/svg')) {
    return { name: item.name, bytes: fileBytes(item.src) };
  }
  const { picture } = await readReference(tool);
  return { name: item.name, bytes: encodeRgbaPng(picture.width, picture.height, picture.rgba) };
}

async function placeOnLayer(tool: McpToolContext, fit: PictureFit) {
  const { args, ctx, adapter } = tool;
  const check = await guardCommit(tool);
  const file = await referenceFile(tool);
  const name = sanitizeImportedLayerName(file.name);
  await check();
  const placed = await adapter.groups.files.importImage(ctx.docId, {
    bytes: file.bytes,
    name,
    fit,
    x: args.x as number | undefined,
    y: args.y as number | undefined,
    opacity: args.opacity as number | undefined,
    belowLayerId: null,
    beforeCommit: async () => {
      await check();
      requireShared(tool);
    },
  });
  return tool.finishWrite(
    `Placed "${name}" on a new layer at (${placed.x}, ${placed.y}), ${placed.width}x${placed.height}.`,
    [placed.layerId],
    { ...placed }
  );
}

async function placeInDrawing(tool: McpToolContext, fit: PictureFit) {
  if (tool.args.frame === undefined) throw new ToolError('Give the frame of the drawing to put it into.');
  return putIntoDrawing(
    tool,
    async () => {
      const picture = await decodePicture(tool, (await referenceFile(tool)).bytes, fit);
      const opacity = (tool.args.opacity as number | undefined) ?? 1;
      for (let i = 3; i < picture.rgba.length; i += 4) picture.rgba[i] *= opacity;
      return picture;
    },
    () => requireShared(tool)
  );
}

async function placeAsGuide(tool: McpToolContext, fit: PictureFit) {
  const { args, ctx, adapter, options, snapshot } = tool;
  const { item, picture } = await readReference(tool);
  await requireIdle(adapter, options);
  tool.readSnapshot();
  requireShared(tool);
  const { width, height } = fitSize(fit, picture, snapshot);
  const placement = {
    x: (args.x as number | undefined) ?? (snapshot.width - width) / 2,
    y: (args.y as number | undefined) ?? (snapshot.height - height) / 2,
    width,
    height,
    opacity: (args.opacity as number | undefined) ?? 0.5,
  };
  useReferenceOverlayStore.getState().set(ctx.docId, { ...placement, image: picture, visible: true, fromReferences: true });
  return textResult(
    `"${item.name}" is now the tracing guide at (${placement.x}, ${placement.y}), ${width}x${height}. It is not part of the artwork.`,
    placement
  );
}

export const referenceTools: McpTool[] = [
  {
    name: 'reference_list',
    title: 'List references',
    description:
      "List the pictures in the artist's References panel: ID, name, size and which one is selected. The artist has to share the panel first.",
    schema: objectSchema({}),
    kind: 'read',
    async run(tool) {
      requireShared(tool);
      const { items, activeId } = useSubViewStore.getState();
      const references = items.map(({ id, name, width, height }) => ({ id, name, width, height, active: id === activeId }));
      return {
        content: [{ type: 'text', text: `${references.length} reference(s).` }, { type: 'text', text: JSON.stringify(references) }],
        structuredContent: { references },
      };
    },
  },
  {
    name: 'reference_view',
    title: 'Look at a reference',
    description:
      'See a reference picture. crop, in its own pixels, shows that part at full size; otherwise the picture is shrunk to maxSize (default 1024). beside: one sheet with it and the drawing (beside.crop) at equal height.',
    schema: objectSchema(
      {
        id: referenceId,
        crop: rectSchema,
        maxSize: { type: 'integer', minimum: 64, maximum: 4096 },
        beside: objectSchema({ crop: rectSchema }),
      },
      ['id']
    ),
    kind: 'read',
    async run(tool) {
      const gate = () => requireLook(tool, tool.args.id as string);
      const { item, picture } = await readReference(tool, gate);
      if (tool.args.beside) return besideDrawing(tool, item.name, picture, gate);
      const maxSize = (tool.args.maxSize as number | undefined) ?? (tool.args.crop === undefined ? VIEW_SIZE : 4096);
      const image = shrinkRgba(picture, maxSize);
      return pngResult(image, `"${item.name}", ${image.width}x${image.height}.`, {
        id: item.id,
        width: image.width,
        height: image.height,
        scale: image.width / picture.width,
      });
    },
  },
  {
    name: 'reference_color',
    title: 'Pick a reference colour',
    description: 'Read the colour of a reference picture at x, y in its own pixels, averaged over radius pixels around it.',
    schema: objectSchema(
      {
        id: referenceId,
        x: { type: 'integer', minimum: 0, maximum: 65535 },
        y: { type: 'integer', minimum: 0, maximum: 65535 },
        radius: { type: 'integer', minimum: 0, maximum: 16, description: 'Defaults to 0.' },
      },
      ['id', 'x', 'y']
    ),
    kind: 'read',
    async run(tool) {
      const { picture } = await readReference(tool);
      const { width, height, rgba } = picture;
      const x = tool.args.x as number;
      const y = tool.args.y as number;
      const radius = (tool.args.radius as number | undefined) ?? 0;
      if (x >= width || y >= height) throw new ToolError(`The point must lie inside the ${width}x${height} picture.`);
      const sums = [0, 0, 0];
      let alpha = 0;
      let samples = 0;
      for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
        for (let column = Math.max(0, x - radius); column <= Math.min(width - 1, x + radius); column++) {
          const at = (row * width + column) * 4;
          const weight = rgba[at + 3] / 255;
          sums.forEach((_, c) => (sums[c] += rgba[at + c] * weight));
          alpha += weight;
          samples++;
        }
      }
      if (!alpha) return textResult('The picture is transparent there.', { color: null, opacity: 0 });
      const color = `#${sums.map((sum) => Math.round(sum / alpha).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
      const opacity = Math.round((alpha / samples) * 100) / 100;
      return textResult(`${color} at (${x}, ${y}), opacity ${opacity}.`, { color, opacity });
    },
  },
  {
    name: 'reference_place',
    title: 'Use a reference',
    description:
      "Lay a reference over the canvas as a tracing guide (as guide, never saved), or put it on a layer or cel. layer and cel: Needs the artist's permission to copy pictures.",
    schema: objectSchema(
      {
        expectedRevision: revision,
        id: referenceId,
        as: { type: 'string', enum: ['layer', 'cel', 'guide'] },
        frame: { ...frame, description: 'cel only: the frame whose drawing takes the picture.' },
        track: { ...celTrack, description: 'cel only: animation track ID. Defaults to main.' },
        crop: rectSchema,
        fit: { type: 'string', enum: ['contain', 'cover', 'original'], description: 'Defaults to contain.' },
        x: { ...coordinate, description: 'Left edge on the canvas. Defaults to centred.' },
        y: { ...coordinate, description: 'Top edge on the canvas. Defaults to centred.' },
        opacity: unitInterval,
      },
      ['expectedRevision', 'id', 'as']
    ),
    kind: 'write',
    destructive: true,
    async run(tool) {
      const fit = (tool.args.fit as PictureFit | undefined) ?? 'contain';
      const place = { layer: placeOnLayer, cel: placeInDrawing, guide: placeAsGuide }[tool.args.as as 'layer' | 'cel' | 'guide'];
      return place(tool, fit);
    },
  },
];
