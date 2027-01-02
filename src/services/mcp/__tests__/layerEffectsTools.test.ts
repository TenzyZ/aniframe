import { describe, expect, it } from 'vitest';
import { editor, layer } from './layerToolsFixture';

const layers = () => [
  layer('ink'),
  layer('locked', { locked: true }),
  layer('hidden', { visible: false }),
  layer('folder', { type: 'folder' }),
  layer('words', { type: 'text' }),
  layer('layer-bg'),
];

describe('layer effect tools', () => {
  it('layer_style sets, changes and removes styles, and agent_undo takes it back', async () => {
    const ink = layer('ink', { styles: { stroke: { enabled: true, size: 9, color: '#000000', position: 'outside', opacity: 1 } } });
    const e = editor([ink, layer('folder', { type: 'folder' })]);
    await e.call('layer_style', { layerId: 'ink', outline: { color: '#ff0000' }, outerGlow: { blur: 20 } });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'ink', {
      styles: {
        stroke: { enabled: true, size: 9, color: '#FF0000', position: 'outside', opacity: 1 },
        outerGlow: expect.objectContaining({ enabled: true, blur: 20 }),
      },
    }, 'Layer Styles');
    await e.call('layer_style', { layerId: 'ink', remove: ['outline'] });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toMatchObject({ styles: { stroke: { enabled: false, size: 9 } } });
    expect((await e.call('agent_undo', {})).isError).toBeFalsy();
    expect(e.undoTo).toHaveBeenCalledWith('doc-1', 2, expect.anything());
    expect(await e.error('layer_style', { layerId: 'ink' })).toMatch(/Give outline/);
    expect(await e.error('layer_style', { layerId: 'ink', outline: {}, remove: ['outline'] })).toMatch(/set and removed/);
    expect(await e.error('layer_style', { layerId: 'folder', outline: {} })).toMatch(/pixels/);
  });

  it('refuses locked and Background layers, and refuses hidden layers only on pixel tools', async () => {
    const e = editor(layers());
    for (const [name, args] of [
      ['layer_style', { outline: {} }],
      ['layer_mask', { action: 'add' }],
      ['layer_tone', {}],
      ['layer_color', { expression: 'gray' }],
      ['layer_rasterize', {}],
    ] as const) {
      expect(await e.error(name, { layerId: 'locked', ...args }), name).toMatch(/locked/);
      expect(await e.error(name, { layerId: 'layer-bg', ...args }), name).toMatch(/Background/);
    }
    for (const [name, args] of [
      ['layer_mask', { action: 'add' }],
      ['layer_rasterize', {}],
    ] as const) {
      expect(await e.error(name, { layerId: 'hidden', ...args }), name).toMatch(/hidden/);
    }
    expect(e.effects.patchLayer).not.toHaveBeenCalled();
  });

  it('allows property-only effect tools on hidden layers and reports hidden in the picture', async () => {
    const hidden = layer('hidden', { name: 'Rough', visible: false });
    const e = editor([hidden]);
    const blank = { width: 16, height: 16, rgba: new Uint8Array(16 * 16 * 4) };
    (e.adapter as unknown as { renderPreview: () => Promise<typeof blank> }).renderPreview = async () => blank;

    const tinted = await e.call('layer_color', { layerId: 'hidden', color: '#3366ff' });
    expect(tinted.isError).toBeFalsy();
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith(
      'doc-1',
      'hidden',
      { layerColorEnabled: true, layerColor: '#3366FF', layerSubColor: '#FFFFFF' },
      'Color'
    );
    const combinedText = tinted.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(combinedText).toMatch(/hidden/i);

    const styled = await e.call('layer_style', { layerId: 'hidden', outline: { size: 3 } });
    expect(styled.isError).toBeFalsy();

    const toned = await e.call('layer_tone', { layerId: 'hidden', linesPerInch: 45 });
    expect(toned.isError).toBeFalsy();
  });

  it('layer_mask add accepts fromLayerId including on a folder', async () => {
    const e = editor([
      layer('folder', { type: 'folder' }),
      layer('base'),
      layer('masked', { hasMask: true }),
    ]);
    const region = { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 };
    const added = await e.call('layer_mask', { layerId: 'folder', action: 'add', fromLayerId: 'base' });
    expect(added.isError).toBeFalsy();
    expect(e.effects.addMask).toHaveBeenCalledWith('doc-1', 'folder', null, 'base');
    expect(await e.error('layer_mask', { layerId: 'folder', action: 'add', fromLayerId: 'base', region })).toMatch(/not both/i);
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'remove', fromLayerId: 'base' })).toMatch(/only applies to add/i);
    expect(await e.error('layer_mask', { layerId: 'base', action: 'add', fromLayerId: 'folder' })).toMatch(/pixels/i);
  });

  it('layer_mask adds, paints, toggles and removes, only where that makes sense', async () => {
    const e = editor([layer('ink'), layer('masked', { hasMask: true })]);
    const region = { shape: 'rectangle', x: 0, y: 0, width: 10, height: 10 };
    await e.call('layer_mask', { layerId: 'ink', action: 'add', region });
    expect(e.effects.addMask).toHaveBeenCalledWith('doc-1', 'ink', expect.objectContaining(region));
    await e.call('layer_mask', { layerId: 'masked', action: 'hide', region });
    expect(e.effects.paintMask).toHaveBeenCalledWith('doc-1', 'masked', expect.objectContaining(region), false);
    await e.call('layer_mask', { layerId: 'masked', action: 'disable' });
    expect(e.effects.patchLayer).toHaveBeenCalledWith('doc-1', 'masked', { maskEnabled: false }, 'Toggle Layer Mask');
    await e.call('layer_mask', { layerId: 'masked', action: 'remove' });
    expect(e.effects.removeMask).toHaveBeenCalledWith('doc-1', 'masked');
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'add' })).toMatch(/already has a mask/);
    expect(await e.error('layer_mask', { layerId: 'ink', action: 'show', region })).toMatch(/no mask/);
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'hide' })).toMatch(/needs a region/);
    expect(await e.error('layer_mask', { layerId: 'masked', action: 'remove', region })).toMatch(/does not apply/);
    expect(await e.error('layer_mask', { layerId: 'ink', action: 'add', region: { ...region, x: 900 } })).toMatch(/outside/);
    const enabled = await e.call('layer_mask', { layerId: 'masked', action: 'enable' });
    expect(enabled.content[0]).toMatchObject({ text: expect.stringMatching(/already enabled/) });
  });

  it('layer_tone tones a layer, turns it off and makes tone layers', async () => {
    const e = editor([layer('ink'), layer('toned', { toneEnabled: true, isToneLayer: true, toneDensity: 30 })]);
    await e.call('layer_tone', { layerId: 'ink', linesPerInch: 32 });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'ink', {
      toneEnabled: true, toneFrequency: 32, toneAngle: 45, toneDotShape: 'circle', toneDensity: 40, toneDensityType: 'image',
    }, 'Screentone');
    await e.call('layer_tone', { layerId: 'toned', density: 70 });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toMatchObject({ toneDensity: 70, toneDensityType: 'specified' });
    await e.call('layer_tone', { layerId: 'toned', off: true });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toEqual({ toneEnabled: false });
    const made = await e.call('layer_tone', { name: 'Shade', density: 20 });
    expect(made.structuredContent).toMatchObject({ layerId: 'tone-new' });
    expect(e.effects.addToneLayer).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      name: 'Shade',
      tone: expect.objectContaining({ isToneLayer: true, toneDensity: 20, toneDensityType: 'specified' }),
      region: expect.objectContaining({ shape: 'rectangle', width: 800, height: 600 }),
    }));
    expect(await e.error('layer_tone', { layerId: 'ink', density: 10 })).toMatch(/density only applies/);
    expect(await e.error('layer_tone', { layerId: 'ink', region: { shape: 'layer_pixels' } })).toMatch(/new tone layer/);
    expect(await e.error('layer_tone', { layerId: 'toned', off: true, angle: 10 })).toMatch(/cannot be combined/);
    expect(await e.error('layer_tone', { off: true })).toMatch(/needs a layerId/);
    expect(await e.error('layer_tone', { region: { shape: 'layer_pixels' } })).toMatch(/no pixels/);
    expect(await e.error('layer_tone', { region: { shape: 'magic_wand', x: 1, y: 1 } })).toMatch(/allLayers/);
  });

  it('adjustment_layer creates and updates, refusing fields of another kind', async () => {
    const levels = { type: 'levels' as const, blackPoint: 10, gamma: 1, whitePoint: 240, outputMin: 0, outputMax: 255, channel: 'rgb' as const };
    const e = editor([layer('ink'), layer('levels', { type: 'adjustment', adjustmentData: levels })]);
    const made = await e.call('adjustment_layer', { type: 'curves', clipped: true, curves: { rgb: [[255, 255], [0, 40]] } });
    expect(made.structuredContent).toMatchObject({ layerId: 'adj-new' });
    expect(e.effects.addAdjustmentLayer).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      clipped: true,
      data: expect.objectContaining({ type: 'curves', curves: expect.objectContaining({ rgb: [[0, 40], [255, 255]] }) }),
    }));
    await e.call('adjustment_layer', { layerId: 'levels', gamma: 2 });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith('doc-1', 'levels', { adjustmentData: { ...levels, gamma: 2 } }, 'Update Adjustment');
    expect(await e.error('adjustment_layer', {})).toMatch(/type/);
    expect(await e.error('adjustment_layer', { type: 'curves', gamma: 2 })).toMatch(/does not apply to curves/);
    expect(await e.error('adjustment_layer', { layerId: 'ink', gamma: 2 })).toMatch(/not an adjustment layer/);
    expect(await e.error('adjustment_layer', { layerId: 'levels', inBlack: 250 })).toMatch(/inBlack below/);
    expect(await e.error('adjustment_layer', { layerId: 'levels', name: 'x' })).toMatch(/new layer/);
    expect(await e.error('adjustment_layer', { type: 'curves', curves: { r: [[0, 1], [0, 9]] } })).toMatch(/same input/);
  });

  it('adjustment_layer supports brightness_contrast, hue_saturation, posterize, invert and threshold', async () => {
    const e = editor([
      layer('ink'),
      layer('bc', {
        type: 'adjustment',
        visible: false,
        adjustmentData: { type: 'brightness-contrast', brightness: 10, contrast: 0 },
      }),
    ]);

    expect((await e.call('adjustment_layer', { type: 'brightness_contrast', brightness: 20, contrast: -10 })).isError).toBeFalsy();
    expect(e.effects.addAdjustmentLayer).toHaveBeenLastCalledWith('doc-1', expect.objectContaining({
      data: { type: 'brightness-contrast', brightness: 20, contrast: -10 },
    }));

    expect((await e.call('adjustment_layer', { type: 'hue_saturation', hue: -45, saturation: 30, lightness: 5 })).isError).toBeFalsy();
    expect(e.effects.addAdjustmentLayer).toHaveBeenLastCalledWith('doc-1', expect.objectContaining({
      data: { type: 'hue-saturation', hue: -45, saturation: 30, lightness: 5 },
    }));

    expect((await e.call('adjustment_layer', { type: 'posterize', levels: 5 })).isError).toBeFalsy();
    expect(e.effects.addAdjustmentLayer).toHaveBeenLastCalledWith('doc-1', expect.objectContaining({
      data: { type: 'posterize', levels: 5 },
    }));

    expect((await e.call('adjustment_layer', { type: 'invert' })).isError).toBeFalsy();
    expect(e.effects.addAdjustmentLayer).toHaveBeenLastCalledWith('doc-1', expect.objectContaining({
      data: { type: 'invert' },
    }));

    expect((await e.call('adjustment_layer', { type: 'threshold', threshold: 160 })).isError).toBeFalsy();
    expect(e.effects.addAdjustmentLayer).toHaveBeenLastCalledWith('doc-1', expect.objectContaining({
      data: { type: 'threshold', threshold: 160 },
    }));

    // Updating a hidden adjustment layer works too
    expect((await e.call('adjustment_layer', { layerId: 'bc', contrast: 35 })).isError).toBeFalsy();
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith(
      'doc-1',
      'bc',
      { adjustmentData: { type: 'brightness-contrast', brightness: 10, contrast: 35 } },
      'Update Adjustment'
    );

    expect(await e.error('adjustment_layer', { type: 'invert', brightness: 10 })).toMatch(/does not apply to invert/);
    expect(await e.error('adjustment_layer', { type: 'posterize', threshold: 100 })).toMatch(/does not apply to posterize/);
  });

  it('layer_color tints and changes the expression colour', async () => {
    const e = editor([layer('ink')]);
    await e.call('layer_color', { layerId: 'ink', color: '#abcdef' });
    expect(e.effects.patchLayer).toHaveBeenLastCalledWith(
      'doc-1', 'ink', { layerColorEnabled: true, layerColor: '#ABCDEF', layerSubColor: '#FFFFFF' }, 'Color'
    );
    await e.call('layer_color', { layerId: 'ink', expression: 'monochrome', threshold: 90 });
    expect(e.effects.patchLayer.mock.lastCall?.[2]).toEqual({ expressionColor: 'monochrome', monoThreshold: 90 });
    expect(await e.error('layer_color', { layerId: 'ink' })).toMatch(/Give tint/);
    expect(await e.error('layer_color', { layerId: 'ink', threshold: 9 })).toMatch(/monochrome/);
    expect(await e.error('layer_color', { layerId: 'ink', tint: false, color: '#000000' })).toMatch(/tint is false/);
  });

  it('counts colour settings in the revision, so an artist change is noticed', async () => {
    const e = editor([layer('ink')]);
    const before = await e.revision();
    e.snapshot.layers = [layer('ink', { layerColorEnabled: true, layerColor: '#000000' })];
    expect(await e.revision()).not.toBe(before);
  });

  it('layer_rasterize turns text into paint', async () => {
    const e = editor(layers());
    await e.call('layer_rasterize', { layerId: 'words' });
    expect(e.effects.rasterizeLayer).toHaveBeenCalledWith('doc-1', 'words');
    expect((await e.call('layer_rasterize', { layerId: 'ink' })).content[0]).toMatchObject({ text: expect.stringMatching(/already paint/) });
    expect(await e.error('layer_rasterize', { layerId: 'folder' })).toMatch(/cannot be rasterized/);
    expect(e.effects.rasterizeLayer).toHaveBeenCalledTimes(1);
  });

  it('lets agents delete and move the adjustment layers they make', async () => {
    const e = editor([layer('adj', { type: 'adjustment' }), layer('ink')]);
    Object.assign(e.adapter, { deleteLayer: async () => {} });
    expect((await e.call('layer_delete', { layerId: 'adj' })).isError).toBeFalsy();
  });
});
