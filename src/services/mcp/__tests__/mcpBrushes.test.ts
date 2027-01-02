import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAgentBrushSimplifiedFeatures, listAgentBrushes } from '../mcpBrushes';
import * as brushStorage from '../../../utils/brushStorage';
import type { BrushSettings, CspBrush } from '../../../types/editor';

describe('mcpBrushes simplified feature reporting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('omits simplified for plain stamp, color_mixing, and wet_edge brushes now supported on CPU', () => {
    const plain: Partial<BrushSettings> = {
      size: 16,
      colorMixing: true,
      amountOfPaint: 0.6,
      densityOfPaint: 0.85,
      colorStretch: 0.5,
      wetEdge: 0.4,
      grain: 0.5,
      surfaceTextureId: 'sketch-tooth',
    };
    expect(getAgentBrushSimplifiedFeatures(plain)).toEqual([]);

    const gPen = listAgentBrushes().find((b) => b.id === 'g-pen');
    expect(gPen).toBeDefined();
    expect(gPen?.simplified).toBeUndefined();
  });

  it('flags natural_paint, dual_brush, paper_texture (custom/unsupported), and ribbon', () => {
    expect(
      getAgentBrushSimplifiedFeatures({
        renderMode: 'bristle-ribbon',
        naturalPaint: { enabled: true } as BrushSettings['naturalPaint'],
      })
    ).toContain('natural_paint');

    expect(
      getAgentBrushSimplifiedFeatures({
        dualBrush: true,
        dualBrushConfig: { enabled: true } as BrushSettings['dualBrushConfig'],
      })
    ).toContain('dual_brush');

    expect(
      getAgentBrushSimplifiedFeatures({
        paperTexture: 'data:image/png;base64,CUSTOM_IMPORTED_PAPER',
        textureDensity: 0.6,
      })
    ).toContain('paper_texture');

    expect(
      getAgentBrushSimplifiedFeatures({
        dualSurfaceTextureId: 'fine-cotton',
        dualGrainDepth: 0.4,
      })
    ).toContain('paper_texture');

    expect(
      getAgentBrushSimplifiedFeatures({
        isRibbon: true,
      })
    ).toContain('ribbon');
  });

  it('attaches simplified array to built-in and custom brushes in listAgentBrushes', () => {
    const allBuiltins = listAgentBrushes();
    // Natural-paint bristle-ribbon + impasto preset must report natural_paint
    const impastoBrush = allBuiltins.find((b) => b.id === 'impasto-bristle-oil');
    expect(impastoBrush?.simplified).toContain('natural_paint');
    // Continuous ribbon pen must report ribbon
    const roughPen = allBuiltins.find((b) => b.id === 'rough-pen');
    expect(roughPen?.simplified).toContain('ribbon');
    // Stamp color-mixing oil brush with built-in surface texture is fully supported on CPU
    const oilFilbert = allBuiltins.find((b) => b.id === 'classical-impasto-filbert');
    expect(oilFilbert).toBeDefined();
    expect(oilFilbert?.simplified).toBeUndefined();

    const customWithGaps: CspBrush = {
      id: 'custom-dual-paper',
      name: 'Custom Dual Paper',
      size: 24,
      minSizeFactor: 0.1,
      opacity: 1,
      flow: 1,
      spacing: 0.1,
      hardness: 1,
      thickness: 1,
      angle: 0,
      usePressure: true,
      smoothing: true,
      stabilization: 0,
      paperTexture: 'data:image/png;base64,CUSTOM_PAPER',
      textureDensity: 0.5,
      dualBrush: true,
      dualBrushConfig: {
        enabled: true,
        compositeMode: 'multiply',
        size: 16,
        spacing: 0.15,
        thickness: 1,
        angle: 0,
        angleDynamics: 'none',
        flipH: 'none',
        flipV: 'none',
        hardness: 1,
        density: 1,
      },
      importedAt: Date.now(),
    };
    vi.spyOn(brushStorage, 'getCachedCustomBrushes').mockReturnValue([customWithGaps]);
    const customList = listAgentBrushes('custom');
    const found = customList.find((b) => b.id === 'custom-dual-paper');
    expect(found?.simplified).toEqual(['paper_texture', 'dual_brush']);
  });
});
