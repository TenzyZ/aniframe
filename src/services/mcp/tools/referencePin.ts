/**
 * `reference_pin`: an agent asks to put a picture into the artist's References panel. The artist
 * sees it and answers; nothing is added before that.
 */
import { createSubViewItemId, subViewStoreActions, useSubViewStore } from '../../../stores/useSubViewStore';
import { workspaceStoreActions } from '../../../stores/useWorkspaceStore';
import { extractFilenameFromPath, sanitizeImportedLayerName } from '../../../utils/fileDropImport';
import {
  CONSENT_WAIT_MS,
  QUEUE_FULL,
  askArtist,
  consentFor,
  forgetAllowed,
  hasRoomToAsk,
  waitForArtist,
} from '../agentConsent';
import { objectSchema } from '../mcpSchema';
import { ToolError, textResult, type McpTool, type McpToolContext } from '../mcpToolKit';
import { bytesToBase64 } from '../pngEncode';
import { decodePicture, pictureProperties, readPicture } from './raster';
import { grantOwnPin, rememberOwnPin } from './references';

const ACCESS_ENDED = 'Agent access was turned off. Nothing was added.';

/** By content, not by name: the panel's importers go by the data URL's type. */
function pictureType(bytes: Uint8Array, path: string | undefined): string {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('BM')) return 'image/bmp';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  // Vector art only from a file, where the native reader has checked the root tag.
  if (path?.toLowerCase().endsWith('.svg')) return 'image/svg+xml';
  throw new ToolError('The picture must be a PNG, JPEG, WebP, BMP or GIF, or an SVG file.');
}

async function contentKey(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return `picture:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function ask(tool: McpToolContext, key: string, bytes: Uint8Array): Promise<void> {
  const path = tool.args.path as string | undefined;
  const type = pictureType(bytes, path);
  if (!hasRoomToAsk()) throw new ToolError(QUEUE_FULL);
  // Proves it opens, and gives the size the panel lays it out with.
  const { width, height } = await decodePicture(tool, bytes, 'original');
  const isRevoked = () => tool.options.isRevoked?.() ?? false;
  if (isRevoked()) throw new ToolError(ACCESS_ENDED);
  const src = `data:${type};base64,${bytesToBase64(bytes)}`;
  const given = (tool.args.name as string | undefined)?.trim();
  const name = given || (path === undefined ? 'Reference' : sanitizeImportedLayerName(extractFilenameFromPath(path)));
  askArtist({
    key,
    kind: 'picture',
    name,
    thumbnail: src,
    isRevoked,
    accept() {
      const id = createSubViewItemId();
      subViewStoreActions.addImages([{ id, name, src, width, height, addedByAgent: true }]);
      rememberOwnPin(id, src);
      useSubViewStore.setState({ showCardId: id });
      workspaceStoreActions.focusOrOpenPanel('sub-view');
      return id;
    },
  });
}

export const referencePinTools: McpTool[] = [
  {
    name: 'reference_pin',
    title: 'Pin a reference',
    description:
      'Ask the artist to keep a picture (path or data) in the References panel beside the canvas. They see it and answer. If the reply says pending, call again with the same picture. Never a layer or guide.',
    schema: objectSchema({ ...pictureProperties, name: { type: 'string', minLength: 1, maxLength: 80 } }),
    kind: 'editor',
    async run(tool) {
      const bytes = await readPicture(tool);
      const key = await contentKey(bytes);
      let answer = consentFor(key);
      // The artist removed it since, so this is a new question.
      if (answer?.state === 'allowed') {
        const { id } = answer;
        if (!useSubViewStore.getState().items.some((item) => item.id === id)) {
          forgetAllowed(key);
          answer = null;
        }
      }
      if (!answer) await ask(tool, key, bytes);
      if (!answer || answer.state === 'pending') answer = await waitForArtist(key, CONSENT_WAIT_MS);
      if (tool.options.isRevoked?.() || answer.state === 'dropped') throw new ToolError(ACCESS_ENDED);
      if (answer.state === 'refused') {
        throw new ToolError('The artist did not allow this picture. Do not ask for it again. Nothing was added.');
      }
      if (answer.state === 'pending') {
        return textResult('The artist has not answered yet. Call reference_pin again with the same picture.', { pending: true });
      }
      grantOwnPin(tool, answer.id);
      return textResult(`The picture is in the References panel as "${answer.id}".`, { id: answer.id });
    },
  },
];
