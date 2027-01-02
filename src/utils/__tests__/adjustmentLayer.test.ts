import { describe, expect, it } from 'vitest';
import { ADJUSTMENT_NAME_TEMPLATES, defaultAdjustmentData } from '../adjustmentLayer';
import { sanitizeWireLayer } from '../collabSyncUtils';
import type { AdjustmentLayerData, LayerItem } from '../../types/editor';

const ALL_TYPES = [
  'curves',
  'gradient-map',
  'levels',
  'color-balance',
  'brightness-contrast',
  'hue-saturation',
  'posterize',
  'invert',
  'threshold',
] as const;

describe('live adjustment types & collab sync', () => {
  it('provides name templates and defaults for all 9 adjustment types', () => {
    for (const type of ALL_TYPES) {
      expect(ADJUSTMENT_NAME_TEMPLATES[type as AdjustmentLayerData['type']]).toBeTruthy();
      const data = defaultAdjustmentData(type as AdjustmentLayerData['type']);
      expect(data.type).toBe(type);
    }
  });

  it('preserves all 9 adjustment types through collab sync sanitization', () => {
    for (const type of ALL_TYPES) {
      const data = { type } as AdjustmentLayerData;
      const raw = {
        id: `adj-${type}`,
        name: `Adj ${type}`,
        type: 'adjustment',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        parentId: null,
        adjustmentData: data,
      } as LayerItem;
      const sanitized = sanitizeWireLayer(raw);
      expect(sanitized?.adjustmentData?.type).toBe(type);
    }
  });
});
