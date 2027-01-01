import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFrameMeter,
  stepTime,
  useVideoReferenceStore,
  videoReferenceActions as video,
  type VideoPlayer,
} from '../../stores/useVideoReferenceStore';
import { useSubViewStore, subViewStoreActions, loadSubViewState, saveSubViewState } from '../../stores/useSubViewStore';
import { ALL_DOCK_PANEL_IDS, DOCK_PANEL_META } from '../../types/workspace';
import {
  WORKSPACE_STORAGE_KEY,
  findPanelLocation,
  getPresetLayout,
  loadWorkspaceState,
} from '../../utils/workspacePresets';
import { videoGrabber } from '../../services/mcp/tools/video';
import { askArtist, resetConsent } from '../../services/mcp/agentConsent';
import { AgentConsentCard } from '../AgentConsentCard';
import { SubViewPanel } from '../SubViewPanel';
import { VideoReferencePanel, placeVideo } from '../VideoReferencePanel';

const state = () => useVideoReferenceStore.getState();

function fakePlayer() {
  const player = {
    currentTime: 0, playbackRate: 1, muted: false, paused: true, duration: 2, videoWidth: 640, videoHeight: 360,
    play: vi.fn(async () => { player.paused = false; }),
    pause: vi.fn(() => { player.paused = true; }),
  };
  return player;
}

let detach = () => {};
function openWithPlayer() {
  video.open(new Blob([new Uint8Array(3)]), 'walk.mp4');
  const player = fakePlayer();
  detach = video.attach(player as unknown as VideoPlayer);
  video.loaded(player as unknown as VideoPlayer);
  return player;
}

beforeEach(() => video.remove());
afterEach(() => {
  detach();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetConsent();
});

describe('frame stepping', () => {
  it('lands on the middle of the wanted frame and stays inside the video', () => {
    const fl = 1 / 30;
    expect(stepTime(0, 1, fl, 2)).toBeCloseTo(1.5 * fl);
    // From a frame's very start, and from its middle, the same neighbour.
    expect(stepTime(10 * fl, 1, fl, 2)).toBeCloseTo(11.5 * fl);
    expect(stepTime(10.5 * fl, -1, fl, 2)).toBeCloseTo(9.5 * fl);
    expect(stepTime(0, -5, fl, 2)).toBeCloseTo(0.5 * fl);
    expect(stepTime(1.99, 100, fl, 2)).toBeCloseTo(59.5 * fl);
  });

  it('pauses the element and seeks it', () => {
    const player = openWithPlayer();
    video.play();
    video.step(1);
    expect(player.pause).toHaveBeenCalled();
    expect(player.currentTime).toBeCloseTo(1.5 / 24);
    expect(state().playing).toBe(false);
  });

  it('measures the frame length from presented frames, leaving out seeks', () => {
    const meter = createFrameMeter(5);
    const results = [0, 1, 2, 3, 4].map((i) => meter(i / 30, i));
    expect(results).toEqual([null, null, null, null, null]);
    expect(meter(5 / 30, 5)).toBeCloseTo(1 / 30);
    expect(meter(1.5, 6)).toBeNull();
    // A dropped frame counts as two.
    expect(meter(1.5 + 2 / 30, 8)).toBeCloseTo(1 / 30);
  });
});

describe('the loop', () => {
  it('jumps back from its end only while playing, and starts inside it', () => {
    const player = openWithPlayer();
    video.setLoop([0.5, 1]);
    video.tick(1.2);
    expect(state().time).toBe(1.2);
    video.play();
    expect(player.currentTime).toBe(0.5);
    video.tick(0.8);
    expect(state().time).toBe(0.8);
    video.tick(1);
    expect(player.currentTime).toBe(0.5);
    video.setLoop([0.5, 9]);
    expect(state().loop).toEqual([0.5, 2]);
    player.play.mockClear();
    video.ended();
    expect(player.currentTime).toBe(0.5);
    expect(player.play).toHaveBeenCalled();
    video.setLoop(null);
    video.ended();
    expect(state().playing).toBe(false);
  });
});

describe('the video in memory', () => {
  it('starts muted and unshared, forgets sharing for the next file and frees what it replaces', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    openWithPlayer();
    expect(state()).toMatchObject({ muted: true, shared: false, duration: 2, width: 640, height: 360 });
    video.setShared(true);
    video.setRate(2);
    const first = state().video!.url;
    video.open(new Blob([]), 'run.webm');
    expect(state()).toMatchObject({ shared: false, rate: 1, time: 0 });
    expect(revoke).toHaveBeenCalledWith(first);
    const second = state().video!.url;
    video.remove();
    expect(revoke).toHaveBeenCalledWith(second);
    expect(state().video).toBeNull();
  });

  it('keeps the file when the panel closes, and gives its place back to the next element', () => {
    openWithPlayer();
    video.seek(1.25);
    video.setRate(0.5);
    detach();
    expect(state()).toMatchObject({ playing: false, time: 1.25 });
    expect(state().video).not.toBeNull();
    const again = fakePlayer();
    detach = video.attach(again as unknown as VideoPlayer);
    video.loaded(again as unknown as VideoPlayer);
    expect([again.currentTime, again.playbackRate, again.muted]).toEqual([1.25, 0.5, true]);
  });

  it('fits the picture and keeps the chosen point in the middle when zoomed', () => {
    expect(placeVideo({ width: 200, height: 200 }, { width: 400, height: 100 }, 1, null))
      .toEqual({ scale: 0.5, left: 0, top: 75, width: 200, height: 50 });
    expect(placeVideo({ width: 200, height: 200 }, { width: 400, height: 100 }, 4, { x: 100, y: 50 }))
      .toEqual({ scale: 2, left: -100, top: 0, width: 800, height: 200 });
  });
});

describe('grabbing frames', () => {
  it('uses an element of its own and waits for each seek', async () => {
    const listeners = new Map<string, () => void>();
    let time = 0;
    const element = {
      muted: false, preload: '', videoWidth: 4, videoHeight: 4, duration: 2,
      addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
      set src(_url: string) { queueMicrotask(() => listeners.get('loadeddata')!()); },
      get currentTime() { return time; },
      set currentTime(to: number) { time = to; queueMicrotask(() => listeners.get('seeked')!()); },
      removeAttribute: vi.fn(),
      load: vi.fn(),
    };
    const drawImage = vi.fn();
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage, getImageData: () => ({ data: new Uint8ClampedArray(16) }) }) };
    vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'video' ? element : canvas) });

    const grabbed = await videoGrabber.open('blob:x');
    expect(element.muted).toBe(true);
    await grabbed.frame(1.5, { x: 1, y: 0, width: 2, height: 4 }, 2, 2);
    expect(time).toBe(1.5);
    expect(drawImage).toHaveBeenCalledWith(element, 1, 0, 2, 4, 0, 0, 2, 2);
    grabbed.close();
    expect(element.removeAttribute).toHaveBeenCalledWith('src');
  });
});

describe('what the artist sees', () => {
  it('has the panel\'s controls, with sharing off', () => {
    video.open(new Blob([]), 'walk.mp4');
    const html = renderToStaticMarkup(<VideoReferencePanel />);
    for (const label of ['Open video', 'Play', 'Previous frame', 'Next frame', 'Seek', 'Speed', 'Unmute', 'Fit to panel', 'Remove video']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toMatch(/<input type="checkbox" role="switch" data-testid="video-reference-share"\/>\s*Share video with agents/);
  });

  it('asks with a card that takes no focus, showing the picture or where the video is', () => {
    expect(renderToStaticMarkup(<AgentConsentCard />)).toBe('');
    const question = { key: 'k', isRevoked: () => false, accept: () => 'id' };
    askArtist({ ...question, kind: 'picture', name: 'Pose', thumbnail: 'data:image/png;base64,AAAA' });
    let html = renderToStaticMarkup(<AgentConsentCard />);
    expect(html).toContain('role="region" aria-label="Question from your AI agent"');
    expect(html).toContain('<img src="data:image/png;base64,AAAA" alt="Pose"');
    expect(html).toMatch(/<button type="button"[^>]*>Don&#x27;t allow<\/button><button type="button"[^>]*>Allow<\/button>/);
    expect(html).not.toMatch(/autofocus|role="dialog"/i);

    resetConsent();
    askArtist({ ...question, key: 'v', kind: 'video', name: 'walk.mp4', folder: 'C:\\Footage' });
    html = renderToStaticMarkup(<AgentConsentCard />);
    expect(html).toContain('walk.mp4');
    expect(html).toContain('C:\\Footage');
    expect(html).toContain('>Allow and let agents look at it</button>');
  });

  it('marks a picture an agent pinned, also after a restart, and lets it be removed', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    useSubViewStore.setState({ items: [], activeId: null, showList: true });
    subViewStoreActions.addImages([
      { id: 'a', name: 'mine.png', src: 'data:image/png;base64,AA', width: 2, height: 2 },
      { id: 'b', name: 'theirs.png', src: 'data:image/png;base64,AA', width: 2, height: 2, addedByAgent: true },
    ]);
    const html = renderToStaticMarkup(<SubViewPanel colorMode="color" />);
    expect(html).toContain('data-testid="subview-agent-pin-b"');
    expect(html).toContain('Added by an agent');
    expect(html).not.toContain('subview-agent-pin-a');

    saveSubViewState(useSubViewStore.getState());
    expect(loadSubViewState().items.map((i) => i.addedByAgent)).toEqual([undefined, true]);
    subViewStoreActions.removeImage('b');
    expect(useSubViewStore.getState().items.map((i) => i.id)).toEqual(['a']);
  });
});

describe('the Video Reference panel in layouts', () => {
  it('is in every preset', () => {
    expect(ALL_DOCK_PANEL_IDS).toContain('video-reference');
    expect(DOCK_PANEL_META['video-reference'].title).toBe('Video Reference');
    for (const preset of ['aniframe-desk', 'default-illustration', 'manga-studio', 'minimalist-tablet', 'photoshop-studio', 'clip-studio'] as const) {
      expect(findPanelLocation(getPresetLayout(preset), 'video-reference'), preset).not.toBeNull();
    }
  });

  it('joins a saved layout as one more tab, leaving open and folded as they were', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    const saved = loadWorkspaceState();
    const layout = getPresetLayout('aniframe-desk');
    const groups = [...layout.leftDocks, ...layout.rightDocks].flatMap((col) => col.groups);
    for (const group of groups) group.panelIds = group.panelIds.filter((id) => id !== 'video-reference');
    const home = groups.find((g) => g.panelIds.includes('navigator'))!;
    home.activePanelId = 'sub-view';
    stored.set(WORKSPACE_STORAGE_KEY, JSON.stringify({ ...saved, layout, migratedPanels: ['info', 'studio-3d', 'second-view', 'library'] }));

    const migrated = loadWorkspaceState();
    const at = findPanelLocation(migrated.layout, 'video-reference')!;
    const column = migrated.layout.rightDocks.find((c) => c.id === at.colId)!;
    const group = column.groups.find((g) => g.id === at.groupId)!;
    expect(group.panelIds).toContain('navigator');
    expect(group.activePanelId).toBe('sub-view');
    // The desk layout keeps this column folded.
    expect(column.collapsed).toBe(true);
    expect(migrated.migratedPanels).toContain('video-reference');
  });
});
