import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerItem } from '../../../types/editor';
import { dropWhenAccessEnds } from '../../../components/AgentConsentCard';
import { useReferenceOverlayStore } from '../../../stores/useReferenceOverlayStore';
import { useSubViewStore, subViewStoreActions, type SubViewImageItem } from '../../../stores/useSubViewStore';
import { useVideoReferenceStore, videoReferenceActions } from '../../../stores/useVideoReferenceStore';
import { workspaceStoreActions } from '../../../stores/useWorkspaceStore';
import { decodePng, type Rgba } from '../../../utils/pixelPatch';
import { answerConsent, resetConsent, useAgentConsentStore } from '../agentConsent';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { useMcpSessionStore } from '../mcpSession';
import { bytesToBase64, encodeRgbaPng } from '../pngEncode';
import { videoGrabber, type GrabbedVideo } from '../tools/video';

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

const png = (width: number, height: number, color: number[]) =>
  encodeRgbaPng(width, height, new Uint8ClampedArray(Array.from({ length: width * height }, () => color).flat()));
const PICTURE = bytesToBase64(png(4, 2, RED));
const layer = (id: string) =>
  ({ id, name: id, type: 'raster', visible: true, locked: false, opacity: 1, parentId: null, blendMode: 'normal' }) as LayerItem;

/** Every editor method that was called, so "never in the artwork" is a list of reads. */
function setup() {
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 8, height: 4, colorMode: 'color', activeLayerId: 'ink',
    layers: [layer('ink')], timeline: null,
  };
  const called: string[] = [];
  const session = { revoked: false, references: false };
  const disk = { video: new Uint8Array([1, 2, 3]) };
  const note = <T extends Record<string, (...args: never[]) => unknown>>(group: T): T =>
    Object.fromEntries(
      Object.entries(group).map(([name, fn]) => [name, (...args: never[]) => (called.push(name), fn(...args))])
    ) as T;
  const files = { readImage: vi.fn(async () => png(4, 2, RED)), readVideo: vi.fn(async () => disk.video) };
  const raster = { decodePicture: vi.fn(async (bytes: Uint8Array) => decodePng(bytes)) };
  const adapter = {
    ...note({
      getActiveDocId: () => 'doc-1',
      getSnapshot: () => snapshot,
      getHistoryKey: async () => '1:e1',
      getBusyReason: async () => null,
      renderPreview: async () => ({ width: 8, height: 4, rgba: new Uint8ClampedArray(Array(32).fill(BLUE).flat()), frame: null }),
    }),
    groups: { files: note(files), raster: note(raster) },
  } as unknown as McpEditorAdapter;
  const run = (name: string, args: Record<string, unknown> = {}, client = 'one') =>
    dispatchMcpTool({ sessionId: 's', requestId: 'r', docId: 'doc-1', clientId: client }, name, args, adapter, {
      link: true,
      get references() {
        return session.references;
      },
      isRevoked: () => session.revoked,
    });
  return { snapshot, adapter, run, called, session, files, disk };
}

type Result = { content: Array<{ type: string; text?: string; data?: string }>; structuredContent?: unknown; isError?: boolean };
const data = (res: Result) => res.structuredContent as Record<string, any>;
const text = (res: Result) => res.content.map((c) => c.text ?? '').join(' ');
const picture = (res: Result): Rgba =>
  decodePng(Uint8Array.from(atob(res.content.find((c) => c.type === 'image')!.data!), (c) => c.charCodeAt(0)));
const queue = () => useAgentConsentStore.getState().queue;
/** Resolves when the artist is shown a question. */
const asked = () =>
  new Promise<void>((resolve) => {
    if (queue().length) return resolve();
    const off = useAgentConsentStore.subscribe(() => {
      if (!queue().length) return;
      off();
      resolve();
    });
  });
const answered = async (call: Promise<Result>, allow: boolean) => {
  await asked();
  answerConsent(queue()[0].key, allow);
  return call;
};
/** The artist says nothing for the whole wait. */
const unanswered = async (start: () => Promise<Result>) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const call = start();
  await asked();
  await vi.advanceTimersByTimeAsync(15_000);
  vi.useRealTimers();
  return call;
};

const items = () => useSubViewStore.getState().items;
const video = () => useVideoReferenceStore.getState();

beforeEach(() => {
  resetConsent();
  useSubViewStore.setState({ items: [], activeId: null });
  videoReferenceActions.remove();
  vi.spyOn(workspaceStoreActions, 'focusOrOpenPanel').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reference_pin', () => {
  it('adds nothing until the artist allows it, then adds what they saw and opens the panel', async () => {
    const { run, called, snapshot } = setup();
    const before = computeMcpRevision(snapshot, '1:e1');
    const call = run('reference_pin', { data: PICTURE, name: 'Pose' });
    await asked();
    expect(items()).toEqual([]);
    expect(queue()[0]).toMatchObject({ kind: 'picture', name: 'Pose', thumbnail: `data:image/png;base64,${PICTURE}` });
    const res = await answered(call, true);

    expect(res.isError).toBeFalsy();
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ id: data(res).id, name: 'Pose', width: 4, height: 2, addedByAgent: true });
    expect(items()[0].src).toBe(`data:image/png;base64,${PICTURE}`);
    expect(useSubViewStore.getState().activeId).toBe(data(res).id);
    expect(workspaceStoreActions.focusOrOpenPanel).toHaveBeenCalledWith('sub-view');
    // Never a layer, guide or anything an export reads: only reads of the editor happened.
    expect(new Set(called)).toEqual(new Set(['getActiveDocId', 'getSnapshot', 'getBusyReason', 'decodePicture']));
    expect(snapshot.layers).toEqual([layer('ink')]);
    expect(computeMcpRevision(snapshot, '1:e1')).toBe(before);
    expect(useReferenceOverlayStore.getState().guides).toEqual({});
  });

  it('answers pending, then the artist\'s answer, without asking twice', async () => {
    const { run } = setup();
    const pending = await unanswered(() => run('reference_pin', { data: PICTURE }));
    expect(data(pending)).toEqual({ pending: true });
    expect(queue()).toHaveLength(1);

    answerConsent(queue()[0].key, true);
    expect(items()).toHaveLength(1);
    const again = await run('reference_pin', { data: PICTURE });
    expect(data(again)).toEqual({ id: items()[0].id });
    expect(queue()).toEqual([]);
    expect(items()).toHaveLength(1);

    // Removed by the artist: a new question, not a silent return.
    subViewStoreActions.removeImage(items()[0].id);
    const once = answered(run('reference_pin', { data: PICTURE }), false);
    expect((await once).isError).toBe(true);
  });

  it('adds the bytes of the question, not what the file holds by then', async () => {
    const { run, files } = setup();
    await unanswered(() => run('reference_pin', { path: 'C:\\refs\\Pose.png' }));
    files.readImage.mockResolvedValue(png(4, 2, BLUE));
    answerConsent(queue()[0].key, true);
    expect(items()[0]).toMatchObject({ name: 'Pose', src: `data:image/png;base64,${PICTURE}` });
  });

  it('remembers a refusal for that picture, by path or as data', async () => {
    const { run } = setup();
    expect(text(await answered(run('reference_pin', { data: PICTURE }), false))).toMatch(/did not allow/);
    expect(text(await run('reference_pin', { path: 'C:\\refs\\Pose.png' }))).toMatch(/did not allow/);
    expect(queue()).toEqual([]);
    expect(items()).toEqual([]);
  });

  it('holds three questions at most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { run } = setup();
    for (const color of [RED, BLUE, [0, 255, 0, 255]]) {
      const call = run('reference_pin', { data: bytesToBase64(png(1, 1, color)) });
      await new Promise<void>((resolve) => {
        const count = queue().length;
        const off = useAgentConsentStore.subscribe(() => queue().length > count && (off(), resolve()));
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await call;
    }
    expect(text(await run('reference_pin', { data: PICTURE }))).toMatch(/3 questions waiting/);
    expect(queue()).toHaveLength(3);
  });

  it('drops the question when access is turned off, and never adds it', async () => {
    const { run, session } = setup();
    const off = dropWhenAccessEnds();
    const call = run('reference_pin', { data: PICTURE });
    await asked();
    const key = queue()[0].key;
    session.revoked = true;
    useMcpSessionStore.setState({ status: 'starting' });
    useMcpSessionStore.setState({ status: 'off' });
    expect(queue()).toEqual([]);
    expect((await call).isError).toBe(true);
    answerConsent(key, true);
    expect(items()).toEqual([]);
    off();
  });

  it('refuses a file without the permanent connection, and what is not a picture', async () => {
    const { adapter, files, run } = setup();
    const grant = await dispatchMcpTool({ sessionId: 's', requestId: 'r', docId: 'doc-1' }, 'reference_pin', { path: 'C:\\a.png' }, adapter, {});
    expect(text(grant)).toMatch(/permanent agent connection/);
    expect(files.readImage).not.toHaveBeenCalled();
    expect(text(await run('reference_pin', { data: btoa('<svg onload=x>') }))).toMatch(/PNG, JPEG/);
    expect(queue()).toEqual([]);
  });

  it('lets only that agent look at what it pinned while the panel is not shared', async () => {
    const { run } = setup();
    useSubViewStore.setState({
      items: [{ id: 'mine-not', name: 'artist.png', src: `data:image/png;base64,${PICTURE}`, width: 4, height: 2, pan: { x: 0, y: 0 } } as SubViewImageItem],
    });
    const { id } = data(await answered(run('reference_pin', { data: bytesToBase64(png(2, 2, BLUE)) }), true));

    expect([...picture(await run('reference_view', { id })).rgba.subarray(0, 4)]).toEqual(BLUE);
    for (const res of [
      await run('reference_view', { id: 'mine-not' }),
      await run('reference_view', { id: 'nope' }),
      await run('reference_view', { id }, 'another app'),
      await run('reference_color', { id, x: 0, y: 0 }),
      await run('reference_list'),
    ]) {
      expect(text(res)).toMatch(/Share References/);
    }
    // The artist put something else in its place.
    subViewStoreActions.replaceImageSrc(id, `data:image/png;base64,${PICTURE}`, 4, 2);
    expect(text(await run('reference_view', { id }))).toMatch(/Share References/);
  });
});

describe('reference_view beside the drawing', () => {
  it('shows both at one height, numbered, with a mapping for each side', async () => {
    const { run, session } = setup();
    session.references = true;
    useSubViewStore.setState({
      items: [{ id: 'sheet', name: 'sheet.png', src: `data:image/png;base64,${bytesToBase64(png(64, 64, RED))}`, width: 64, height: 64 } as SubViewImageItem],
    });
    const res = await run('reference_view', { id: 'sheet', beside: {}, maxSize: 200 });
    expect(res.isError).toBeFalsy();
    const { reference, drawing, width, height } = data(res);
    expect(reference.height).toBe(drawing.height);
    expect([reference.width / reference.height, drawing.width / drawing.height]).toEqual([1, expect.closeTo(2, 1)]);
    expect(Math.max(width, height)).toBeLessThanOrEqual(200);
    const sheet = picture(res);
    const at = (x: number, y: number) => [...sheet.rgba.subarray((y * sheet.width + x) * 4, (y * sheet.width + x) * 4 + 4)];
    expect(at(reference.x + 1, reference.y + 1)).toEqual(RED);
    expect(at(drawing.x + 1, drawing.y + 1)).toEqual(BLUE);
    expect(reference.x).toBeLessThan(drawing.x);
    expect(reference.scale).toBeCloseTo(reference.height / 64);
    expect(drawing.scale).toBeCloseTo(drawing.height / 4);

    expect(text(await run('reference_view', { id: 'sheet', beside: { crop: { x: 6, y: 0, width: 4, height: 4 } } }))).toMatch(/beside\.crop/);
  });

  it('keeps to the sharing check', async () => {
    const { run } = setup();
    useSubViewStore.setState({ items: [{ id: 'sheet', name: 's', src: `data:image/png;base64,${PICTURE}` } as SubViewImageItem] });
    expect(text(await run('reference_view', { id: 'sheet', beside: {} }))).toMatch(/Share References/);
  });
});

const PATH = 'C:\\Footage\\walk.mp4';

/** A 30 fps, 2 s, 16x8 video whose frames are solid red. */
function fakeGrabber(onFrame: () => void = () => {}) {
  const seeks: number[] = [];
  const close = vi.fn();
  const grabbed: GrabbedVideo = {
    width: 16,
    height: 8,
    duration: 2,
    async frame(time, _area, width, height) {
      seeks.push(time);
      onFrame();
      return { width, height, rgba: new Uint8ClampedArray(Array(width * height).fill(RED).flat()) };
    },
    close,
  };
  const open = vi.spyOn(videoGrabber, 'open').mockResolvedValue(grabbed);
  return { seeks, close, open };
}

describe('video_pin', () => {
  it('opens and shares the very bytes the artist was asked about', async () => {
    const { run, files, disk, called, snapshot } = setup();
    const call = run('video_pin', { path: PATH });
    await asked();
    expect(video().video).toBeNull();
    expect(queue()[0]).toMatchObject({ kind: 'video', name: 'walk.mp4', folder: 'C:\\Footage' });
    disk.video = new Uint8Array([9, 9, 9, 9]);
    const res = await answered(call, true);

    expect(res.isError).toBeFalsy();
    expect(video()).toMatchObject({ shared: true, muted: true, video: { name: 'walk.mp4' } });
    expect(new Uint8Array(await (await fetch(video().video!.url)).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(files.readVideo).toHaveBeenCalledOnce();
    expect(workspaceStoreActions.focusOrOpenPanel).toHaveBeenCalledWith('video-reference');
    expect(new Set(called)).toEqual(new Set(['getActiveDocId', 'getSnapshot', 'getBusyReason', 'readVideo']));
    expect(snapshot.timeline).toBeNull();
    expect(snapshot.layers).toEqual([layer('ink')]);

    // Asked again, however the path is spelled.
    expect((await run('video_pin', { path: 'c:/footage/WALK.mp4' })).isError).toBeFalsy();
    expect(files.readVideo).toHaveBeenCalledOnce();
    expect(queue()).toEqual([]);
  });

  it('waits as pending, and keeps a refusal without reading the file again', async () => {
    const { run, files } = setup();
    const pending = await unanswered(() => run('video_pin', { path: PATH }));
    expect(data(pending)).toEqual({ pending: true });
    answerConsent(queue()[0].key, false);
    expect(text(await run('video_pin', { path: PATH }))).toMatch(/did not allow/);
    expect(files.readVideo).toHaveBeenCalledOnce();
    expect(video().video).toBeNull();
  });

  it('is offered only where files may be read', () => {
    const names = (access: 'document' | 'link' | 'link-no-files') => buildMcpToolDefinitions(access).map((d) => d.name);
    expect(names('link')).toContain('video_pin');
    expect(names('link-no-files')).not.toContain('video_pin');
    expect(names('document')).toEqual(expect.arrayContaining(['video_view', 'video_control', 'reference_pin']));
    expect(names('document')).not.toContain('video_pin');
  });
});

describe('video_view and video_control', () => {
  const open = (shared = true) => videoReferenceActions.open(new Blob([new Uint8Array(3)]), 'walk.mp4', { shared });

  it('refuse until the artist shares the video, and say what to turn on', async () => {
    const { run } = setup();
    const grabber = fakeGrabber();
    expect(text(await run('video_view'))).toMatch(/empty/);
    open(false);
    for (const res of [await run('video_view'), await run('video_control', { play: true, time: 1 })]) {
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/Share video with agents.*Nothing was changed/);
    }
    expect(grabber.open).not.toHaveBeenCalled();
    expect(video()).toMatchObject({ playing: false, time: 0 });
  });

  it('shows frames from a second element, each labelled, without moving the artist\'s playback', async () => {
    const { run, called } = setup();
    const { seeks, close } = fakeGrabber();
    open();
    videoReferenceActions.setFrameLength(1 / 30);
    const element = { currentTime: 0, playbackRate: 1, muted: false, paused: true, play: vi.fn(), pause: vi.fn(), duration: 2, videoWidth: 16, videoHeight: 8 };
    const detach = videoReferenceActions.attach(element as unknown as HTMLVideoElement);

    const res = await run('video_view', { times: [0, 1.01], crop: { x: 0, y: 0, width: 16, height: 8 } });
    expect(res.isError).toBeFalsy();
    expect(data(res).frames).toEqual([{ time: 0, frame: 1 }, { time: 1.01, frame: 31 }]);
    expect(seeks).toEqual([0.5 / 30, 30.5 / 30]);
    expect(element.currentTime).toBe(0);
    expect(picture(res).width).toBeGreaterThan(16);
    expect(close).toHaveBeenCalledOnce();
    expect(video()).toMatchObject({ duration: 2, width: 16, height: 8, time: 0 });
    expect(called).not.toContain('renderPreview');

    expect(text(await run('video_view', { times: [3] }))).toMatch(/2\.000 s long/);
    expect(text(await run('video_view', { crop: { x: 8, y: 0, width: 16, height: 8 } }))).toMatch(/inside the 16x8/);
    detach();
  });

  it('give nothing once sharing, access or the file changed during the grab', async () => {
    for (const change of [
      () => videoReferenceActions.setShared(false),
      (session: { revoked: boolean }) => (session.revoked = true),
      () => open(true),
      () => videoReferenceActions.remove(),
    ]) {
      const { run, session } = setup();
      open();
      const { close } = fakeGrabber(() => change(session));
      const res = await run('video_view', { times: [0, 1] });
      expect(res.isError).toBe(true);
      expect(res.content.some((c) => c.type === 'image')).toBe(false);
      expect(close).toHaveBeenCalledOnce();
      vi.restoreAllMocks();
    }
  });

  it('control the panel as its own buttons do', async () => {
    const { run } = setup();
    open();
    useVideoReferenceStore.setState({ duration: 2, width: 16, height: 8, frameLength: 1 / 10 });
    expect(data(await run('video_control', { time: 1, step: 2, rate: 0.5, loop: [0.5, 1.5], zoom: 4, center: { x: 20, y: 2 } })))
      .toMatchObject({ time: 1.25, frame: 13, rate: 0.5, loop: [0.5, 1.5], zoom: 4, playing: false });
    expect(video().center).toEqual({ x: 16, y: 2 });
    expect(data(await run('video_control', { play: true }))).toMatchObject({ playing: true });
    expect(data(await run('video_control', { play: false, loop: [] }))).toMatchObject({ playing: false, loop: null });
    for (const loop of [[1], [1.5, 0.5], [5, 6]]) {
      expect(text(await run('video_control', { loop }))).toMatch(/loop is \[from, to\]/);
    }
  });
});
