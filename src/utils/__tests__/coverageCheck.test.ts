import { describe, expect, it } from 'vitest';
import { checkCoverage } from '../coverageCheck';

/** A picture from rows of alpha levels: '.' clear, '#' solid, '+' half. */
function picture(...rows: string[]) {
  const width = rows[0].length;
  const rgba = new Uint8ClampedArray(width * rows.length * 4);
  rows.forEach((row, y) =>
    [...row].forEach((mark, x) => {
      rgba[(y * width + x) * 4 + 3] = mark === '#' ? 255 : mark === '+' ? 128 : 0;
    })
  );
  return { width, height: rows.length, rgba };
}

describe('coverage of cel paint', () => {
  it('counts a 1 px hole and half paint inside the shape, not the ground around it', () => {
    const found = checkCoverage(picture(
      '.........',
      '.#######.',
      '.#.#####.',
      '.##+####.',
      '.#######.',
      '.#######.',
      '.........',
    ));
    expect(found).toMatchObject({ seeThrough: 1, halfThrough: 1 });
    // The two touch at a corner: one spot.
    expect(found.spots).toEqual([{ x: 2, y: 2, width: 2, height: 2, pixels: 2 }]);
  });

  it('takes the soft edge of the outline for the outline', () => {
    const found = checkCoverage(picture(
      '.......',
      '.+++++.',
      '.+###+.',
      '.+###+.',
      '.+++++.',
      '.......',
    ));
    expect(found).toEqual({ seeThrough: 0, halfThrough: 0, spots: [] });
  });

  it('finds a half-through seam that runs out to the edge of the shape', () => {
    const rows = Array.from({ length: 12 }, () => '.#####+#####.');
    const found = checkCoverage(picture('.............', ...rows, '.............'));
    // Two pixels at each end pass for the outline's own soft edge.
    expect(found.halfThrough).toBe(8);
    expect(found.spots[0]).toEqual({ x: 6, y: 3, width: 1, height: 8, pixels: 8 });
  });

  it('names the largest spots first, and no more than five', () => {
    const holes = '#.#.#.#.#.#.#..###';
    const found = checkCoverage(picture('#'.repeat(18), holes, '#'.repeat(18)));
    expect(found.spots).toHaveLength(5);
    expect(found.spots[0]).toMatchObject({ x: 13, pixels: 2 });
    expect(found.seeThrough).toBe(8);
  });

  it('counts clear ground at the picture edge as outside, and nothing in an empty picture', () => {
    expect(checkCoverage(picture('..##', '..##'))).toMatchObject({ seeThrough: 0, halfThrough: 0 });
    expect(checkCoverage(picture('...', '...'))).toMatchObject({ seeThrough: 0, spots: [] });
  });
});
