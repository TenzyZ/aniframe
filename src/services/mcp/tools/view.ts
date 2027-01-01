/** `view_set`: changes the artist's view of the canvas. It never touches the drawing, its revision or its history. */
import type { ScreenPixels } from '../../../stores/useInspectStore';
import { docPoint, objectSchema } from '../mcpSchema';
import { ToolError, textResult, type DocPoint, type McpCrop, type McpTool } from '../mcpToolKit';
import { rectSchema } from './raster';

export interface ViewRequest {
  /** Show this part of the document, as large as the window allows. */
  area?: McpCrop;
  /** 1 is 100 %. */
  zoom?: number;
  center?: DocPoint;
  /** Degrees, clockwise. */
  rotation?: number;
  flipX?: boolean;
  flipY?: boolean;
  /** Show the whole canvas. */
  fit?: boolean;
}

/** How the screen draws what it shows, whatever the view. */
export interface InspectRequest {
  pixels?: ScreenPixels;
  backing?: 'none' | 'green';
}

export interface ViewState {
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  /** The document rectangle that is in view, kept inside the canvas. */
  area: McpCrop;
}

export interface ViewAdapter {
  /** Starts the move and answers with where it ends. Throws while the artist is moving the view. */
  set(docId: string, request: ViewRequest): Promise<ViewState>;
  show(docId: string, request: InspectRequest): void;
}

declare module '../mcpToolKit' {
  interface McpAdapterGroups {
    view: ViewAdapter;
  }
}

const viewSet: McpTool = {
  name: 'view_set',
  title: 'Move the view',
  description:
    "Zoom the artist's screen to an area, or set zoom (1 = 100%) and center, rotation (degrees) or flip; fit shows the whole canvas. pixels: hard or smooth edges (auto: hard from 400%). backing green shows holes in paint. Changes nothing in the drawing.",
  schema: objectSchema({
    area: rectSchema,
    zoom: { type: 'number', minimum: 0.01, maximum: 32 },
    center: docPoint,
    rotation: { type: 'number', minimum: -360, maximum: 360 },
    flipX: { type: 'boolean' },
    flipY: { type: 'boolean' },
    fit: { type: 'boolean' },
    pixels: { type: 'string', enum: ['auto', 'sharp', 'smooth'] },
    backing: { type: 'string', enum: ['none', 'green'] },
  }),
  kind: 'editor',
  async run({ args, adapter, ctx, snapshot }) {
    const { pixels, backing, ...request } = args as ViewRequest & InspectRequest;
    const framings = [request.area !== undefined, request.zoom !== undefined || request.center !== undefined, request.fit === true];
    if (framings.filter(Boolean).length > 1) throw new ToolError('Give area, or zoom and center, or fit: one of the three. The view did not move.');
    const moves = framings.some(Boolean) || request.rotation !== undefined || request.flipX !== undefined || request.flipY !== undefined;
    if (!moves && pixels === undefined && backing === undefined) {
      throw new ToolError('Give area, zoom, center, rotation, flipX, flipY, fit, pixels or backing. The view did not move.');
    }
    const { area } = request;
    if (area && (area.x >= snapshot.width || area.y >= snapshot.height || area.x + area.width <= 0 || area.y + area.height <= 0)) {
      throw new ToolError(`The area must touch the ${snapshot.width}x${snapshot.height} document. The view did not move.`);
    }
    // The move goes first: when it is refused, nothing at all has changed.
    const view = moves ? await adapter.groups.view.set(ctx.docId, request) : null;
    if (pixels !== undefined || backing !== undefined) adapter.groups.view.show(ctx.docId, { pixels, backing });
    const said = [
      view && `The screen shows the area at (${view.area.x}, ${view.area.y}), ${view.area.width}x${view.area.height}, at ${Math.round(view.zoom * 100)}%.`,
      pixels && `Pixels on screen: ${pixels}.`,
      backing && `Green backing ${backing === 'green' ? 'on' : 'off'}.`,
      'The drawing is unchanged.',
    ];
    return textResult(said.filter(Boolean).join(' '), { ...view, ...(pixels && { pixels }), ...(backing && { backing }) });
  },
};

export const viewTools: McpTool[] = [viewSet];
