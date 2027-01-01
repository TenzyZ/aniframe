import type { AdjustmentLayerData } from '../types/editor';

export const ADJUSTMENT_NAME_TEMPLATES: Record<AdjustmentLayerData['type'], string> = {
  curves: 'Curves {n}',
  'gradient-map': 'Gradient Map {n}',
  levels: 'Levels {n}',
  'color-balance': 'Color Balance {n}',
  'brightness-contrast': 'Brightness/Contrast {n}',
  'hue-saturation': 'Hue/Saturation {n}',
  posterize: 'Posterize {n}',
  invert: 'Invert {n}',
  threshold: 'Threshold {n}',
};

/** A new adjustment layer of this kind, which changes nothing until edited (except gradient map, invert, posterize, threshold). */
export function defaultAdjustmentData(type: AdjustmentLayerData['type']): AdjustmentLayerData {
  switch (type) {
    case 'curves':
      return {
        type: 'curves',
        curves: {
          rgb: [[0, 0], [255, 255]],
          r: [[0, 0], [255, 255]],
          g: [[0, 0], [255, 255]],
          b: [[0, 0], [255, 255]],
        },
      };
    case 'gradient-map':
      return {
        type: 'gradient-map',
        stops: [
          { position: 0, color: '#000000' },
          { position: 1, color: '#ffffff' },
        ],
        interpolation: 'smooth',
      };
    case 'levels':
      return {
        type: 'levels',
        blackPoint: 0,
        gamma: 1.0,
        whitePoint: 255,
        outputMin: 0,
        outputMax: 255,
        channel: 'rgb',
      };
    case 'color-balance':
      return {
        type: 'color-balance',
        shadows: [0, 0, 0],
        midtones: [0, 0, 0],
        highlights: [0, 0, 0],
        preserveLuminosity: true,
      };
    case 'brightness-contrast':
      return {
        type: 'brightness-contrast',
        brightness: 0,
        contrast: 0,
      };
    case 'hue-saturation':
      return {
        type: 'hue-saturation',
        hue: 0,
        saturation: 0,
        lightness: 0,
      };
    case 'posterize':
      return {
        type: 'posterize',
        levels: 4,
      };
    case 'invert':
      return {
        type: 'invert',
      };
    case 'threshold':
      return {
        type: 'threshold',
        threshold: 128,
      };
  }
}
