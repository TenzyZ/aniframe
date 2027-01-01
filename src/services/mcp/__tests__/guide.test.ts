import { describe, expect, it } from 'vitest';
import { expandPaintArgs } from '../compactGeometry';
import { guideText } from '../guide';
import { getToolSchema, MCP_WRITE_TOOLS, parseCanvasOptions, validateAgainstSchema } from '../mcpCatalog';

const EXPECTED_TOPICS = [
  'draw',
  'colour',
  'animate',
  'storyboard',
  'reference',
  'layers',
  'cursors',
  'check',
  '3d',
  'files',
  'fix',
] as const;

/** Tools being built by another worker; validated strictly as soon as they appear in the catalog. */
const PENDING_TOOLS = new Set(['regions_find', 'regions_fill', 'sketch_lock']);

interface ToolExample {
  topic: string;
  tool: string;
  args: Record<string, unknown>;
  raw: string;
}

/** Extracts every `{...}` JSON object preceded by a tool name, plus flags any stray JSON objects. */
function extractToolExamples(topic: string, text: string): { examples: ToolExample[]; strayJson: string[] } {
  const examples: ToolExample[] = [];
  const strayJson: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '{') {
      i++;
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) {
      strayJson.push(text.slice(i, i + 80));
      break;
    }
    const raw = text.slice(i, end + 1);
    const before = text.slice(Math.max(0, i - 48), i);
    const match = /([a-z][a-z0-9_]*)\s*(?:\(\s*)?$/.exec(before);
    let parsed: unknown;
    let isJson = true;
    try {
      parsed = JSON.parse(raw);
    } catch {
      isJson = false;
    }
    if (isJson && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      if (match) {
        examples.push({ topic, tool: match[1], args: parsed as Record<string, unknown>, raw });
      } else {
        strayJson.push(raw);
      }
    } else if (raw.startsWith('{"')) {
      strayJson.push(raw);
    }
    i = end + 1;
  }
  return { examples, strayJson };
}

function validatePendingContract(tool: string, args: Record<string, unknown>): string | null {
  if (tool === 'regions_find') {
    const allowed = new Set(['expectedRevision', 'layerId', 'closeGap', 'minArea']);
    for (const key of Object.keys(args)) if (!allowed.has(key)) return `unexpected key ${key}`;
    if (typeof args.expectedRevision !== 'string' || typeof args.layerId !== 'string') return 'missing required fields';
    return null;
  }
  if (tool === 'regions_fill') {
    const allowed = new Set(['expectedRevision', 'regionSet', 'layerId', 'fills', 'expand']);
    for (const key of Object.keys(args)) if (!allowed.has(key)) return `unexpected key ${key}`;
    if (typeof args.expectedRevision !== 'string' || typeof args.regionSet !== 'string' || typeof args.layerId !== 'string') {
      return 'missing required fields';
    }
    if (!Array.isArray(args.fills) || args.fills.length === 0) return 'fills must be a non-empty array';
    for (const fill of args.fills as Array<Record<string, unknown>>) {
      if (typeof fill.area !== 'number' || typeof fill.color !== 'string') return 'fill needs area and color';
    }
    return null;
  }
  if (tool === 'sketch_lock') {
    const allowed = new Set(['layerId', 'locked']);
    for (const key of Object.keys(args)) if (!allowed.has(key)) return `unexpected key ${key}`;
    if (typeof args.layerId !== 'string' || typeof args.locked !== 'boolean') return 'missing layerId or locked';
    return null;
  }
  return `unknown pending tool ${tool}`;
}

describe('aniframe_guide', () => {
  it('returns a short start page under 2500 characters with rules in the required order and all topics indexed', () => {
    const start = guideText();
    expect(start.length).toBeLessThanOrEqual(2500);

    // Required order on the start page:
    // 1. The loop  2. Draw it yourself  3. Sketch first  4. Big shapes first  5. Up to 4 cursors
    const loopPos = start.search(/canvas_state/i);
    const noCopyPos = start.search(/never copy a picture/i);
    const sketchPos = start.search(/sketch first/i);
    const bigShapesPos = start.search(/big shapes/i);
    const cursorsPos = start.search(/4 cursors/i);

    expect(loopPos).toBeGreaterThanOrEqual(0);
    expect(noCopyPos).toBeGreaterThan(loopPos);
    expect(sketchPos).toBeGreaterThan(noCopyPos);
    expect(bigShapesPos).toBeGreaterThan(sketchPos);
    expect(cursorsPos).toBeGreaterThan(bigShapesPos);

    expect(start).toContain('reference_view');
    expect(start).toContain('reference_place');
    // Limits moved out of short canvas_state live in the guide.
    expect(start).toMatch(/4096/);
    expect(start).toMatch(/480/);

    for (const topic of EXPECTED_TOPICS) {
      expect(start, `start page index should name topic ${topic}`).toContain(topic);
    }
  });

  it('serves each topic page under 3500 characters as a numbered recipe', () => {
    const start = guideText();
    for (const topic of EXPECTED_TOPICS) {
      const page = guideText(topic);
      expect(page.length, `topic ${topic} length`).toBeGreaterThan(200);
      expect(page.length, `topic ${topic} length`).toBeLessThanOrEqual(3500);
      expect(page).not.toBe(start);
      expect(page, `topic ${topic} should have numbered steps`).toMatch(/(?:^|\n)1\.\s/);
      if (topic !== 'fix') {
        expect(page, `topic ${topic} should say what to check`).toMatch(/Check:/);
        expect(page, `topic ${topic} should say what to do if wrong`).toMatch(/If /);
      }
    }
  });

  it('teaches the required workflow content in each key topic', () => {
    const draw = guideText('draw');
    expect(draw).toMatch(/pencil/i);
    expect(draw).toMatch(/4 to 8 points|4-8 points/i);
    expect(draw).toMatch(/head/i);
    expect(draw).toMatch(/eye/i);
    expect(draw).toMatch(/hand/i);

    const colour = guideText('colour');
    expect(colour).toContain('regions_find');
    expect(colour).toContain('regions_fill');
    expect(colour).toContain('sketch_lock');
    expect(colour).toMatch(/multiply/i);
    expect(colour).toMatch(/clipped/i);
    expect(colour).toContain('fill_polygon');

    const animate = guideText('animate');
    expect(animate).toContain('cel_create');
    expect(animate).toMatch(/onion/i);
    expect(animate).toContain('regions_find');
    expect(animate).toContain('regions_fill');

    const reference = guideText('reference');
    expect(reference).toContain('reference_view');
    expect(reference).toContain('crop');
    expect(reference).toContain('reference_color');
    expect(reference).toMatch(/fraction/i);

    const cursors = guideText('cursors');
    expect(cursors).toContain('batch_edit');
    for (const n of [1, 2, 3, 4]) {
      expect(cursors).toContain(`"cursor":${n}`);
    }

    const fix = guideText('fix');
    expect(fix).toMatch(/changed since your last read/i);
    expect(fix).toMatch(/locked/i);
    expect(fix).toMatch(/Background/i);
  });

  it('handles unknown or prototype topic names safely', () => {
    expect(guideText('does_not_exist')).toMatch(/Unknown topic/i);
    expect(guideText('toString')).toMatch(/Unknown topic/i);
  });

  it('validates every JSON tool example in every topic against the real tool schemas, batch steps included', () => {
    const pendingSeen: string[] = [];
    const strictChecked: string[] = [];

    for (const topic of EXPECTED_TOPICS) {
      const page = guideText(topic);
      const { examples, strayJson } = extractToolExamples(topic, page);
      expect(strayJson, `topic ${topic} has stray or malformed JSON objects`).toEqual([]);
      expect(examples.length, `topic ${topic} must include JSON tool examples`).toBeGreaterThan(0);

      for (const { tool, args } of examples) {
        if (tool === 'canvas_new') {
          const parsed = parseCanvasOptions(args);
          expect(typeof parsed, `${topic}: canvas_new ${JSON.stringify(args)}`).not.toBe('string');
          strictChecked.push(`${topic}:${tool}`);
          continue;
        }
        const schema = getToolSchema(tool);
        if (!schema) {
          if (PENDING_TOOLS.has(tool)) {
            expect(validatePendingContract(tool, args), `${topic}: pending ${tool}`).toBeNull();
            pendingSeen.push(`${topic}:${tool}`);
            continue;
          }
          throw new Error(`Topic "${topic}" references unknown tool "${tool}".`);
        }

        expect(validateAgainstSchema(args, schema), `${topic}: ${tool} ${JSON.stringify(args)}`).toBeNull();
        strictChecked.push(`${topic}:${tool}`);

        // Validate compact points and shared geometry references just like mcpDispatcher does.
        if (tool === 'draw_strokes' || tool === 'fill_polygon' || tool === 'retouch_stroke') {
          expect(() => expandPaintArgs(tool, args), `${topic}: expandPaintArgs ${tool}`).not.toThrow();
        }

        if (tool === 'batch_edit') {
          const steps = args.steps as Array<{ tool: string; arguments: Record<string, unknown>; as?: string; cursor?: number }>;
          const named = new Set<string>();
          for (const [idx, step] of steps.entries()) {
            const label = `${topic}: batch_edit step ${idx + 1} (${step.tool})`;
            expect(step.arguments.expectedRevision, `${label} must omit expectedRevision`).toBeUndefined();
            expect(step.arguments.look, `${label} must omit look`).toBeUndefined();

            const stepSchema = getToolSchema(step.tool);
            if (!stepSchema) {
              if (PENDING_TOOLS.has(step.tool)) {
                const withRev = { ...step.arguments, expectedRevision: args.expectedRevision };
                expect(validatePendingContract(step.tool, withRev), label).toBeNull();
                pendingSeen.push(`${topic}:batch:${step.tool}`);
              } else {
                throw new Error(`${label} references unknown tool "${step.tool}".`);
              }
            } else {
              const stepArgs = MCP_WRITE_TOOLS.has(step.tool)
                ? { ...step.arguments, expectedRevision: args.expectedRevision }
                : step.arguments;
              expect(validateAgainstSchema(stepArgs, stepSchema), label).toBeNull();
              strictChecked.push(`${topic}:batch:${step.tool}`);

              if (step.tool === 'draw_strokes' || step.tool === 'fill_polygon' || step.tool === 'retouch_stroke') {
                const withGeo =
                  step.tool === 'draw_strokes' && args.geometry
                    ? { ...stepArgs, geometry: args.geometry }
                    : stepArgs;
                expect(() => expandPaintArgs(step.tool, withGeo), `${label} expandPaintArgs`).not.toThrow();
              }
            }

            // Check $name layer references point to an earlier `as`.
            for (const value of Object.values(step.arguments)) {
              if (typeof value === 'string' && value.startsWith('$')) {
                expect(named.has(value.slice(1)), `${label} unknown layer ref ${value}`).toBe(true);
              }
            }
            if (step.as) named.add(step.as);
          }
        }
      }
    }

    expect(strictChecked.length).toBeGreaterThan(20);
    // Once regions_* and sketch_lock are added to the catalog, they leave pendingSeen automatically.
    const stillMissingFromCatalog = [...PENDING_TOOLS].filter((name) => getToolSchema(name) === null);
    if (stillMissingFromCatalog.length === 0) {
      expect(pendingSeen).toEqual([]);
    }
  });
});
