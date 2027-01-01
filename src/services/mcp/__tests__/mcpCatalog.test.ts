import { describe, expect, it } from 'vitest';
import { buildMcpToolDefinitions, getToolSchema, validateAgainstSchema } from '../mcpCatalog';

const TOPICS = ['draw', 'colour', 'animate', 'storyboard', 'reference', 'layers', 'cursors', 'check', '3d', 'files', 'fix'] as const;

describe('mcpCatalog descriptions and schemas', () => {
  const defs = buildMcpToolDefinitions('link');
  const byName = new Map(defs.map((d) => [d.name, d]));

  it('aniframe_guide description tells agents to read once before the first edit and names all topics', () => {
    const guide = byName.get('aniframe_guide')!;
    expect(guide.description).toMatch(/once/i);
    expect(guide.description).toMatch(/first edit/i);
    for (const topic of TOPICS) {
      expect(guide.description).toContain(topic);
    }

    const schema = getToolSchema('aniframe_guide')!;
    expect(validateAgainstSchema({}, schema)).toBeNull();
    for (const topic of TOPICS) {
      expect(validateAgainstSchema({ topic }, schema), topic).toBeNull();
    }
    expect(validateAgainstSchema({ topic: 'unknown' }, schema)).not.toBeNull();
  });

  it('canvas_state description says once at the start, replies carry the revision, and accepts detail short or full', () => {
    const state = byName.get('canvas_state')!;
    expect(state.description).toMatch(/once at the start/i);
    expect(state.description).toMatch(/repl(?:y|ies).*revision/i);

    const schema = getToolSchema('canvas_state')!;
    expect(validateAgainstSchema({}, schema)).toBeNull();
    expect(validateAgainstSchema({ detail: 'short' }, schema)).toBeNull();
    expect(validateAgainstSchema({ detail: 'full' }, schema)).toBeNull();
    expect(validateAgainstSchema({ detail: 'verbose' }, schema)).not.toBeNull();
  });

  it('fill_polygon and fill_area steer agents to regions_fill for line art', () => {
    for (const name of ['fill_polygon', 'fill_area'] as const) {
      const desc = byName.get(name)!.description;
      expect(desc, name).toMatch(/without line art/i);
      expect(desc, name).toContain('regions_fill');
    }
  });

  it('keeps the cursor 1..4 field on batch_edit steps', () => {
    const schema = getToolSchema('batch_edit')!;
    const stepProps = schema.properties?.steps?.items?.properties;
    expect(stepProps?.cursor).toMatchObject({ type: 'integer', minimum: 1, maximum: 4 });
  });

  it('does not grow the edited tool definitions or the link tool list', () => {
    // Baseline before N2 edits: 103,308 bytes total across buildMcpToolDefinitions('link'),
    // of which these 4 tools were 3,161 bytes (measured before edits).
    // The total limit was raised from 105,000 for view_set, ink_over, enlarge and look both.
    const edited = ['aniframe_guide', 'canvas_state', 'fill_area', 'fill_polygon'].map((n) => byName.get(n)!);
    const editedBytes = new TextEncoder().encode(JSON.stringify(edited)).byteLength;
    const totalBytes = new TextEncoder().encode(JSON.stringify(defs)).byteLength;
    expect(editedBytes).toBeLessThanOrEqual(3161);
    expect(totalBytes).toBeLessThan(122_000);
  });
});
