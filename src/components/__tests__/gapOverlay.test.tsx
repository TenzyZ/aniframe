import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { useGapStore } from '../../stores/useGapStore';
import type { LineGap } from '../../utils/lineGaps';
import { GapOverlay, cameraForGap } from '../canvasArea/GapOverlay';

const gap = (x: number): LineGap => ({
  middle: { x, y: 100 }, ends: [{ x: x - 2, y: 100 }, { x: x + 2, y: 100 }], width: 3, direction: 0,
  areas: [{ name: 'A', pixels: 100 }, { name: 'B', pixels: 100 }], kind: 'leak', reason: 'narrow',
});

const doc = { width: 2000, height: 1000, dpi: 72 };
const still = { pan: { x: 500, y: 400 }, zoom: 0.5, rotation: 0, flipX: false, flipY: false };

function markup() {
  const canvasProps = { dimensions: doc, layers: [{ id: 'lines', visible: true }] } as never;
  return renderToStaticMarkup(
    <GapOverlay canvasProps={canvasProps} livePan={still.pan} liveZoom={1} liveRotation={0} liveFlipX={false} liveFlipY={false} />
  );
}

describe('GapOverlay', () => {
  it('shows nothing without marks, then a ring for each opening and a bar that counts them', () => {
    useDocumentStore.setState({ activeDocumentId: 'doc-1' });
    expect(markup()).toBe('');
    useGapStore.getState().show('doc-1', { layerId: 'lines', gaps: [gap(50), gap(300)], historyKey: 'k' });
    const shown = markup();
    expect(shown).toContain('2 gaps');
    expect(shown.match(/width:26px/g)).toHaveLength(2);
    expect(shown).toContain('aria-label="Next gap"');
    useGapStore.getState().clear('doc-1');
  });

  it('moves the view to an opening close enough for hard pixels, keeping rotation and flip', () => {
    const camera = cameraForGap(gap(300), { width: 1000, height: 800 }, doc, { ...still, flipX: true, rotation: 90 });
    expect(camera.zoom).toBeGreaterThanOrEqual(4);
    expect(camera.zoom).toBeLessThanOrEqual(8);
    expect([camera.rotation, camera.flipX]).toEqual([90, true]);
  });
});
