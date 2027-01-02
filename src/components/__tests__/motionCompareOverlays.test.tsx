import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { setCompareGuide, useCompareGuideStore } from '../../stores/useCompareGuideStore';
import { useDocumentStore } from '../../stores/useDocumentStore';
import { startMotionMarks, updatePlan, useMotionPlanStore } from '../../stores/useMotionPlanStore';
import { CompareOverlay } from '../canvasArea/CompareOverlay';
import { MotionPlanOverlay } from '../canvasArea/MotionPlanOverlay';

const props = (flipX = false) => ({
  canvasProps: { dimensions: { width: 200, height: 200 } },
  livePan: { x: 100, y: 100 }, liveZoom: 4, liveRotation: 0, liveFlipX: flipX, liveFlipY: false,
}) as unknown as React.ComponentProps<typeof MotionPlanOverlay>;

const motion = (flipX = false) => renderToStaticMarkup(<MotionPlanOverlay {...props(flipX)} />);

beforeEach(() => {
  useDocumentStore.setState({ activeDocumentId: 'doc-1', documents: [{ id: 'doc-1' } as never], animationTimeline: null });
  useMotionPlanStore.reset();
  useCompareGuideStore.reset();
});

describe('the motion plan overlay', () => {
  it('shows nothing without marks', () => {
    expect(motion()).toBe('');
  });

  it('takes no pointer input over the drawing until the artist adds marks', () => {
    updatePlan('doc-1', (plan) => ({ ...plan, spacing: [{ points: [[10, 10], [30, 10]] }] }));
    const still = motion();
    expect(still).toContain('pointer-events-none');
    expect(still).not.toContain('motion-plan-capture');
    startMotionMarks('arcs');
    expect(motion()).toContain('motion-plan-capture');
  });

  it('writes distances upright on a mirrored view', () => {
    updatePlan('doc-1', (plan) => ({ ...plan, spacing: [{ points: [[10, 10], [30, 10]] }] }));
    for (const markup of [motion(), motion(true)]) {
      expect(markup).toContain('>20</text>');
      expect(markup).not.toContain('transform');
      expect(markup).toContain('font-size="11"');
    }
    expect(motion(true)).not.toBe(motion());
  });
});

describe('the comparison overlay', () => {
  const marks = { top: [100, 40] as [number, number], chin: [100, 120] as [number, number] };
  const guide = {
    image: { width: 2, height: 2, rgba: new Uint8ClampedArray(16) }, pixelsPerUnit: 1, source: marks, target: marks,
    offset: { x: 0, y: 0 }, opacity: 0.35, lines: true, visible: true,
  };
  const markup = () => renderToStaticMarkup(<CompareOverlay {...props()} />);

  it('shows the faded picture and its lines without taking pointer input, and can be hidden', () => {
    setCompareGuide('doc-1', guide);
    expect(markup()).toContain('pointer-events-none');
    expect(markup()).toContain('opacity:0.35');
    expect(markup()).toContain('compare-lines');
    setCompareGuide('doc-1', { ...guide, visible: false });
    expect(markup()).not.toContain('compare-picture');
    expect(markup()).toContain('compare-visible');
  });
});
