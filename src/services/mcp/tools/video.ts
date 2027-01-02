/** Reference footage beside the canvas. The artist approves each file; frames reach agents only while shared. */
import {
  frameAt,
  stepTime,
  useVideoReferenceStore,
  videoMimeType,
  videoReferenceActions,
} from '../../../stores/useVideoReferenceStore';
import { workspaceStoreActions } from '../../../stores/useWorkspaceStore';
import { composeContactSheet, layoutContactSheet, type RgbaImage } from '../../../utils/contactSheet';
import { extractFilenameFromPath } from '../../../utils/fileDropImport';
import type { Rect } from '../../../utils/pixelPatch';
import {
  CONSENT_WAIT_MS,
  QUEUE_FULL,
  askArtist,
  consentFor,
  forgetAllowed,
  hasRoomToAsk,
  waitForArtist,
} from '../agentConsent';
import { docPoint, objectSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool, type McpToolContext } from '../mcpToolKit';
import { pngResult, rectSchema } from './raster';

const seconds = { type: 'number', minimum: 0, maximum: 86_400 } as const;

const ACCESS_ENDED = 'Agent access was turned off. Nothing was changed.';
export const VIDEO_NOT_SHARED =
  'The artist is not sharing this video with agents. Ask them to turn on "Share video with agents" in the Video Reference panel. Nothing was changed.';

export interface GrabbedVideo {
  width: number;
  height: number;
  duration: number;
  /** The frame at a time, `area` of it scaled to width x height. */
  frame(time: number, area: Rect, width: number, height: number): Promise<RgbaImage>;
  close(): void;
}

const GRAB_TIMEOUT_MS = 5_000;
const UNPLAYABLE = 'Aniframe cannot play that video. Use an H.264 MP4 or a WebM file.';

function awaitEvent(video: HTMLVideoElement, name: string, start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: string) => {
      clearTimeout(timer);
      video.removeEventListener(name, ok);
      video.removeEventListener('error', failed);
      if (error) reject(new ToolError(error));
      else resolve();
    };
    const ok = () => done();
    const failed = () => done(UNPLAYABLE);
    const timer = setTimeout(() => done(UNPLAYABLE), GRAB_TIMEOUT_MS);
    video.addEventListener(name, ok);
    video.addEventListener('error', failed);
    start();
  });
}

/** A second, unseen element, so the artist's own playback never jumps. */
export const videoGrabber = {
  async open(url: string): Promise<GrabbedVideo> {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    await awaitEvent(video, 'loadeddata', () => {
      video.src = url;
    });
    return {
      width: video.videoWidth,
      height: video.videoHeight,
      duration: video.duration,
      async frame(time, area, width, height) {
        // Seeking to where it already is fires nothing.
        if (video.currentTime !== time) await awaitEvent(video, 'seeked', () => { video.currentTime = time; });
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new ToolError('The frame could not be read.');
        context.drawImage(video, area.x, area.y, area.width, area.height, 0, 0, width, height);
        return { width, height, rgba: context.getImageData(0, 0, width, height).data };
      },
      close() {
        video.removeAttribute('src');
        video.load();
      },
    };
  },
};

/** The video an agent may use. Asked again after every slow step. */
function requireShared({ options }: McpToolContext, id?: string) {
  if (options.isRevoked?.()) throw new ToolError(ACCESS_ENDED);
  const state = useVideoReferenceStore.getState();
  if (!state.video) throw new ToolError('The Video Reference panel is empty. Ask for a file with video_pin, or ask the artist to open one.');
  if (id !== undefined && state.video.id !== id) throw new ToolError('The artist changed the reference video. Call again.');
  if (!state.shared) throw new ToolError(VIDEO_NOT_SHARED);
  return state.video;
}

async function pin(tool: McpToolContext, key: string, path: string): Promise<void> {
  if (!hasRoomToAsk()) throw new ToolError(QUEUE_FULL);
  const bytes = await tool.adapter.groups.files.readVideo(path);
  const isRevoked = () => tool.options.isRevoked?.() ?? false;
  if (isRevoked()) throw new ToolError(ACCESS_ENDED);
  const name = extractFilenameFromPath(path);
  const file = new Blob([bytes as BlobPart], { type: videoMimeType(name) });
  askArtist({
    key,
    kind: 'video',
    name,
    folder: path.slice(0, Math.max(0, path.length - name.length - 1)),
    isRevoked,
    accept() {
      const id = videoReferenceActions.open(file, name, { shared: true });
      workspaceStoreActions.focusOrOpenPanel('video-reference');
      return id;
    },
  });
}

/** What both control and view report, so the agent need not ask twice. */
function status() {
  const { time, frameLength, duration, playing, rate, loop, zoom, width, height } = useVideoReferenceStore.getState();
  return {
    time: Math.round(time * 1000) / 1000,
    frame: frameAt(time, frameLength) + 1,
    frameLength: Math.round(frameLength * 100_000) / 100_000,
    duration: Math.round(duration * 1000) / 1000,
    playing,
    rate,
    loop,
    zoom,
    width,
    height,
  };
}

export const videoTools: McpTool[] = [
  {
    name: 'video_pin',
    title: 'Pin a reference video',
    description:
      'Ask the artist to open a local video (path) in the Video Reference panel. They answer first. If the reply says pending, call again with the same path. Never part of the artwork.',
    schema: objectSchema({ path: { type: 'string', minLength: 1, maxLength: 1024 } }, ['path']),
    kind: 'editor',
    linkOnly: true,
    async run(tool) {
      const path = tool.args.path as string;
      // Windows paths differ by case and slash only in spelling, and a refusal must hold for all of them.
      const key = `video:${path.replace(/\//g, '\\').toLowerCase()}`;
      let answer = consentFor(key);
      // Removed or replaced since, so this is a new question.
      if (answer?.state === 'allowed' && useVideoReferenceStore.getState().video?.id !== answer.id) {
        forgetAllowed(key);
        answer = null;
      }
      if (!answer) await pin(tool, key, path);
      if (!answer || answer.state === 'pending') answer = await waitForArtist(key, CONSENT_WAIT_MS);
      if (tool.options.isRevoked?.() || answer.state === 'dropped') throw new ToolError(ACCESS_ENDED);
      if (answer.state === 'refused') {
        throw new ToolError('The artist did not allow this video. Do not ask for it again. Nothing was changed.');
      }
      if (answer.state === 'pending') {
        return textResult('The artist has not answered yet. Call video_pin again with the same path.', { pending: true });
      }
      const shared = useVideoReferenceStore.getState().shared;
      return textResult(
        `The video is open in the Video Reference panel${shared ? '; video_view shows its frames' : ', not shared with agents any more'}.`,
        { shared }
      );
    },
  },
  {
    name: 'video_control',
    title: 'Control the reference video',
    description: 'Play, pause, go to a time (seconds), step frames, set a loop [from,to], speed, or zoom of the Video Reference panel.',
    schema: objectSchema({
      play: { type: 'boolean' },
      time: seconds,
      step: { type: 'integer', minimum: -240, maximum: 240, description: 'Frames; negative goes back.' },
      loop: { type: 'array', items: seconds, minItems: 0, maxItems: 2, description: '[] removes it.' },
      rate: { type: 'number', minimum: 0.1, maximum: 4 },
      zoom: { type: 'number', minimum: 1, maximum: 16 },
      center: { ...docPoint, description: 'In video pixels.' },
    }),
    kind: 'editor',
    async run(tool) {
      requireShared(tool);
      const args = tool.args as {
        play?: boolean; time?: number; step?: number; loop?: number[]; rate?: number; zoom?: number;
        center?: { x: number; y: number };
      };
      const { duration, zoom, center } = useVideoReferenceStore.getState();
      if (args.loop && args.loop.length > 0) {
        const [from, to] = args.loop;
        if (args.loop.length !== 2 || from >= to || (duration > 0 && from >= duration)) {
          throw new ToolError('loop is [from, to] in seconds with from before to and inside the video, or [] to remove it.');
        }
      }
      if (args.rate !== undefined) videoReferenceActions.setRate(args.rate);
      if (args.loop) videoReferenceActions.setLoop(args.loop.length ? [args.loop[0], args.loop[1]] : null);
      if (args.zoom !== undefined || args.center) videoReferenceActions.setView(args.zoom ?? zoom, args.center ?? center);
      if (args.time !== undefined) videoReferenceActions.seek(args.time);
      if (args.step !== undefined) videoReferenceActions.step(args.step);
      if (args.play === true) videoReferenceActions.play();
      else if (args.play === false) videoReferenceActions.pause();
      const now = status();
      return textResult(`${now.playing ? 'Playing' : 'Paused'} at ${now.time} s, frame ${now.frame}.`, now);
    },
  },
  {
    name: 'video_view',
    title: 'Look at the reference video',
    description: 'See frames of the reference video at times (seconds) as one labelled sheet, or the present frame. crop is in video pixels.',
    schema: objectSchema({
      times: { type: 'array', items: seconds, minItems: 1, maxItems: 16 },
      crop: rectSchema,
      maxSize: { type: 'integer', minimum: 64, maximum: 2048 },
    }),
    kind: 'read',
    async run(tool) {
      const { id, url } = requireShared(tool);
      const video = await videoGrabber.open(url);
      try {
        requireShared(tool, id);
        const state = useVideoReferenceStore.getState();
        // Read here too: the panel may be closed, and then nobody else has the header.
        if (!state.duration) useVideoReferenceStore.setState({ duration: video.duration, width: video.width, height: video.height });
        const times = (tool.args.times as number[] | undefined) ?? [state.time];
        const late = times.find((time) => time > video.duration);
        if (late !== undefined) throw new ToolError(`The video is ${video.duration.toFixed(3)} s long.`);
        const area = (tool.args.crop as Rect | undefined) ?? { x: 0, y: 0, width: video.width, height: video.height };
        if (area.x + area.width > video.width || area.y + area.height > video.height) {
          throw new ToolError(`The crop must lie inside the ${video.width}x${video.height} video.`);
        }
        const layout = layoutContactSheet(times.length, area.width, area.height, (tool.args.maxSize as number | undefined) ?? 1024);
        if (!layout) throw new ToolError('maxSize is too small for that many frames.');
        const tiles = [];
        const frames = [];
        for (const time of times) {
          // The middle of the frame, which a seek cannot mistake for its neighbour.
          const at = stepTime(time, 0, state.frameLength, video.duration);
          const image = await video.frame(at, area, layout.tileWidth, layout.tileHeight);
          requireShared(tool, id);
          const frame = frameAt(at, state.frameLength) + 1;
          tiles.push({ image, label: `F${frame} ${Math.round(time * 1000)}MS` });
          frames.push({ time, frame });
        }
        const sheet = composeContactSheet(layout, tiles);
        const scale = layout.tileWidth / area.width;
        return pngResult(
          { width: sheet.width, height: sheet.height, rgba: new Uint8ClampedArray(sheet.rgba.buffer) },
          `${frames.length} frame(s) of ${video.width}x${video.height} video, ${video.duration.toFixed(3)} s. Each label: frame number from 1, then time in ms. Frame length ${state.frameLength.toFixed(5)} s${state.frameLength === 1 / 24 ? ' (assumed 1/24 until the video has played)' : ''}.`,
          { frames, scale, ...status() }
        );
      } finally {
        video.close();
      }
    },
  },
];
