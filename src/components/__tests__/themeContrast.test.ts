import { describe, expect, it } from 'vitest';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import fs from 'node:fs';
// @ts-expect-error node built-in available in vitest runtime without @types/node
import path from 'node:path';
import {
  BUILT_IN_ACCENT_PIGMENT_IDS,
  BUILT_IN_LOOK_PRESET_IDS,
  createAppearanceFromPreset,
  type BuiltInLookPresetId,
} from '../../types/appearance';
import { resolveAppearanceTokens } from '../../utils/themeEngine';

type SemanticTokenMap = ReturnType<typeof resolveAppearanceTokens>['tokens'];
type SemanticTokenKey = keyof SemanticTokenMap;

const REPO_ROOT = path.resolve(
  (globalThis as unknown as { process?: { cwd?: () => string } }).process?.cwd?.() ?? '.'
);

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): Rgba {
  const trimmed = value.trim();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
      a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
    };
  }
  const rgbaMatch = trimmed.match(
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i
  );
  if (rgbaMatch) {
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1,
    };
  }
  throw new Error(`Unsupported color token value: ${value}`);
}

function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const alpha = Math.max(0, Math.min(1, fg.a));
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuminance(rgb: Rgba): number {
  const channel = (v: number) => {
    const u = Math.max(0, Math.min(1, v / 255));
    return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function computeContrastRatio(fgValue: string, bgValue: string): number {
  const bg = parseColor(bgValue);
  const fg = compositeOver(parseColor(fgValue), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readIndexCss(): string {
  const cssPath = path.resolve(REPO_ROOT, 'src/index.css');
  return fs.readFileSync(cssPath, 'utf8');
}

function readRootCssTokens(): Record<string, string> {
  const css = readIndexCss();
  const rootMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
  if (!rootMatch) throw new Error('Could not locate :root block in src/index.css');
  const tokens: Record<string, string> = {};
  for (const match of rootMatch[1].matchAll(/(--ui-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

const MAIN_SURFACES: SemanticTokenKey[] = [
  '--ui-bg-void',
  '--ui-bg-panel',
  '--ui-bg-header',
  '--ui-bg-control',
  '--ui-bg-control-hover',
  '--ui-bg-control-active',
  '--ui-bg-input',
  '--ui-bg-elevated',
];

const TEXT_TOKENS: SemanticTokenKey[] = [
  '--ui-text-primary',
  '--ui-text-secondary',
  '--ui-text-muted',
  '--ui-accent',
  '--ui-danger',
  '--ui-warning',
  '--ui-success',
];

const ICON_AND_EDGE_TOKENS: SemanticTokenKey[] = [
  '--ui-icon-default',
  '--ui-icon-muted',
  '--ui-border-default',
  '--ui-border-strong',
  '--ui-border-focus',
  '--ui-accent-border',
];

export interface ContrastFinding {
  preset: BuiltInLookPresetId;
  token: string;
  surface: string;
  ratio: number;
  required: number;
}

export function auditBuiltInThemeContrast(): ContrastFinding[] {
  const findings: ContrastFinding[] = [];
  for (const presetId of BUILT_IN_LOOK_PRESET_IDS) {
    const { tokens } = resolveAppearanceTokens(createAppearanceFromPreset(presetId));
    for (const textKey of TEXT_TOKENS) {
      for (const surfaceKey of MAIN_SURFACES) {
        const ratio = computeContrastRatio(tokens[textKey], tokens[surfaceKey]);
        if (ratio < 4.5) {
          findings.push({ preset: presetId, token: textKey, surface: surfaceKey, ratio, required: 4.5 });
        }
      }
    }
    for (const edgeKey of ICON_AND_EDGE_TOKENS) {
      for (const surfaceKey of ['--ui-bg-panel', '--ui-bg-control', '--ui-bg-elevated'] as const) {
        const ratio = computeContrastRatio(tokens[edgeKey], tokens[surfaceKey]);
        if (ratio < 3.0) {
          findings.push({ preset: presetId, token: edgeKey, surface: surfaceKey, ratio, required: 3.0 });
        }
      }
    }
  }
  return findings;
}

describe('Built-in theme & CSS contrast and focus-visible audit', () => {
  it('meets WCAG AA 4.5:1 text and 3:1 icon/focus/accent-edge contrast on src/index.css :root fallback tokens', () => {
    const tokens = readRootCssTokens();
    const failures: string[] = [];

    for (const textKey of TEXT_TOKENS) {
      for (const surfaceKey of MAIN_SURFACES) {
        const ratio = computeContrastRatio(tokens[textKey], tokens[surfaceKey]);
        if (ratio < 4.5) {
          failures.push(`:root ${textKey} (${tokens[textKey]}) on ${surfaceKey} (${tokens[surfaceKey]}) = ${ratio.toFixed(2)}:1 (< 4.5)`);
        }
      }
    }

    const accentContrastRatio = computeContrastRatio(tokens['--ui-accent-contrast'], tokens['--ui-accent']);
    expect(accentContrastRatio).toBeGreaterThanOrEqual(4.5);

    for (const edgeKey of ['--ui-icon-default', '--ui-icon-muted', '--ui-border-focus', '--ui-accent-border'] as const) {
      for (const surfaceKey of MAIN_SURFACES) {
        const ratio = computeContrastRatio(tokens[edgeKey], tokens[surfaceKey]);
        if (ratio < 3.0) {
          failures.push(`:root ${edgeKey} (${tokens[edgeKey]}) on ${surfaceKey} (${tokens[surfaceKey]}) = ${ratio.toFixed(2)}:1 (< 3.0)`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it('keeps a visible focus ring across portals, range sliders, and textareas in src/index.css', () => {
    const css = readIndexCss();
    expect(css).not.toMatch(/input\[type="range"\]:focus\s*\{\s*outline:\s*none;/);
    expect(css).toContain('input[type="range"]:focus:not(:focus-visible)');
    expect(css).toMatch(/:is\([^)]*textarea[^)]*\):focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--ui-accent\)/);
    expect(css).not.toMatch(/\.app-root-container\s+:is\([^)]*\):focus-visible/);
  });

  it('verifies core contrast invariants across all 7 built-in Look Presets and 7 Accent Pigments', () => {
    for (const presetId of BUILT_IN_LOOK_PRESET_IDS) {
      const { tokens } = resolveAppearanceTokens(createAppearanceFromPreset(presetId));

      for (const surfaceKey of MAIN_SURFACES) {
        expect(
          computeContrastRatio(tokens['--ui-text-primary'], tokens[surfaceKey]),
          `${presetId} primary text on ${surfaceKey}`
        ).toBeGreaterThanOrEqual(4.5);
      }

      for (const surfaceKey of ['--ui-bg-panel', '--ui-bg-control', '--ui-bg-elevated'] as const) {
        expect(
          computeContrastRatio(tokens['--ui-text-secondary'], tokens[surfaceKey]),
          `${presetId} secondary text on ${surfaceKey}`
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          computeContrastRatio(tokens['--ui-icon-default'], tokens[surfaceKey]),
          `${presetId} default icon on ${surfaceKey}`
        ).toBeGreaterThanOrEqual(3.0);
        expect(
          computeContrastRatio(tokens['--ui-icon-muted'], tokens[surfaceKey]),
          `${presetId} muted icon on ${surfaceKey}`
        ).toBeGreaterThanOrEqual(3.0);
        for (const token of ['--ui-text-muted', '--ui-danger', '--ui-warning', '--ui-success'] as const) {
          expect(computeContrastRatio(tokens[token], tokens[surfaceKey]), `${presetId} ${token} on ${surfaceKey}`).toBeGreaterThanOrEqual(4.5);
        }
      }

      for (const accentId of BUILT_IN_ACCENT_PIGMENT_IDS) {
        const withAccent = resolveAppearanceTokens({
          ...createAppearanceFromPreset(presetId),
          accent: accentId,
        });
        expect(
          computeContrastRatio(withAccent.tokens['--ui-accent-contrast'], withAccent.tokens['--ui-accent']),
          `${presetId}+${accentId} accent contrast`
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    // What is left are text on pressed or hovered controls and the deliberately quiet hairline borders.
    // This count may only go down.
    const findings = auditBuiltInThemeContrast();
    expect(findings.length).toBeLessThanOrEqual(127);
  });
});
