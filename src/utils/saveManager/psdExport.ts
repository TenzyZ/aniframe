import type {
  BlendMode as AgPsdBlendMode,
  Layer as AgPsdLayer,
  LayerEffectsInfo as AgPsdEffectsInfo,
  LayerMaskData as AgPsdMaskData,
  LevelsAdjustmentChannel as AgPsdLevelsChannel,
  RGB as AgPsdRgb,
} from 'ag-psd';
import {
  AdjustmentLayerData,
  BlendMode,
  LayerItem,
  LayerStyles,
  isFolderLikeLayer,
  hasTileBackedLayer,
} from '../../types/editor';
import type { LayerTreeNode } from '../layerTree';
import { toPsdLayerColor } from '../layerOrganization';
import {
  readNativeLayerBoundsRgba,
  readNativeLayerMaskRgba,
} from '../nativeEngineBridge';

export type PsdUnsupportedProperty =
  | 'screentone'
  | 'tone-layer'
  | 'layer-tint'
  | 'text'
  | 'vector-strokes'
  | 'comic-panels'
  | 'reference-layer'
  | 'expression-color'
  | 'animation';

export interface PsdUnsupportedItem {
  /** Empty for something the whole document loses. */
  layerId: string;
  layerName: string;
  property: PsdUnsupportedProperty;
  label: string;
}

/**
 * Lists every Aniframe property that PSD cannot represent natively,
 * grouped by layer name and property so the artist (or agent) sees
 * exactly what would be omitted before saving.
 */
export function findPsdUnsupportedItems(
  layers: LayerItem[],
  document?: { name: string; animated: boolean }
): PsdUnsupportedItem[] {
  const items: PsdUnsupportedItem[] = [];
  if (document?.animated) {
    items.push({ layerId: '', layerName: document.name, property: 'animation', label: 'animation timing' });
  }
  for (const layer of layers) {
    if (layer.isToneLayer) {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'tone-layer',
        label: 'tone layer',
      });
    } else if (layer.toneEnabled) {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'screentone',
        label: 'screentone',
      });
    }
    if (layer.layerColorEnabled) {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'layer-tint',
        label: 'layer tint',
      });
    }
    if (layer.type === 'text') {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'text',
        label: 'text as text',
      });
    }
    if (layer.type === 'vector') {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'vector-strokes',
        label: 'vector strokes',
      });
    }
    if (layer.type === 'frame-folder') {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'comic-panels',
        label: 'comic panels',
      });
    }
    if (layer.isReference) {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'reference-layer',
        label: 'reference layer',
      });
    }
    if (layer.expressionColor === 'monochrome' || layer.expressionColor === 'gray') {
      items.push({
        layerId: layer.id,
        layerName: layer.name,
        property: 'expression-color',
        label: `${layer.expressionColor} expression color`,
      });
    }
  }
  return items;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function hexToAgPsdRgb(hex: string): AgPsdRgb {
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return { r, g, b };
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return { r, g, b };
  }
  return { r: 0, g: 0, b: 0 };
}

const IDENTITY_LEVELS_CHANNEL: AgPsdLevelsChannel = {
  shadowInput: 0,
  highlightInput: 255,
  shadowOutput: 0,
  highlightOutput: 255,
  midtoneInput: 1,
};

export function toAgPsdAdjustment(data: AdjustmentLayerData): AgPsdLayer['adjustment'] {
  switch (data.type) {
    case 'curves': {
      const toPoints = (pts?: [number, number][]) =>
        pts && pts.length >= 2
          ? pts.map(([input, output]) => ({
              input: Math.max(0, Math.min(255, Math.round(input))),
              output: Math.max(0, Math.min(255, Math.round(output))),
            }))
          : undefined;
      return {
        type: 'curves',
        rgb: toPoints(data.curves.rgb) ?? [
          { input: 0, output: 0 },
          { input: 255, output: 255 },
        ],
        red: toPoints(data.curves.r),
        green: toPoints(data.curves.g),
        blue: toPoints(data.curves.b),
      };
    }
    case 'levels': {
      const active: AgPsdLevelsChannel = {
        shadowInput: Math.max(0, Math.min(254, Math.round(data.blackPoint))),
        highlightInput: Math.max(1, Math.min(255, Math.round(data.whitePoint))),
        shadowOutput: Math.max(0, Math.min(255, Math.round(data.outputMin ?? 0))),
        highlightOutput: Math.max(0, Math.min(255, Math.round(data.outputMax ?? 255))),
        midtoneInput: Math.max(0.1, Math.min(10, Number.isFinite(data.gamma) ? data.gamma : 1)),
      };
      return {
        type: 'levels',
        rgb: data.channel === 'rgb' ? active : { ...IDENTITY_LEVELS_CHANNEL },
        red: data.channel === 'r' ? active : { ...IDENTITY_LEVELS_CHANNEL },
        green: data.channel === 'g' ? active : { ...IDENTITY_LEVELS_CHANNEL },
        blue: data.channel === 'b' ? active : { ...IDENTITY_LEVELS_CHANNEL },
      };
    }
    case 'color-balance':
      return {
        type: 'color balance',
        shadows: {
          cyanRed: Math.round(data.shadows[0]),
          magentaGreen: Math.round(data.shadows[1]),
          yellowBlue: Math.round(data.shadows[2]),
        },
        midtones: {
          cyanRed: Math.round(data.midtones[0]),
          magentaGreen: Math.round(data.midtones[1]),
          yellowBlue: Math.round(data.midtones[2]),
        },
        highlights: {
          cyanRed: Math.round(data.highlights[0]),
          magentaGreen: Math.round(data.highlights[1]),
          yellowBlue: Math.round(data.highlights[2]),
        },
        preserveLuminosity: Boolean(data.preserveLuminosity),
      };
    case 'gradient-map': {
      const stops = [...data.stops].sort((a, b) => a.position - b.position);
      return {
        type: 'gradient map',
        name: 'Gradient Map',
        gradientType: 'solid',
        ...(data.interpolation === 'smooth' ? { method: 'smooth' as const } : {}),
        reverse: false,
        dither: false,
        smoothness: 1,
        colorStops: stops.map((s) => ({
          location: clamp01(s.position),
          midpoint: 0.5,
          color: hexToAgPsdRgb(s.color),
        })),
        opacityStops: [
          { location: 0, midpoint: 0.5, opacity: 1 },
          { location: 1, midpoint: 0.5, opacity: 1 },
        ],
      };
    }
    case 'brightness-contrast':
      return {
        type: 'brightness/contrast',
        brightness: Math.max(-100, Math.min(100, Math.round(data.brightness))),
        contrast: Math.max(-100, Math.min(100, Math.round(data.contrast))),
        meanValue: 127,
        useLegacy: true,
      };
    case 'hue-saturation':
      return {
        type: 'hue/saturation',
        master: {
          a: 0,
          b: 0,
          c: 0,
          d: 0,
          hue: Math.max(-180, Math.min(180, Math.round(data.hue))),
          saturation: Math.max(-100, Math.min(100, Math.round(data.saturation))),
          lightness: Math.max(-100, Math.min(100, Math.round(data.lightness))),
        },
      };
    case 'posterize':
      return {
        type: 'posterize',
        levels: Math.max(2, Math.min(255, Math.round(data.levels))),
      };
    case 'invert':
      return { type: 'invert' };
    case 'threshold':
      return {
        type: 'threshold',
        level: Math.max(1, Math.min(255, Math.round(data.threshold))),
      };
  }
}

/**
 * Our angle is where the shadow falls, clockwise from the right. Photoshop's is where the light
 * comes from, anticlockwise, from -180 to 180.
 */
export function toPhotoshopLightAngle(shadowDegrees: number): number {
  const light = (((180 - shadowDegrees) % 360) + 360) % 360;
  return light > 180 ? light - 360 : light;
}

export function toAgPsdEffects(styles?: LayerStyles): AgPsdEffectsInfo | undefined {
  if (!styles) return undefined;
  const effects: AgPsdEffectsInfo = {};
  let any = false;

  if (styles.stroke?.enabled) {
    effects.stroke = [
      {
        enabled: true,
        position: styles.stroke.position,
        fillType: 'color',
        blendMode: 'normal',
        opacity: clamp01(styles.stroke.opacity),
        size: { units: 'Pixels', value: Math.max(1, styles.stroke.size) },
        color: hexToAgPsdRgb(styles.stroke.color),
      },
    ];
    any = true;
  }

  // Both are painted here with normal blending, so any other mode would change their look.
  if (styles.dropShadow?.enabled) {
    effects.dropShadow = [
      {
        enabled: true,
        blendMode: 'normal',
        color: hexToAgPsdRgb(styles.dropShadow.color),
        opacity: clamp01(styles.dropShadow.opacity),
        useGlobalLight: false,
        angle: toPhotoshopLightAngle(styles.dropShadow.angle),
        distance: { units: 'Pixels', value: Math.max(0, styles.dropShadow.distance) },
        size: { units: 'Pixels', value: Math.max(0, styles.dropShadow.blur) },
        choke: { units: 'Pixels', value: Math.max(0, styles.dropShadow.spread) },
      },
    ];
    any = true;
  }

  if (styles.outerGlow?.enabled) {
    effects.outerGlow = {
      enabled: true,
      blendMode: 'normal',
      color: hexToAgPsdRgb(styles.outerGlow.color),
      opacity: clamp01(styles.outerGlow.opacity),
      size: { units: 'Pixels', value: Math.max(0, styles.outerGlow.blur) },
      choke: { units: 'Pixels', value: Math.max(0, styles.outerGlow.spread) },
    };
    any = true;
  }

  return any ? effects : undefined;
}

/**
 * Maps Aniframe BlendMode to ag-psd BlendMode format.
 */
export function toAgPsdBlendMode(mode: BlendMode): AgPsdBlendMode {
  switch (mode) {
    case 'color-dodge':
    case 'color-dodge-glow':
      return 'color dodge';
    case 'color-burn':
      return 'color burn';
    case 'linear-burn':
      return 'linear burn';
    case 'darker-color':
      return 'darker color';
    case 'add-glow':
      return 'linear dodge';
    case 'lighter-color':
      return 'lighter color';
    case 'hard-light':
      return 'hard light';
    case 'soft-light':
      return 'soft light';
    case 'vivid-light':
      return 'vivid light';
    case 'linear-light':
      return 'linear light';
    case 'pin-light':
      return 'pin light';
    case 'hard-mix':
      return 'hard mix';
    case 'pass-through':
      return 'pass through';
    case 'normal':
    case 'multiply':
    case 'screen':
    case 'overlay':
    case 'darken':
    case 'lighten':
    case 'difference':
    case 'exclusion':
    case 'subtract':
    case 'divide':
    case 'hue':
    case 'saturation':
    case 'color':
    case 'luminosity':
      return mode;
    default:
      return 'normal';
  }
}

async function extractNativeLayerMaskForPsd(
  layer: LayerItem,
  docId?: string | null
): Promise<AgPsdMaskData | undefined> {
  if (!layer.hasMask && !layer.maskCanvas) {
    return undefined;
  }
  const nativeMask = await readNativeLayerMaskRgba(layer.id, docId);
  if (!nativeMask || nativeMask.width <= 0 || nativeMask.height <= 0) {
    return undefined;
  }
  return {
    top: 0,
    left: 0,
    bottom: nativeMask.height,
    right: nativeMask.width,
    defaultColor: nativeMask.defaultColor,
    disabled: layer.maskEnabled === false,
    positionRelativeToLayer: layer.maskLinked === false,
    imageData: {
      data: nativeMask.rgba,
      width: nativeMask.width,
      height: nativeMask.height,
    },
  };
}

/**
 * Builds an `ag-psd` layer tree by reading tight per-layer bounding boxes and masks
 * directly from Rust `ink-engine` (`readNativeLayerBoundsRgba` / `readNativeLayerMaskRgba`)
 * with ZERO DOM `<canvas>` allocations.
 *
 * `shown` hides the drawings of an animation that are not on the current frame: a PSD has no
 * frames and would stack them all.
 */
export async function buildPsdLayerTree(
  nodes: LayerTreeNode[],
  docId?: string | null,
  shown: Record<string, boolean> = {}
): Promise<AgPsdLayer[]> {
  const result: AgPsdLayer[] = [];

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    const layer = node.layer;
    const isFolder = isFolderLikeLayer(layer);
    const isAdjustment = layer.type === 'adjustment' && Boolean(layer.adjustmentData);
    if (!isFolder && !isAdjustment && !hasTileBackedLayer(layer)) continue;

    const psdLayer: AgPsdLayer = {
      name: layer.name,
      hidden: !layer.visible || shown[layer.id] === false,
      opacity: Math.max(0, Math.min(1, layer.opacity ?? 1)),
      blendMode: toAgPsdBlendMode(layer.blendMode),
    };

    if (layer.clipped) {
      psdLayer.clipping = true;
    }

    const psdColor = toPsdLayerColor(layer.colorLabel);
    if (psdColor) {
      psdLayer.layerColor = psdColor;
    }

    if (layer.alphaLocked || layer.locked) {
      psdLayer.protected = {
        transparency: Boolean(layer.alphaLocked),
        composite: Boolean(layer.locked),
        position: Boolean(layer.locked),
      };
      if (layer.alphaLocked) {
        psdLayer.transparencyProtected = true;
      }
    }

    const mask = await extractNativeLayerMaskForPsd(layer, docId);
    if (mask) {
      psdLayer.mask = mask;
    }

    const effects = toAgPsdEffects(layer.styles);
    if (effects) {
      psdLayer.effects = effects;
    }

    if (isFolder) {
      psdLayer.opened = !layer.collapsed;
      psdLayer.children = await buildPsdLayerTree(node.children, docId, shown);
    } else if (isAdjustment && layer.adjustmentData) {
      psdLayer.adjustment = toAgPsdAdjustment(layer.adjustmentData);
    } else {
      const bounds = await readNativeLayerBoundsRgba(layer.id, docId);
      if (bounds && bounds.width > 0 && bounds.height > 0) {
        psdLayer.left = bounds.x;
        psdLayer.top = bounds.y;
        psdLayer.right = bounds.x + bounds.width;
        psdLayer.bottom = bounds.y + bounds.height;
        psdLayer.imageData = {
          data: bounds.rgba,
          width: bounds.width,
          height: bounds.height,
        };
      }
    }

    result.push(psdLayer);
  }

  return result;
}
