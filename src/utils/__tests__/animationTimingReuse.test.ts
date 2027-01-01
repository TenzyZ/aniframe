import { describe, expect, it } from 'vitest';
import type { AnimationTimeline, LayerItem } from '../../types/editor';
import {
  applyCelInsertAction,
  assignExistingCelAtFrame,
  assignLayersToFrames,
  buildCelVisibilityOverrides,
  createDefaultAnimationTimeline,
  deleteAnimationTrack,
  findExposedTrackOfLayer,
  findTrackOfLayer,
  getAssignableAnimationLayers,
  getCelInsertAvailability,
  getCelSpans,
  getOnionSkinFrames,
  getShownCelIds,
  getTimelineCelIds,
  getTrackDrawingIds,
  getTrackLayerChange,
  getUnassignedCelIds,
  isUnassignedCel,
  MAIN_TRACK_ID,
  moveCelSpan,
  persistedAnimationTimeline,
  removeDrawingFromTimeline,
  sanitizeLoadedAnimationTimeline,
  shouldOfferAssignLayersToFrames,
  unassignCelSpan,
} from '../animationEngine';
import { videoRequest } from '../animationExport';
import { sanitizeAnimationTimeline } from '../collabSyncUtils';

const makeLayer = (id: string, name = id, type: LayerItem['type'] = 'raster', parentId: string | null = null): LayerItem =>
  ({ id, name, type, visible: true, opacity: 1, blendMode: 'normal', locked: false, collapsed: false, parentId }) as LayerItem;

const twoTrack = (): AnimationTimeline => ({
  ...createDefaultAnimationTimeline(),
  totalFrames: 12,
  currentFrame: 0,
  cels: { 0: 'face-1', 1: 'face-1', 2: 'face-2', 3: 'face-2' },
  tracks: [{ id: 'mouth', name: 'Mouth', cels: { 0: 'm-a', 1: 'm-a', 2: 'm-o', 3: 'm-o' } }],
});

describe('M4 item 1: unassigning a cel keeps the drawing hidden until reassigned or deleted', () => {
  it('unassigns the last exposure without deleting the drawing and hides it on every frame', () => {
    const start: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 8,
      currentFrame: 0,
      cels: { 0: 'pose-1', 1: 'pose-1', 4: 'pose-2', 5: 'pose-2' },
    };
    const res = unassignCelSpan(start, MAIN_TRACK_ID, 4);
    expect(res).not.toBeNull();
    expect(res!.wasLastExposure).toBe(true);
    expect(res!.layerId).toBe('pose-2');
    expect(res!.timeline.cels).toEqual({ 0: 'pose-1', 1: 'pose-1' });
    expect(getUnassignedCelIds(res!.timeline)).toEqual(['pose-2']);
    expect(isUnassignedCel(res!.timeline, 'pose-2')).toBe(true);

    // Hidden on every frame (never leaks onto the picture!), excluded from onion skin, included in export hidden set.
    for (let f = 0; f < res!.timeline.totalFrames; f++) {
      expect(getShownCelIds(res!.timeline, f)).not.toContain('pose-2');
      expect(buildCelVisibilityOverrides(res!.timeline, f)['pose-2']).toBe(false);
    }
    expect(getTimelineCelIds(res!.timeline)).toContain('pose-2');
    expect(getOnionSkinFrames({ ...res!.timeline, currentFrame: 0 })).toEqual([]);
    expect(videoRequest(res!.timeline, 'mp4', { width: 320, height: 180 }, 12).drawings).toContain('pose-2');
    expect(videoRequest(res!.timeline, 'mp4', { width: 320, height: 180 }, 12).cels[4]).toEqual([]);
  });

  it('unassigning one exposure of a reused drawing does not mark it unassigned', () => {
    const reused: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { 0: 'pose-1', 1: 'pose-1', 6: 'pose-1', 7: 'pose-1' },
    };
    const res = unassignCelSpan(reused, MAIN_TRACK_ID, 6)!;
    expect(res.wasLastExposure).toBe(false);
    expect(res.timeline.cels).toEqual({ 0: 'pose-1', 1: 'pose-1' });
    expect(getUnassignedCelIds(res.timeline)).toEqual([]);
    expect(res.timeline).not.toHaveProperty('unassignedCels');
  });

  it('survives save, reopen, collaboration sanitization, and extra tracks while keeping older format clean', () => {
    const after = unassignCelSpan(twoTrack(), 'mouth', 2)!.timeline;
    expect(getUnassignedCelIds(after)).toEqual(['m-o']);
    expect(findTrackOfLayer(after, 'm-o')).toBe('mouth');
    expect(findExposedTrackOfLayer(after, 'm-o')).toBeNull();

    // Save + reopen
    const roundTripped = sanitizeLoadedAnimationTimeline(JSON.parse(JSON.stringify(persistedAnimationTimeline(after))))!;
    expect(getUnassignedCelIds(roundTripped)).toEqual(['m-o']);
    expect(buildCelVisibilityOverrides(roundTripped, 0)['m-o']).toBe(false);

    // Collab sync
    const synced = sanitizeAnimationTimeline(JSON.parse(JSON.stringify(after)))!;
    expect(getUnassignedCelIds(synced)).toEqual(['m-o']);

    // Deleting a track also returns its unassigned drawings so their layers are cleaned up
    const deleted = deleteAnimationTrack(roundTripped, 'mouth')!;
    expect(deleted.layerIds.sort()).toEqual(['m-a', 'm-o']);
  });

  it('deletes an unassigned drawing and its layer in one timeline change', () => {
    const layers = [makeLayer('pose-2'), makeLayer('pose-1'), makeLayer('layer-bg', 'Background')];
    const unassigned = unassignCelSpan(
      { ...createDefaultAnimationTimeline(), totalFrames: 8, cels: { 0: 'pose-1', 4: 'pose-2' } },
      MAIN_TRACK_ID,
      4
    )!.timeline;
    expect(getTrackLayerChange(
      { ...createDefaultAnimationTimeline(), totalFrames: 8, cels: { 0: 'pose-1', 4: 'pose-2' } },
      unassigned,
      layers
    )).toBeNull();

    const deleted = removeDrawingFromTimeline(unassigned, 'pose-2');
    expect(getUnassignedCelIds(deleted)).toEqual([]);
    const nextLayers = getTrackLayerChange(unassigned, deleted, layers);
    expect(nextLayers?.map((l) => l.id)).toEqual(['pose-1', 'layer-bg']);
  });
});

describe('M4 item 2: reuse existing drawings, make independent, and multi-exposure safety', () => {
  it('assigns an existing drawing at another frame and removes unassigned drawings from unassignedCels', () => {
    const start: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 0,
      cels: { 0: 'pose-1', 1: 'pose-1', 2: 'pose-2', 3: 'pose-2' },
    };
    const reused = assignExistingCelAtFrame(start, MAIN_TRACK_ID, 6, 'pose-1', 2)!;
    expect(reused.reused).toBe(true);
    expect(reused.wasUnassigned).toBe(false);
    expect(getCelSpans(reused.timeline).map((s) => [s.startFrame, s.duration, s.layerId])).toEqual([
      [0, 2, 'pose-1'],
      [2, 2, 'pose-2'],
      [6, 2, 'pose-1'],
    ]);

    // Unassign pose-2, then reassign it at frame 8
    const afterUnassign = unassignCelSpan(reused.timeline, MAIN_TRACK_ID, 2)!.timeline;
    expect(getUnassignedCelIds(afterUnassign)).toEqual(['pose-2']);
    const restored = assignExistingCelAtFrame(afterUnassign, MAIN_TRACK_ID, 8, 'pose-2', 2)!;
    expect(restored.wasUnassigned).toBe(true);
    expect(restored.reused).toBe(false);
    expect(getUnassignedCelIds(restored.timeline)).toEqual([]);
    expect(getTrackDrawingIds(restored.timeline, MAIN_TRACK_ID)).toEqual(['pose-1', 'pose-2']);
  });

  it('refuses assigning a layer exposed on another track, but allows reassigning an unassigned drawing across tracks', () => {
    const start = twoTrack();
    expect(assignExistingCelAtFrame(start, MAIN_TRACK_ID, 6, 'm-a', 1)).toBeNull();

    const unassignedMouth = unassignCelSpan(start, 'mouth', 2)!.timeline;
    const movedAcross = assignExistingCelAtFrame(unassignedMouth, MAIN_TRACK_ID, 6, 'm-o', 2)!;
    expect(movedAcross).not.toBeNull();
    expect(movedAcross.wasUnassigned).toBe(true);
    expect(getUnassignedCelIds(movedAcross.timeline)).toEqual([]);
    expect(movedAcross.timeline.cels[6]).toBe('m-o');
    expect(movedAcross.timeline.cels[7]).toBe('m-o');
  });

  it('turns one exposure of a reused drawing into an independent copy without touching other exposures', () => {
    const reused: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      currentFrame: 6,
      cels: { 0: 'pose-1', 1: 'pose-1', 6: 'pose-1', 7: 'pose-1' },
    };
    expect(getCelInsertAvailability(reused, 6).canMakeIndependent).toBe(true);
    const single: AnimationTimeline = { ...reused, cels: { 0: 'pose-1', 1: 'pose-1' } };
    expect(getCelInsertAvailability(single, 0).canMakeIndependent).toBe(false);

    const independent = applyCelInsertAction(reused, 6, 'make-independent', 'pose-1-copy')!;
    expect(independent.insertedStartFrame).toBe(6);
    expect(independent.insertedDuration).toBe(2);
    expect(getCelSpans(independent.timeline).map((s) => [s.startFrame, s.duration, s.layerId])).toEqual([
      [0, 2, 'pose-1'],
      [6, 2, 'pose-1-copy'],
    ]);
  });

  it('deduplicates a reused drawing in onion skin and still shows distinct neighbours cleanly', () => {
    const cycle: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 10,
      currentFrame: 2,
      cels: { 0: 'a', 1: 'a', 2: 'b', 3: 'b', 4: 'c', 5: 'c', 6: 'a', 7: 'a' },
      onionSkin: { ...createDefaultAnimationTimeline().onionSkin, enabled: true, prevFrames: 1, nextFrames: 2 },
    };
    const ghosts = getOnionSkinFrames(cycle);
    expect(ghosts.map((g) => [g.direction, g.layerId, g.frame])).toEqual([
      ['prev', 'a', 1],
      ['next', 'c', 4],
    ]);
  });
});

describe('M4 item 3: moving a cel with hold-before vs leave-a-gap', () => {
  it('matches the audit example: cels 1-6 on 24 frames, moving cel 6 to frame 10 gives 5-9 and 10-24, length 24', () => {
    const cels: Record<number, string> = { 0: 'c1', 1: 'c2', 2: 'c3', 3: 'c4', 4: 'c5' };
    for (let f = 5; f < 24; f++) cels[f] = 'c6';
    const start: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 24,
      currentFrame: 5,
      cels,
    };

    const held = moveCelSpan(start, 5, 9, undefined, 'hold');
    expect(held.totalFrames).toBe(24);
    expect(held.currentFrame).toBe(9);
    expect(getCelSpans(held).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c1', 0, 1],
      ['c2', 1, 1],
      ['c3', 2, 1],
      ['c4', 3, 1],
      ['c5', 4, 5],  // 1-based frames 5-9
      ['c6', 9, 15], // 1-based frames 10-24
    ]);

    // Dragging to the last frame shortens cel 6 down to 1 frame, never below 1.
    const atEnd = moveCelSpan(start, 5, 23, undefined, 'hold');
    expect(atEnd.totalFrames).toBe(24);
    expect(getCelSpans(atEnd).slice(-2).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c5', 4, 19],
      ['c6', 23, 1],
    ]);

    // Moving cel 6 back left shrinks cel 5's hold and keeps cel 6 flush to frame 24.
    const back = moveCelSpan(held, 9, 5, undefined, 'hold');
    expect(back.totalFrames).toBe(24);
    expect(getCelSpans(back).slice(-2).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c5', 4, 1],
      ['c6', 5, 19],
    ]);

    // Leave-a-gap mode keeps today's exact behaviour.
    const gapped = moveCelSpan(start, 5, 9, undefined, 'leave');
    expect(gapped.cels[5]).toBeUndefined();
    expect(gapped.cels[8]).toBeUndefined();
    expect(gapped.totalFrames).toBe(28);
  });

  it('never fills an intentional gap the artist made earlier', () => {
    const withIntentionalGap: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 16,
      currentFrame: 4,
      // Intentional empty frames 2-3 between c1 and c2
      cels: { 0: 'c1', 1: 'c1', 4: 'c2', 5: 'c2' },
    };
    const moved = moveCelSpan(withIntentionalGap, 4, 8, undefined, 'hold');
    expect(moved.cels[2]).toBeUndefined();
    expect(moved.cels[3]).toBeUndefined();
    expect(getCelSpans(moved).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c1', 0, 2],
      ['c2', 8, 2],
    ]);
  });

  it('holds the previous drawing when moving right inside a middle span without pushing the next cel', () => {
    const packed: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 14,
      currentFrame: 4,
      cels: {
        0: 'c1', 1: 'c1', 2: 'c1', 3: 'c1',
        4: 'c2', 5: 'c2', 6: 'c2', 7: 'c2', 8: 'c2', 9: 'c2',
        10: 'c3', 11: 'c3', 12: 'c3', 13: 'c3',
      },
    };
    const moved = moveCelSpan(packed, 4, 7, undefined, 'hold');
    expect(moved.totalFrames).toBe(14);
    expect(getCelSpans(moved).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['c1', 0, 7],
      ['c2', 7, 3],
      ['c3', 10, 4],
    ]);
  });
});

describe('M4 item 5: Assign Layers to Frames', () => {
  it('lists raster layers and folders in stacking order (excluding Background) and offers dialog on multi-layer docs', () => {
    const layers = [
      makeLayer('f-top', 'Pose 3', 'folder'),
      makeLayer('l-child', 'Line 3', 'raster', 'f-top'),
      makeLayer('l-mid', 'Pose 2', 'raster'),
      makeLayer('l-vec', 'Vector Note', 'vector'),
      makeLayer('l-bot', 'Pose 1', 'raster'),
      makeLayer('layer-bg', 'Background', 'raster'),
    ];
    expect(getAssignableAnimationLayers(layers).map((l) => l.id)).toEqual(['f-top', 'l-child', 'l-mid', 'l-bot']);
    expect(shouldOfferAssignLayersToFrames(layers)).toBe(true);
    expect(shouldOfferAssignLayersToFrames([makeLayer('l-1', 'Layer 1'), makeLayer('layer-bg', 'Background')])).toBe(false);
  });

  it('assigns selected layers in top-first or bottom-first order with start frame, frames per layer, and target track', () => {
    const start: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 12,
      cels: { 0: 'old' },
      tracks: [{ id: 'track-2', name: 'Effects', cels: {} }],
    };
    const res = assignLayersToFrames(start, {
      layerIds: ['p3', 'p2', 'p1'],
      order: 'bottom-first',
      startFrame: 2,
      framesPerLayer: 3,
      trackId: 'track-2',
    });
    expect(res.assignedCount).toBe(3);
    expect(res.startFrame).toBe(2);
    expect(res.endFrame).toBe(11);
    expect(res.truncatedCount).toBe(0);
    expect(res.timeline.cels).toEqual({ 0: 'old' });
    expect(getCelSpans({ ...res.timeline, cels: res.timeline.tracks![0].cels }).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['p1', 2, 3],
      ['p2', 5, 3],
      ['p3', 8, 3],
    ]);

    // Overwriting an existing cel on main moves the displaced drawing to unassigned instead of losing/leaking it
    const onMain = assignLayersToFrames(start, {
      layerIds: ['p3', 'p2'],
      order: 'top-first',
      startFrame: 0,
      framesPerLayer: 2,
      trackId: MAIN_TRACK_ID,
    });
    expect(getUnassignedCelIds(onMain.timeline)).toEqual(['old']);
    expect(getCelSpans(onMain.timeline).map((s) => [s.layerId, s.startFrame, s.duration])).toEqual([
      ['p3', 0, 2],
      ['p2', 2, 2],
    ]);
  });

  it('preserves and hides unassigned drawings across collaboration sync and video export, and exports reused drawings on every exposure', () => {
    const base: AnimationTimeline = {
      ...createDefaultAnimationTimeline(),
      totalFrames: 6,
      currentFrame: 0,
      cels: { 0: 'pose-a', 1: 'pose-a', 4: 'pose-a', 5: 'pose-a' },
      unassignedCels: ['shelf-main'],
      tracks: [{ id: 'fx', name: 'FX', cels: { 0: 'fx-1' }, unassignedCels: ['shelf-fx'] }],
    };

    const synced = sanitizeAnimationTimeline(JSON.parse(JSON.stringify(base)))!;
    expect(getUnassignedCelIds(synced)).toEqual(['shelf-main', 'shelf-fx']);
    expect(buildCelVisibilityOverrides(synced, 0, new Set(['pose-a', 'shelf-main', 'fx-1', 'shelf-fx']))).toEqual({
      'pose-a': true,
      'shelf-main': false,
      'fx-1': true,
      'shelf-fx': false,
    });

    const req = videoRequest(synced, 'mp4', { width: 320, height: 180 }, 12);
    expect(req.drawings).toContain('shelf-main');
    expect(req.drawings).toContain('shelf-fx');
    expect(new Set(req.drawings).size).toBe(req.drawings.length);
    for (const shownOnFrame of req.cels) {
      expect(shownOnFrame).not.toContain('shelf-main');
      expect(shownOnFrame).not.toContain('shelf-fx');
    }
    expect(req.cels[0]).toEqual(['pose-a', 'fx-1']);
    expect(req.cels[2]).toEqual([]);
    expect(req.cels[4]).toEqual(['pose-a']);
  });
});
