/**
 * The artist's brush library for agents: a short list to choose from, and one brush in the
 * native format with its tip images. The artist's own tuned settings apply; the brush selected
 * in the editor does not change.
 */
import { getEffectiveBrushSettings } from '../../utils/brushPresetManager';
import { getCachedCustomBrushes, hydrateCustomBrush, isBuiltinBrushDeleted } from '../../utils/brushStorage';
import { buildNativeBrushConfigPayload, fnv1aHashHex } from '../../utils/nativeEngineBridge';
import { BUILTIN_BRUSHES } from '../../utils/presetBrushes';
import { isBuiltinSurfaceTextureUrl } from '../../utils/proceduralBrushTips';
import type { BrushSettings, CspBrush } from '../../types/editor';
import { MCP_BRUSH_CATEGORIES, type McpBrushCategory } from './mcpCatalog';
import type { McpBrushTip } from './mcpIpc';
import { TRACE_LINES, TRACE_LINE_SIZE } from './traceLines';

export type McpBrushSimplifiedFeature =
  | 'paper_texture'
  | 'dual_brush'
  | 'natural_paint'
  | 'ribbon';

/** Built-in surface IDs supported by `CpuGrain::for_brush` (`canonical_paper_id`). */
const CPU_SUPPORTED_SURFACE_IDS = new Set([
  'default',
  'cold-press-default',
  'linen-canvas',
  'canvas-weave',
  'coarse-burlap',
  'fine-cotton',
  'fine-paper',
  'cold-press-watercolor',
  'rough-cold-press',
  'rough-pastel',
  'charcoal-paper',
  'painterly-chalk-grain',
  'gesso-board',
  'sketch-paper',
  'stipple-grain',
  'noise-grain',
  'sketch-tooth',
  'sanded-pastel',
  'portrait-linen',
  'primed-panel',
]);

export interface McpBrushInfo {
  id: string;
  name: string;
  category: McpBrushCategory;
  description: string;
  /** Diameter the artist uses it at, in document pixels. */
  defaultSize: number;
  /** The colour a trace line paints in unless one is given. */
  color?: string;
  /** GPU-only brush features omitted or simplified when painted via agent CPU strokes. */
  simplified?: McpBrushSimplifiedFeature[];
}

export function getAgentBrushSimplifiedFeatures(
  settings: Partial<BrushSettings> | Partial<CspBrush> | null | undefined
): McpBrushSimplifiedFeature[] {
  if (!settings) return [];
  const simplified: McpBrushSimplifiedFeature[] = [];

  const grainVal = 'grain' in settings && typeof settings.grain === 'number' ? settings.grain : 0;
  const grainStrength = Math.max(settings.textureDensity ?? 0, grainVal);
  const hasPrimaryPaper = grainStrength > 0.001;
  const surfaceId = settings.surfaceTextureId ?? undefined;
  const paperTex = settings.paperTexture;
  const isBuiltinPaperUrl = Boolean(paperTex && isBuiltinSurfaceTextureUrl(paperTex));
  const hasCustomPaper = Boolean(paperTex && !isBuiltinPaperUrl);
  const hasUnsupportedSurface =
    hasPrimaryPaper && (!surfaceId || !CPU_SUPPORTED_SURFACE_IDS.has(surfaceId));
  const hasNonCanvasGrainMode =
    hasPrimaryPaper &&
    Boolean(settings.grainMappingMode) &&
    settings.grainMappingMode !== 'canvas-locked';
  const hasDualPaper =
    Boolean(settings.dualSurfaceTextureId) && (settings.dualGrainDepth ?? 0) > 0.001;
  if (
    (hasPrimaryPaper && hasCustomPaper) ||
    hasUnsupportedSurface ||
    hasNonCanvasGrainMode ||
    hasDualPaper
  ) {
    simplified.push('paper_texture');
  }

  if (Boolean(settings.dualBrush && settings.dualBrushConfig?.enabled)) {
    simplified.push('dual_brush');
  }

  const isNaturalPaint =
    settings.renderMode === 'bristle-ribbon' ||
    settings.renderMode === 'bristle-hybrid' ||
    Boolean(settings.naturalPaint?.enabled) ||
    Boolean(settings.impasto?.enabled);
  if (isNaturalPaint) {
    simplified.push('natural_paint');
  }

  if (Boolean(settings.isRibbon) && !isNaturalPaint && !settings.spray?.enabled) {
    simplified.push('ribbon');
  }

  return simplified;
}

export interface McpResolvedBrush {
  name: string;
  config: Record<string, unknown>;
  tips: McpBrushTip[];
}

const PNG_DATA_URL = 'data:image/png;base64,';

function isAgentCategory(category: string): category is McpBrushCategory {
  return (MCP_BRUSH_CATEGORIES as readonly string[]).includes(category);
}

export function listAgentBrushes(category?: McpBrushCategory): McpBrushInfo[] {
  const builtin = BUILTIN_BRUSHES.flatMap((b): McpBrushInfo[] => {
    if (!isAgentCategory(b.category) || isBuiltinBrushDeleted(b.id)) return [];
    const effective = getEffectiveBrushSettings(b.id);
    const simplified = getAgentBrushSimplifiedFeatures(effective);
    return [{
      id: b.id,
      name: b.name,
      category: b.category,
      description: b.desc,
      defaultSize: Math.round(effective.size ?? b.settings.size ?? 12),
      ...(simplified.length > 0 ? { simplified } : {}),
    }];
  });
  const custom = getCachedCustomBrushes().map((b): McpBrushInfo => {
    const simplified = getAgentBrushSimplifiedFeatures(b);
    return {
      id: b.id,
      name: b.name,
      category: 'custom',
      description: b.desc ?? '',
      defaultSize: Math.round(b.size),
      ...(simplified.length > 0 ? { simplified } : {}),
    };
  });
  const trace = TRACE_LINES.map(({ id, name, color, description }): McpBrushInfo => (
    { id, name, category: 'pen', description, defaultSize: TRACE_LINE_SIZE, color }
  ));
  return [...builtin, ...trace, ...custom].filter((b) => !category || b.category === category);
}

/** The PNG behind a tip URL as base64. Imported tips can be WebP or JPEG, so those are redrawn. */
async function tipPng(url: string): Promise<string> {
  if (url.startsWith(PNG_DATA_URL)) return url.slice(PNG_DATA_URL.length);
  const img = new Image();
  img.src = url;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.min(1024, img.naturalWidth));
  canvas.height = Math.max(1, Math.min(1024, img.naturalHeight));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The brush tip could not be read.');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png').slice(PNG_DATA_URL.length);
}

export async function resolveAgentBrush(id: string): Promise<McpResolvedBrush | null> {
  const info = listAgentBrushes().find((b) => b.id === id);
  // A trace line is the ink pen, not a brush preset.
  if (!info || info.color) return null;
  // Imported brushes keep their images on disk until they are used.
  if (info.category === 'custom') await hydrateCustomBrush(id);
  const settings = getEffectiveBrushSettings(id);
  const config = await buildNativeBrushConfigPayload('brush', settings, '#000000', '#ffffff');
  // Tip images go along with the strokes, because agent strokes are painted apart from the GPU
  // that holds the artist's uploaded tips. Keys match those in the config.
  const urls = settings.subTips?.length
    ? settings.subTips.map((tip) => tip.dataUrl)
    : settings.customTipDataUrl
      ? [settings.customTipDataUrl]
      : [];
  const keys = urls.map((url) => `tip:${fnv1aHashHex(url)}`);
  const tips = await Promise.all(urls.map(async (url, i) => ({ key: keys[i], png: await tipPng(url) })));
  return {
    name: info.name,
    config: settings.subTips?.length ? { ...config, subTipKeys: keys } : { ...config, tipKey: keys[0] ?? null },
    tips: [...new Map(tips.map((tip) => [tip.key, tip])).values()],
  };
}
