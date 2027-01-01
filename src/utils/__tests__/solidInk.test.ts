import { describe, expect, it } from 'vitest';
import { listAgentBrushes, resolveAgentBrush } from '../../services/mcp/mcpBrushes';
import { getEffectiveBrushSettings } from '../brushPresetManager';
import { buildNativeBrushConfigPayload } from '../nativeEngineBridge';
import { BUILTIN_BRUSHES } from '../presetBrushes';
import { getOrderedBrushIdsInBuiltinGroup } from '../subToolGroups';

describe('Solid Ink', () => {
  it('is the second pen and needs no tip or paper image', () => {
    const pens = BUILTIN_BRUSHES.filter((b) => b.category === 'pen');
    expect(pens[1].id).toBe('solid-ink');
    expect(pens[1].tipGenerator).toBeUndefined();
    expect(pens[1].paperTextureGenerator).toBeUndefined();
  });

  it('reaches people who had arranged their pens, after their own order', () => {
    const order = getOrderedBrushIdsInBuiltinGroup('pen', [], [], {}, { pen: ['real-g-pen', 'g-pen'] });
    expect(order.slice(0, 2)).toEqual(['real-g-pen', 'g-pen']);
    expect(order).toContain('solid-ink');
  });

  it('sends the engine a hard round nib with taper and stabilization', async () => {
    const settings = getEffectiveBrushSettings('solid-ink');
    const config = await buildNativeBrushConfigPayload('brush', settings, '#000000', '#ffffff');
    expect(config).toMatchObject({ hardness: 1, flow: 1, opacity: 1, stabilization: 12 });
    expect(config.taper).toMatchObject({ useIn: true, useOut: true, inLength: 16, outLength: 16 });
    expect(config.colorMixing).toBe(false);
  });

  it('is offered to agents by brushId without simplifications', async () => {
    const listed = listAgentBrushes('pen').find((b) => b.id === 'solid-ink');
    expect(listed).toMatchObject({ name: 'Solid Ink', defaultSize: 8 });
    expect(listed?.simplified).toBeUndefined();
    const brush = await resolveAgentBrush('solid-ink');
    expect(brush?.tips).toEqual([]);
  });
});
