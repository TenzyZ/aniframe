import { Gunzip, Unzlib, gzipSync } from 'fflate';
import { t } from '../i18n';
import {
  ALL_BLEND_MODES,
  type AdjustmentLayerData,
  type BezierHandleType,
  type BlendMode,
  type ComicFrame,
  type ExpressionColor,
  type GradientStop,
  type LayerColorLabel,
  type LayerStyles,
  type LayerType,
  type Point2D,
  type TextLayerData,
  type ToneDotShape,
  type VectorKnot,
  type VectorStroke,
} from '../types/editor';
import {
  LIBRARY_BUNDLE_FORMAT,
  LIBRARY_LIMITS,
  LIBRARY_MAX_COMIC_FRAMES,
  LIBRARY_SCHEMA_VERSION,
  LIBRARY_VECTOR_MAX_STROKES,
  type LibraryAssetExt,
  type LibraryBrushTipLink,
  type LibraryDiskStats,
  type LibraryFolder,
  type LibraryImageMime,
  type LibraryIndexFile,
  type LibraryItemKind,
  type LibraryItemMeta,
  type LibraryLayerTemplatePayload,
  type LibraryLoadFailureKind,
  type LibrarySerializedLayerMeta,
  type LibraryTemplateLayerPayload,
  type LibraryTemplateMaskData,
  type LibraryTemplateRasterData,
} from './libraryTypes';
import {
  isTauriDesktopRuntime,
  libraryBackupAndResetIndex,
  libraryDeleteAsset,
  libraryGetStats,
  libraryLoadIndex,
  libraryReadAsset,
  librarySaveIndex,
  libraryWriteAsset,
} from './nativeEngineBridge';

export class LibraryLoadError extends Error {
  readonly kind: LibraryLoadFailureKind;
  constructor(kind: LibraryLoadFailureKind, message: string) {
    super(message);
    this.name = 'LibraryLoadError';
    this.kind = kind;
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ASSET_ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_THUMBNAIL_RE = /^data:image\/(png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/;
const SAFE_TONE_TEX_RE = /^(paper|tone|user):[a-z0-9_-]{1,64}$/i;

const VALID_LAYER_TYPES = new Set<LayerType>([
  'raster',
  'folder',
  'frame-folder',
  'vector',
  'frame',
  'adjustment',
  'text',
]);

const VALID_BLEND_MODES = new Set<BlendMode>(ALL_BLEND_MODES);

const VALID_EXPRESSION_COLORS = new Set<ExpressionColor>(['color', 'gray', 'monochrome']);

const VALID_COLOR_LABELS = new Set<LayerColorLabel>([
  'none',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'purple',
  'gray',
]);

const VALID_TONE_SHAPES = new Set<ToneDotShape>([
  'circle',
  'euclidean',
  'line',
  'diamond',
  'square',
  'cross',
  'ellipse',
  'noise',
  'sugar-plum',
  'asterisk',
  'star',
  'carrot',
  'cherry-round',
  'cherry-mid',
  'cherry-thin',
  'flower-round',
  'flower-mid',
  'flower-thin',
  'clover-round',
  'clover-thin',
  'ninja-star',
  'gem',
  'heart',
  'clubs',
  'spades',
  'texture',
]);

const VALID_ITEM_KINDS = new Set<LibraryItemKind>(['layer-template', 'image', 'brush-tip']);

export interface LibraryStorageBackend {
  loadIndex(): Promise<string | null>;
  saveIndex(indexJson: string): Promise<void>;
  backupAndResetIndex(): Promise<string>;
  writeAsset(assetId: string, ext: LibraryAssetExt, bytes: Uint8Array): Promise<number>;
  readAsset(assetId: string, ext: LibraryAssetExt): Promise<Uint8Array | null>;
  deleteAsset(assetId: string, ext: LibraryAssetExt): Promise<void>;
  getStats(): Promise<LibraryDiskStats>;
}

export interface MemoryLibraryBackend extends LibraryStorageBackend {
  indexJson: string | null;
  corruptBackupJson: string | null;
  assets: Map<string, Uint8Array>;
}

export function createMemoryLibraryBackend(options?: {
  maxTotalBytes?: number;
  maxAssetBytes?: number;
  initialIndexJson?: string | null;
}): MemoryLibraryBackend {
  const maxTotalBytes = options?.maxTotalBytes ?? LIBRARY_LIMITS.maxTotalBytes;
  const maxAssetBytes = options?.maxAssetBytes ?? LIBRARY_LIMITS.maxAssetBytes;
  const assets = new Map<string, Uint8Array>();
  let indexJson: string | null = options?.initialIndexJson ?? null;
  let corruptBackupJson: string | null = null;

  const computeTotal = () => {
    let total = 0;
    for (const v of assets.values()) total += v.byteLength;
    return total;
  };

  const backend: MemoryLibraryBackend = {
    get indexJson() {
      return indexJson;
    },
    set indexJson(v: string | null) {
      indexJson = v;
    },
    get corruptBackupJson() {
      return corruptBackupJson;
    },
    set corruptBackupJson(v: string | null) {
      corruptBackupJson = v;
    },
    assets,
    async loadIndex() {
      return indexJson;
    },
    async saveIndex(json: string) {
      indexJson = json;
    },
    async backupAndResetIndex() {
      corruptBackupJson = indexJson;
      indexJson = JSON.stringify({
        version: LIBRARY_SCHEMA_VERSION,
        folders: [],
        items: [],
      });
      return `memory://library/index.json.corrupt-${Date.now()}`;
    },
    async writeAsset(assetId: string, ext: LibraryAssetExt, bytes: Uint8Array) {
      if (!SAFE_ASSET_ID_RE.test(assetId)) {
        throw new Error(t('Invalid library asset ID.'));
      }
      if (bytes.byteLength > maxAssetBytes) {
        throw new Error(t('Library item exceeds the per-item size limit.'));
      }
      const key = `${assetId}.${ext}`;
      const existingSize = assets.get(key)?.byteLength ?? 0;
      const nextTotal = computeTotal() - existingSize + bytes.byteLength;
      if (nextTotal > maxTotalBytes) {
        throw new Error(t('Library storage quota limit exceeded. Delete unused items to free space.'));
      }
      assets.set(key, bytes.slice());
      return nextTotal;
    },
    async readAsset(assetId: string, ext: LibraryAssetExt) {
      if (!SAFE_ASSET_ID_RE.test(assetId)) return null;
      const found = assets.get(`${assetId}.${ext}`);
      return found ? found.slice() : null;
    },
    async deleteAsset(assetId: string, ext: LibraryAssetExt) {
      assets.delete(`${assetId}.${ext}`);
    },
    async getStats() {
      return {
        totalBytes: computeTotal(),
        assetCount: assets.size,
        rootPath: 'memory://library',
      };
    },
  };
  return backend;
}

function createTauriLibraryBackend(): LibraryStorageBackend {
  return {
    loadIndex: () => libraryLoadIndex(),
    saveIndex: (json) => librarySaveIndex(json),
    backupAndResetIndex: () => libraryBackupAndResetIndex(),
    writeAsset: (assetId, ext, bytes) => libraryWriteAsset(assetId, ext, bytes),
    readAsset: (assetId, ext) => libraryReadAsset(assetId, ext),
    deleteAsset: (assetId, ext) => libraryDeleteAsset(assetId, ext),
    getStats: () => libraryGetStats(),
  };
}

let testBackendOverride: LibraryStorageBackend | null = null;
let fallbackMemoryBackend: MemoryLibraryBackend | null = null;
let tauriBackendInstance: LibraryStorageBackend | null = null;

export function setLibraryStorageBackendForTests(backend: LibraryStorageBackend | null): void {
  testBackendOverride = backend;
}

export function getLibraryStorageBackend(): LibraryStorageBackend {
  if (testBackendOverride) return testBackendOverride;
  if (isTauriDesktopRuntime()) {
    if (!tauriBackendInstance) tauriBackendInstance = createTauriLibraryBackend();
    return tauriBackendInstance;
  }
  if (!fallbackMemoryBackend) fallbackMemoryBackend = createMemoryLibraryBackend();
  return fallbackMemoryBackend;
}

export function createLibraryId(prefix: 'item' | 'fld' | 'ast'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `lib_${prefix}_${rand}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof b64 !== 'string') throw new Error(t('Invalid base64 payload.'));
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += input[i];
  }
  return out;
}

export function sanitizeLibraryName(raw: unknown, fallback = 'Untitled'): string {
  if (typeof raw !== 'string') return fallback;
  const clean = stripControlChars(raw).trim().slice(0, LIBRARY_LIMITS.maxNameLength);
  return clean || fallback;
}

export function sanitizeLibraryTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = stripControlChars(entry).trim().slice(0, LIBRARY_LIMITS.maxTagLength);
    if (!clean || FORBIDDEN_KEYS.has(clean)) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= LIBRARY_LIMITS.maxTagsPerItem) break;
  }
  return out;
}

export function sanitizeThumbnailDataUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (raw.length === 0 || raw.length > LIBRARY_LIMITS.maxThumbnailBytes) return '';
  if (!SAFE_THUMBNAIL_RE.test(raw)) return '';
  return raw;
}

/**
 * Pure binary header check for PNG, JPEG, and WebP.
 * Validates magic bytes and image dimensions BEFORE any decoder runs so decompression bombs
 * or mislabeled non-image files are rejected immediately.
 */
export function inspectImageHeader(bytes: Uint8Array): {
  mimeType: LibraryImageMime;
  width: number;
  height: number;
} {
  if (bytes.byteLength < 12) {
    throw new Error(t('File is too small to be a valid PNG, JPEG, or WebP image.'));
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    assertValidImageDimensions(width, height);
    return { mimeType: 'image/png', width, height };
  }

  // JPEG: FF D8 ... SOF marker
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > bytes.byteLength) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        assertValidImageDimensions(width, height);
        return { mimeType: 'image/jpeg', width, height };
      }
      offset += segLen;
    }
    throw new Error(t('JPEG image header is malformed or missing dimensions.'));
  }

  // WebP: RIFF .... WEBP
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X' && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      assertValidImageDimensions(width, height);
      return { mimeType: 'image/webp', width, height };
    }
    if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      assertValidImageDimensions(width, height);
      return { mimeType: 'image/webp', width, height };
    }
    if (chunk === 'VP8L' && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      assertValidImageDimensions(width, height);
      return { mimeType: 'image/webp', width, height };
    }
    throw new Error(t('WebP image header is malformed or unsupported.'));
  }

  throw new Error(t('Unsupported image format. Only PNG, JPEG, and WebP images are supported.'));
}

export function assertValidLayerRasterDimensions(
  width: number,
  height: number,
  layerName?: string
): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > LIBRARY_LIMITS.maxImageDim ||
    height > LIBRARY_LIMITS.maxImageDim ||
    width * height > LIBRARY_LIMITS.maxRasterPixels
  ) {
    if (layerName) {
      throw new Error(
        t(
          'Layer "{name}" ({w}×{h}) exceeds the library raster size limit (max {maxDim} px side, {maxMp} MP). Trim or split it before saving.',
          {
            name: layerName,
            w: width,
            h: height,
            maxDim: LIBRARY_LIMITS.maxImageDim,
            maxMp: Math.round(LIBRARY_LIMITS.maxRasterPixels / 1_000_000),
          }
        )
      );
    }
    throw new Error(
      t('Image dimensions ({w}×{h}) exceed the {max} px safety limit.', {
        w: width,
        h: height,
        max: LIBRARY_LIMITS.maxImageDim,
      })
    );
  }
}

function assertValidImageDimensions(width: number, height: number): void {
  assertValidLayerRasterDimensions(width, height);
}

function stripDangerousKeysDeep<T>(value: T, depth = 0): T {
  if (depth > 24 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeysDeep(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = stripDangerousKeysDeep(v, depth + 1);
  }
  return out as T;
}

export function safeJsonParse(text: string): unknown {
  const parsed = JSON.parse(text, (key, val) => (FORBIDDEN_KEYS.has(key) ? undefined : val));
  return stripDangerousKeysDeep(parsed);
}

/**
 * Streaming gzip decompression with a hard byte ceiling so a small gzip bomb
 * cannot exhaust memory before failing.
 */
function gunzipBounded(compressed: Uint8Array, maxBytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let streamErr: Error | null = null;

  const gunzip = new Gunzip((chunk, _final) => {
    if (exceeded) return;
    total += chunk.byteLength;
    if (total > maxBytes) {
      exceeded = true;
      return;
    }
    chunks.push(chunk.slice());
  });

  const step = 64 * 1024;
  try {
    for (let offset = 0; offset < compressed.byteLength; offset += step) {
      const end = Math.min(offset + step, compressed.byteLength);
      gunzip.push(compressed.subarray(offset, end), end >= compressed.byteLength);
      if (exceeded) {
        throw new Error(t('Imported library file exceeds the decompressed size limit.'));
      }
    }
  } catch (err) {
    streamErr = err instanceof Error ? err : new Error(String(err));
  }
  if (exceeded) {
    throw new Error(t('Imported library file exceeds the decompressed size limit.'));
  }
  if (streamErr) {
    throw streamErr;
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

/**
 * Streaming zlib decompression with a hard byte ceiling so a small zlib bomb
 * inside a template raster or mask cannot exhaust memory before failing.
 */
export function unzlibBounded(compressed: Uint8Array, maxBytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let streamErr: Error | null = null;

  const unzlib = new Unzlib((chunk, _final) => {
    if (exceeded) return;
    total += chunk.byteLength;
    if (total > maxBytes) {
      exceeded = true;
      return;
    }
    chunks.push(chunk.slice());
  });

  const step = 64 * 1024;
  try {
    for (let offset = 0; offset < compressed.byteLength; offset += step) {
      const end = Math.min(offset + step, compressed.byteLength);
      unzlib.push(compressed.subarray(offset, end), end >= compressed.byteLength);
      if (exceeded) {
        throw new Error(t('Template layer data exceeds the decompressed size limit.'));
      }
    }
  } catch (err) {
    streamErr = err instanceof Error ? err : new Error(String(err));
  }
  if (exceeded) {
    throw new Error(t('Template layer data exceeds the decompressed size limit.'));
  }
  if (streamErr) {
    throw streamErr;
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function clampFinite(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function sanitizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed) || trimmed === 'transparent') return trimmed;
  return undefined;
}

const MAX_COORD_ABS = LIBRARY_LIMITS.maxImageDim * 4;
const MAX_TOTAL_VECTOR_KNOTS = 200_000;
const MAX_COMIC_POLYGON_POINTS = 512;

function requireRecord(raw: unknown, layerName: string, fieldName: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: fieldName })
    );
  }
  return raw as Record<string, unknown>;
}

function requireFiniteNum(
  raw: unknown,
  min: number,
  max: number,
  layerName: string,
  fieldName: string
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: fieldName })
    );
  }
  return Math.max(min, Math.min(max, raw));
}

function sanitizeCurveChannel(
  raw: unknown,
  layerName: string
): [number, number][] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 64) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
    );
  }
  const out: [number, number][] = [];
  for (const pt of raw) {
    if (!Array.isArray(pt) || pt.length !== 2) {
      throw new Error(
        t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
      );
    }
    const x = requireFiniteNum(pt[0], 0, 255, layerName, 'adjustmentData');
    const y = requireFiniteNum(pt[1], 0, 255, layerName, 'adjustmentData');
    out.push([x, y]);
  }
  return out;
}

function sanitizeTriple(
  raw: unknown,
  min: number,
  max: number,
  layerName: string
): [number, number, number] {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
    );
  }
  return [
    requireFiniteNum(raw[0], min, max, layerName, 'adjustmentData'),
    requireFiniteNum(raw[1], min, max, layerName, 'adjustmentData'),
    requireFiniteNum(raw[2], min, max, layerName, 'adjustmentData'),
  ];
}

export function sanitizeAdjustmentData(raw: unknown, layerName: string): AdjustmentLayerData {
  const rec = requireRecord(raw, layerName, 'adjustmentData');
  switch (rec.type) {
    case 'curves': {
      const curves = requireRecord(rec.curves, layerName, 'adjustmentData');
      return {
        type: 'curves',
        curves: {
          rgb: sanitizeCurveChannel(curves.rgb, layerName),
          r: sanitizeCurveChannel(curves.r, layerName),
          g: sanitizeCurveChannel(curves.g, layerName),
          b: sanitizeCurveChannel(curves.b, layerName),
        },
      };
    }
    case 'gradient-map': {
      if (!Array.isArray(rec.stops) || rec.stops.length < 2 || rec.stops.length > 64) {
        throw new Error(
          t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
        );
      }
      const stops: GradientStop[] = rec.stops.map((s) => {
        const sRec = requireRecord(s, layerName, 'adjustmentData');
        const position = requireFiniteNum(sRec.position, 0, 1, layerName, 'adjustmentData');
        const color = sanitizeHexColor(sRec.color);
        if (!color || color === 'transparent') {
          throw new Error(
            t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
          );
        }
        return { position, color };
      });
      return {
        type: 'gradient-map',
        stops,
        ...(rec.interpolation === 'linear' || rec.interpolation === 'smooth'
          ? { interpolation: rec.interpolation }
          : {}),
      };
    }
    case 'levels': {
      const blackPoint = requireFiniteNum(rec.blackPoint, 0, 253, layerName, 'adjustmentData');
      const gamma = requireFiniteNum(rec.gamma, 0.1, 9.99, layerName, 'adjustmentData');
      const whitePoint = requireFiniteNum(rec.whitePoint, 2, 255, layerName, 'adjustmentData');
      const out: AdjustmentLayerData = { type: 'levels', blackPoint, gamma, whitePoint };
      if (rec.outputMin !== undefined) {
        out.outputMin = requireFiniteNum(rec.outputMin, 0, 255, layerName, 'adjustmentData');
      }
      if (rec.outputMax !== undefined) {
        out.outputMax = requireFiniteNum(rec.outputMax, 0, 255, layerName, 'adjustmentData');
      }
      if (rec.channel === 'rgb' || rec.channel === 'r' || rec.channel === 'g' || rec.channel === 'b') {
        out.channel = rec.channel;
      }
      return out;
    }
    case 'color-balance':
      return {
        type: 'color-balance',
        shadows: sanitizeTriple(rec.shadows, -100, 100, layerName),
        midtones: sanitizeTriple(rec.midtones, -100, 100, layerName),
        highlights: sanitizeTriple(rec.highlights, -100, 100, layerName),
        ...(typeof rec.preserveLuminosity === 'boolean'
          ? { preserveLuminosity: rec.preserveLuminosity }
          : {}),
      };
    case 'brightness-contrast':
      return {
        type: 'brightness-contrast',
        brightness: requireFiniteNum(rec.brightness, -100, 100, layerName, 'adjustmentData'),
        contrast: requireFiniteNum(rec.contrast, -100, 100, layerName, 'adjustmentData'),
      };
    case 'hue-saturation':
      return {
        type: 'hue-saturation',
        hue: requireFiniteNum(rec.hue, -180, 180, layerName, 'adjustmentData'),
        saturation: requireFiniteNum(rec.saturation, -100, 100, layerName, 'adjustmentData'),
        lightness: requireFiniteNum(rec.lightness, -100, 100, layerName, 'adjustmentData'),
      };
    case 'posterize':
      return {
        type: 'posterize',
        levels: Math.round(requireFiniteNum(rec.levels, 2, 255, layerName, 'adjustmentData')),
      };
    case 'invert':
      return { type: 'invert' };
    case 'threshold':
      return {
        type: 'threshold',
        threshold: Math.round(requireFiniteNum(rec.threshold, 1, 255, layerName, 'adjustmentData')),
      };
    default:
      throw new Error(
        t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'adjustmentData' })
      );
  }
}

export function sanitizeLayerStyles(raw: unknown, layerName: string): LayerStyles {
  const rec = requireRecord(raw, layerName, 'styles');
  const out: LayerStyles = {};
  if (rec.stroke !== undefined) {
    const s = requireRecord(rec.stroke, layerName, 'styles');
    const color = sanitizeHexColor(s.color);
    if (!color || color === 'transparent') {
      throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'styles' }));
    }
    const position =
      s.position === 'outside' || s.position === 'inside' || s.position === 'center'
        ? s.position
        : null;
    if (!position) {
      throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'styles' }));
    }
    out.stroke = {
      enabled: Boolean(s.enabled),
      size: requireFiniteNum(s.size, 0, 200, layerName, 'styles'),
      color,
      position,
      opacity: requireFiniteNum(s.opacity, 0, 1, layerName, 'styles'),
    };
  }
  if (rec.dropShadow !== undefined) {
    const d = requireRecord(rec.dropShadow, layerName, 'styles');
    const color = sanitizeHexColor(d.color);
    if (!color || color === 'transparent') {
      throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'styles' }));
    }
    out.dropShadow = {
      enabled: Boolean(d.enabled),
      color,
      opacity: requireFiniteNum(d.opacity, 0, 1, layerName, 'styles'),
      angle: requireFiniteNum(d.angle, -360, 360, layerName, 'styles'),
      distance: requireFiniteNum(d.distance, 0, 500, layerName, 'styles'),
      blur: requireFiniteNum(d.blur, 0, 200, layerName, 'styles'),
      spread: requireFiniteNum(d.spread, 0, 200, layerName, 'styles'),
    };
  }
  if (rec.outerGlow !== undefined) {
    const g = requireRecord(rec.outerGlow, layerName, 'styles');
    const color = sanitizeHexColor(g.color);
    if (!color || color === 'transparent') {
      throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'styles' }));
    }
    out.outerGlow = {
      enabled: Boolean(g.enabled),
      color,
      opacity: requireFiniteNum(g.opacity, 0, 1, layerName, 'styles'),
      blur: requireFiniteNum(g.blur, 0, 200, layerName, 'styles'),
      spread: requireFiniteNum(g.spread, 0, 200, layerName, 'styles'),
    };
  }
  return out;
}

export function sanitizeTextLayerData(raw: unknown, layerName: string): TextLayerData {
  const rec = requireRecord(raw, layerName, 'textData');
  if (typeof rec.text !== 'string' || rec.text.length > 50_000) {
    throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'textData' }));
  }
  if (typeof rec.fontFamily !== 'string' || !rec.fontFamily.trim() || rec.fontFamily.length > 200) {
    throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'textData' }));
  }
  const color = sanitizeHexColor(rec.color);
  const outlineColor = sanitizeHexColor(rec.outlineColor ?? '#ffffff') ?? '#ffffff';
  if (!color || color === 'transparent') {
    throw new Error(t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'textData' }));
  }
  const align =
    rec.align === 'left' || rec.align === 'center' || rec.align === 'right' ? rec.align : 'left';
  const out: TextLayerData = {
    text: rec.text,
    fontFamily: stripControlChars(rec.fontFamily).trim().slice(0, 200) || 'sans-serif',
    fontSize: requireFiniteNum(rec.fontSize, 4, 2000, layerName, 'textData'),
    bold: Boolean(rec.bold),
    italic: Boolean(rec.italic),
    align,
    outline: Boolean(rec.outline),
    outlineColor: outlineColor === 'transparent' ? '#ffffff' : outlineColor,
    outlineWidth: clampFinite(rec.outlineWidth, 0, 200, 0),
    color,
    x: requireFiniteNum(rec.x, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'textData'),
    y: requireFiniteNum(rec.y, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'textData'),
  };
  if (typeof rec.underline === 'boolean') out.underline = rec.underline;
  if (rec.lineSpacing !== undefined) {
    out.lineSpacing = requireFiniteNum(rec.lineSpacing, 0.5, 5, layerName, 'textData');
  }
  if (rec.letterSpacing !== undefined) {
    out.letterSpacing = requireFiniteNum(rec.letterSpacing, -200, 500, layerName, 'textData');
  }
  if (rec.writingMode === 'horizontal-tb' || rec.writingMode === 'vertical-rl') {
    out.writingMode = rec.writingMode;
  }
  if (rec.opacity !== undefined) {
    out.opacity = requireFiniteNum(rec.opacity, 0.05, 1, layerName, 'textData');
  }
  if (rec.maxWidth === null) {
    out.maxWidth = null;
  } else if (rec.maxWidth !== undefined) {
    out.maxWidth = requireFiniteNum(rec.maxWidth, 10, LIBRARY_LIMITS.maxImageDim, layerName, 'textData');
  }
  return out;
}

function sanitizePoint2D(raw: unknown, layerName: string, fieldName: string): Point2D {
  const rec = requireRecord(raw, layerName, fieldName);
  return {
    x: requireFiniteNum(rec.x, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, fieldName),
    y: requireFiniteNum(rec.y, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, fieldName),
  };
}

function sanitizeVectorKnotList(
  raw: unknown,
  layerName: string,
  budget: { remaining: number }
): VectorKnot[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'vectorStrokes' })
    );
  }
  if (raw.length > budget.remaining) {
    throw new Error(
      t('Layer "{name}" has too many vector points to import safely.', { name: layerName })
    );
  }
  budget.remaining -= raw.length;
  const out: VectorKnot[] = [];
  for (const item of raw) {
    const k = requireRecord(item, layerName, 'vectorStrokes');
    const knot: VectorKnot = {
      x: requireFiniteNum(k.x, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
      y: requireFiniteNum(k.y, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
      pressure: clampFinite(k.pressure, 0, 1, 1),
      width: requireFiniteNum(k.width, 0.05, 2000, layerName, 'vectorStrokes'),
      timestamp: typeof k.timestamp === 'number' && Number.isFinite(k.timestamp) ? k.timestamp : 0,
    };
    if (typeof k.angle === 'number' && Number.isFinite(k.angle)) knot.angle = k.angle;
    if (k.handleIn === null) knot.handleIn = null;
    else if (k.handleIn !== undefined) knot.handleIn = sanitizePoint2D(k.handleIn, layerName, 'vectorStrokes');
    if (k.handleOut === null) knot.handleOut = null;
    else if (k.handleOut !== undefined) knot.handleOut = sanitizePoint2D(k.handleOut, layerName, 'vectorStrokes');
    if (k.handleType === 'corner' || k.handleType === 'smooth' || k.handleType === 'symmetric') {
      knot.handleType = k.handleType as BezierHandleType;
    }
    out.push(knot);
  }
  return out;
}

export function sanitizeVectorStrokes(raw: unknown, layerName: string): VectorStroke[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'vectorStrokes' })
    );
  }
  if (raw.length > LIBRARY_VECTOR_MAX_STROKES) {
    throw new Error(
      t(
        'Layer "{name}" has {count} vector strokes (limit {max}). Split it across layers before saving.',
        { name: layerName, count: raw.length, max: LIBRARY_VECTOR_MAX_STROKES }
      )
    );
  }
  const budget = { remaining: MAX_TOTAL_VECTOR_KNOTS };
  const out: VectorStroke[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = requireRecord(raw[i], layerName, 'vectorStrokes');
    const tool =
      s.tool === 'brush' || s.tool === 'pencil' || s.tool === 'eraser' || s.tool === 'pen'
        ? s.tool
        : 'pen';
    const color = sanitizeHexColor(s.color);
    if (!color) {
      throw new Error(
        t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'vectorStrokes' })
      );
    }
    const knots = sanitizeVectorKnotList(s.knots, layerName, budget);
    const bRec = requireRecord(s.bounds, layerName, 'vectorStrokes');
    const bounds = {
      minX: requireFiniteNum(bRec.minX, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
      minY: requireFiniteNum(bRec.minY, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
      maxX: requireFiniteNum(bRec.maxX, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
      maxY: requireFiniteNum(bRec.maxY, -MAX_COORD_ABS, MAX_COORD_ABS, layerName, 'vectorStrokes'),
    };
    const stroke: VectorStroke = {
      id: typeof s.id === 'string' && s.id.trim() ? stripControlChars(s.id).slice(0, 96) : `vs_${i}`,
      layerId:
        typeof s.layerId === 'string' && s.layerId.trim()
          ? stripControlChars(s.layerId).slice(0, 96)
          : '',
      tool,
      knots,
      color,
      baseWidth: requireFiniteNum(s.baseWidth, 0.05, 2000, layerName, 'vectorStrokes'),
      opacity: requireFiniteNum(s.opacity, 0, 1, layerName, 'vectorStrokes'),
      bounds,
    };
    if (s.curveType === 'catmull-rom' || s.curveType === 'bezier') stroke.curveType = s.curveType;
    if (typeof s.closed === 'boolean') stroke.closed = s.closed;
    if (s.fillColor === null) stroke.fillColor = null;
    else if (s.fillColor !== undefined) {
      const fc = sanitizeHexColor(s.fillColor);
      if (!fc) {
        throw new Error(
          t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'vectorStrokes' })
        );
      }
      stroke.fillColor = fc;
    }
    if (typeof s.deleted === 'boolean') stroke.deleted = s.deleted;
    if (s.fillRule === 'nonzero' || s.fillRule === 'evenodd') stroke.fillRule = s.fillRule;
    if (s.hardness !== undefined) {
      stroke.hardness = requireFiniteNum(s.hardness, 0, 1, layerName, 'vectorStrokes');
    }
    if (typeof s.name === 'string') stroke.name = sanitizeLibraryName(s.name, 'Shape');
    if (s.contours !== undefined) {
      if (!Array.isArray(s.contours) || s.contours.length > 512) {
        throw new Error(
          t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'vectorStrokes' })
        );
      }
      stroke.contours = s.contours.map((c) => {
        const cRec = requireRecord(c, layerName, 'vectorStrokes');
        return {
          knots: sanitizeVectorKnotList(cRec.knots, layerName, budget),
          ...(typeof cRec.closed === 'boolean' ? { closed: cRec.closed } : {}),
        };
      });
    }
    out.push(stroke);
  }
  return out;
}

export function sanitizeComicFrames(raw: unknown, layerName: string): ComicFrame[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'comicFrames' })
    );
  }
  if (raw.length > LIBRARY_MAX_COMIC_FRAMES) {
    throw new Error(
      t(
        'Layer "{name}" has {count} comic frames (limit {max}). Split it across layers before saving.',
        { name: layerName, count: raw.length, max: LIBRARY_MAX_COMIC_FRAMES }
      )
    );
  }
  const out: ComicFrame[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = requireRecord(raw[i], layerName, 'comicFrames');
    if (!Array.isArray(f.polygon) || f.polygon.length < 3 || f.polygon.length > MAX_COMIC_POLYGON_POINTS) {
      throw new Error(
        t('Layer "{name}" has invalid {field} data.', { name: layerName, field: 'comicFrames' })
      );
    }
    const polygon = f.polygon.map((pt) => sanitizePoint2D(pt, layerName, 'comicFrames'));
    const frame: ComicFrame = {
      id: typeof f.id === 'string' && f.id.trim() ? stripControlChars(f.id).slice(0, 96) : `cf_${i}`,
      layerId:
        typeof f.layerId === 'string' && f.layerId.trim()
          ? stripControlChars(f.layerId).slice(0, 96)
          : '',
      polygon,
      borderWidth: requireFiniteNum(f.borderWidth, 0, 200, layerName, 'comicFrames'),
      gutterVertical: clampFinite(f.gutterVertical, 0, 500, 0),
      gutterHorizontal: clampFinite(f.gutterHorizontal, 0, 500, 0),
      clipChildren: Boolean(f.clipChildren),
    };
    if (typeof f.fillBackground === 'boolean') frame.fillBackground = f.fillBackground;
    if (f.fillColor !== undefined) {
      const fc = sanitizeHexColor(f.fillColor);
      if (fc) frame.fillColor = fc;
    }
    if (f.strokeColor !== undefined) {
      const sc = sanitizeHexColor(f.strokeColor);
      if (sc) frame.strokeColor = sc;
    }
    out.push(frame);
  }
  return out;
}

export function sanitizeTemplateLayerMeta(raw: unknown): LibrarySerializedLayerMeta {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const type: LayerType = VALID_LAYER_TYPES.has(rec.type as LayerType)
    ? (rec.type as LayerType)
    : 'raster';
  const blendMode: BlendMode = VALID_BLEND_MODES.has(rec.blendMode as BlendMode)
    ? (rec.blendMode as BlendMode)
    : type === 'folder' || type === 'frame-folder'
      ? 'pass-through'
      : 'normal';

  const out: LibrarySerializedLayerMeta = {
    name: sanitizeLibraryName(rec.name, 'Layer'),
    type,
    visible: rec.visible !== false,
    opacity: clampFinite(rec.opacity, 0, 1, 1),
    blendMode,
    locked: Boolean(rec.locked),
  };

  if (rec.alphaLocked === true) out.alphaLocked = true;
  if (rec.clipped === true) out.clipped = true;
  if (rec.collapsed === true) out.collapsed = true;
  if (rec.isReference === true) out.isReference = true;
  if (rec.isPicture === true) out.isPicture = true;
  if (VALID_COLOR_LABELS.has(rec.colorLabel as LayerColorLabel)) {
    out.colorLabel = rec.colorLabel as LayerColorLabel;
  }
  const bg = sanitizeHexColor(rec.backgroundColor);
  if (bg) out.backgroundColor = bg;

  // Screentone settings
  if (typeof rec.isToneLayer === 'boolean') out.isToneLayer = rec.isToneLayer;
  if (typeof rec.toneEnabled === 'boolean') out.toneEnabled = rec.toneEnabled;
  if (typeof rec.toneFrequency === 'number') out.toneFrequency = clampFinite(rec.toneFrequency, 5, 200, 60);
  if (typeof rec.toneAngle === 'number') out.toneAngle = clampFinite(rec.toneAngle, -360, 360, 45);
  if (VALID_TONE_SHAPES.has(rec.toneDotShape as ToneDotShape)) {
    out.toneDotShape = rec.toneDotShape as ToneDotShape;
  }
  if (typeof rec.toneDensity === 'number') out.toneDensity = clampFinite(rec.toneDensity, 1, 100, 40);
  if (rec.toneDensityType === 'specified' || rec.toneDensityType === 'image') {
    out.toneDensityType = rec.toneDensityType;
  }
  if (typeof rec.toneNoiseSize === 'number') out.toneNoiseSize = clampFinite(rec.toneNoiseSize, 0.5, 32, 2);
  if (typeof rec.toneNoiseFactor === 'number') out.toneNoiseFactor = clampFinite(rec.toneNoiseFactor, 0, 100, 30);
  if (typeof rec.toneOffsetX === 'number') {
    out.toneOffsetX = clampFinite(rec.toneOffsetX, -LIBRARY_LIMITS.maxImageDim, LIBRARY_LIMITS.maxImageDim, 0);
  }
  if (typeof rec.toneOffsetY === 'number') {
    out.toneOffsetY = clampFinite(rec.toneOffsetY, -LIBRARY_LIMITS.maxImageDim, LIBRARY_LIMITS.maxImageDim, 0);
  }
  if (typeof rec.toneTextureId === 'string' && SAFE_TONE_TEX_RE.test(rec.toneTextureId)) {
    out.toneTextureId = rec.toneTextureId;
  }
  if (typeof rec.toneTextureScale === 'number') out.toneTextureScale = clampFinite(rec.toneTextureScale, 10, 800, 100);
  if (typeof rec.toneTextureMix === 'number') out.toneTextureMix = clampFinite(rec.toneTextureMix, 0, 100, 0);
  if (typeof rec.toneTextureInvert === 'boolean') out.toneTextureInvert = rec.toneTextureInvert;
  if (typeof rec.toneReflectOpacity === 'boolean') out.toneReflectOpacity = rec.toneReflectOpacity;

  // Layer color tint
  if (typeof rec.layerColorEnabled === 'boolean') out.layerColorEnabled = rec.layerColorEnabled;
  const lc = sanitizeHexColor(rec.layerColor);
  if (lc) out.layerColor = lc;
  const lsc = sanitizeHexColor(rec.layerSubColor);
  if (lsc) out.layerSubColor = lsc;

  // Expression color
  if (VALID_EXPRESSION_COLORS.has(rec.expressionColor as ExpressionColor)) {
    out.expressionColor = rec.expressionColor as ExpressionColor;
  }
  if (typeof rec.monoThreshold === 'number') out.monoThreshold = Math.round(clampFinite(rec.monoThreshold, 1, 255, 128));
  if (typeof rec.monoExpressBlack === 'boolean') out.monoExpressBlack = rec.monoExpressBlack;
  if (typeof rec.monoExpressWhite === 'boolean') out.monoExpressWhite = rec.monoExpressWhite;

  // Non-destructive mask metadata
  if (rec.hasMask === true) out.hasMask = true;
  if (typeof rec.maskEnabled === 'boolean') out.maskEnabled = rec.maskEnabled;
  if (typeof rec.maskLinked === 'boolean') out.maskLinked = rec.maskLinked;

  // Strictly validate non-destructive adjustment / styles / vector / frame / text data
  if (rec.adjustmentData !== undefined) {
    out.adjustmentData = sanitizeAdjustmentData(rec.adjustmentData, out.name);
  }
  if (rec.styles !== undefined) {
    out.styles = sanitizeLayerStyles(rec.styles, out.name);
  }
  if (rec.vectorStrokes !== undefined) {
    out.vectorStrokes = sanitizeVectorStrokes(rec.vectorStrokes, out.name);
  }
  if (rec.comicFrames !== undefined) {
    out.comicFrames = sanitizeComicFrames(rec.comicFrames, out.name);
  }
  if (rec.textData !== undefined) {
    out.textData = sanitizeTextLayerData(rec.textData, out.name);
  }

  return out;
}

function sanitizeRasterData(raw: unknown, layerName: string): LibraryTemplateRasterData | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const width = Math.floor(Number(rec.width));
  const height = Math.floor(Number(rec.height));
  const x = Math.round(Number(rec.x ?? 0));
  const y = Math.round(Number(rec.y ?? 0));
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    Math.abs(x) > MAX_COORD_ABS ||
    Math.abs(y) > MAX_COORD_ABS ||
    typeof rec.rgbaZlibBase64 !== 'string'
  ) {
    throw new Error(t('Layer "{name}" has invalid raster coordinates or data.', { name: layerName }));
  }
  assertValidLayerRasterDimensions(width, height, layerName);
  const expectedLen = width * height * 4;
  if (expectedLen > LIBRARY_LIMITS.maxRasterUncompressedBytes) {
    throw new Error(t('Layer "{name}" pixels exceed the library size limit.', { name: layerName }));
  }
  const compressed = base64ToBytes(rec.rgbaZlibBase64);
  const decoded = unzlibBounded(compressed, expectedLen);
  if (decoded.byteLength !== expectedLen) {
    throw new Error(
      t('Layer "{name}" pixel byte length does not match its dimensions.', { name: layerName })
    );
  }
  return { x, y, width, height, rgbaZlibBase64: rec.rgbaZlibBase64 };
}

function sanitizeMaskData(raw: unknown, layerName: string): LibraryTemplateMaskData | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const width = Math.floor(Number(rec.width));
  const height = Math.floor(Number(rec.height));
  const defaultColor = Math.round(clampFinite(rec.defaultColor, 0, 255, 255));
  if (typeof rec.maskZlibBase64 !== 'string') {
    throw new Error(t('Layer "{name}" has invalid mask data.', { name: layerName }));
  }
  assertValidLayerRasterDimensions(width, height, layerName);
  const expectedLen = width * height;
  if (expectedLen > LIBRARY_LIMITS.maxMaskUncompressedBytes) {
    throw new Error(t('Layer "{name}" mask exceeds the library size limit.', { name: layerName }));
  }
  const compressed = base64ToBytes(rec.maskZlibBase64);
  const decoded = unzlibBounded(compressed, expectedLen);
  if (decoded.byteLength !== expectedLen) {
    throw new Error(
      t('Layer "{name}" mask byte length does not match its dimensions.', { name: layerName })
    );
  }
  return { width, height, defaultColor, maskZlibBase64: rec.maskZlibBase64 };
}

/** Breaks any parent cycles or dangling parentLocalId references so layer trees stay acyclic. */
function breakParentCycles(layers: LibraryTemplateLayerPayload[]): void {
  const byId = new Map<string, LibraryTemplateLayerPayload>();
  for (const l of layers) byId.set(l.localId, l);

  for (const layer of layers) {
    if (layer.parentLocalId !== null && !byId.has(layer.parentLocalId)) {
      layer.parentLocalId = null;
      continue;
    }
    const visited = new Set<string>([layer.localId]);
    let cur = layer.parentLocalId;
    while (cur !== null) {
      if (visited.has(cur)) {
        layer.parentLocalId = null;
        break;
      }
      visited.add(cur);
      cur = byId.get(cur)?.parentLocalId ?? null;
    }
  }
}

export function sanitizeLayerTemplatePayload(raw: unknown): LibraryLayerTemplatePayload {
  if (!raw || typeof raw !== 'object') {
    throw new Error(t('Layer template payload is missing or invalid.'));
  }
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== 'layer-template') {
    throw new Error(t('Invalid layer template payload kind.'));
  }
  if (rec.version !== LIBRARY_SCHEMA_VERSION) {
    throw new Error(
      t('Unsupported layer template version ({version}).', { version: String(rec.version) })
    );
  }
  if (!Array.isArray(rec.layers) || rec.layers.length === 0) {
    throw new Error(t('Layer template contains no layers.'));
  }
  if (rec.layers.length > LIBRARY_LIMITS.maxTemplateLayers) {
    throw new Error(
      t('Layer template exceeds the {max}-layer limit.', { max: LIBRARY_LIMITS.maxTemplateLayers })
    );
  }
  const sourceWidth = Math.round(clampFinite(rec.sourceWidth, 1, LIBRARY_LIMITS.maxImageDim, 1440));
  const sourceHeight = Math.round(clampFinite(rec.sourceHeight, 1, LIBRARY_LIMITS.maxImageDim, 900));

  const seenIds = new Set<string>();
  const layers: LibraryTemplateLayerPayload[] = [];
  for (let i = 0; i < rec.layers.length; i++) {
    const entry = rec.layers[i];
    if (!entry || typeof entry !== 'object') continue;
    const eRec = entry as Record<string, unknown>;
    const rawLocalId = typeof eRec.localId === 'string' && eRec.localId.trim() ? eRec.localId.trim().slice(0, 64) : `l_${i}`;
    const localId = seenIds.has(rawLocalId) ? `${rawLocalId}_${i}` : rawLocalId;
    seenIds.add(localId);
    const parentLocalId =
      typeof eRec.parentLocalId === 'string' && eRec.parentLocalId.trim()
        ? eRec.parentLocalId.trim().slice(0, 64)
        : null;
    const meta = sanitizeTemplateLayerMeta(eRec.meta);
    const raster = sanitizeRasterData(eRec.raster, meta.name);
    const mask = sanitizeMaskData(eRec.mask, meta.name);
    if (mask) meta.hasMask = true;
    layers.push({ localId, parentLocalId, meta, ...(raster ? { raster } : {}), ...(mask ? { mask } : {}) });
  }
  if (layers.length === 0) {
    throw new Error(t('Layer template contains no valid layers.'));
  }
  breakParentCycles(layers);
  return {
    kind: 'layer-template',
    version: LIBRARY_SCHEMA_VERSION,
    sourceWidth,
    sourceHeight,
    layers,
  };
}

export function sanitizeBrushTipLink(raw: unknown): LibraryBrushTipLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.source !== 'builtin' && rec.source !== 'user') return null;
  if (typeof rec.tipId !== 'string') return null;
  const tipId = stripControlChars(rec.tipId).trim().slice(0, 96);
  if (!tipId || tipId.includes('..') || tipId.includes('/') || tipId.includes('\\')) return null;
  return { source: rec.source, tipId };
}

export function sanitizeLibraryIndex(raw: unknown): LibraryIndexFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LibraryLoadError(
      'corrupt',
      t('The library index file is damaged and could not be read. Your existing files were left untouched.')
    );
  }
  const rec = raw as Record<string, unknown>;
  if (rec.version !== undefined && rec.version !== LIBRARY_SCHEMA_VERSION) {
    throw new LibraryLoadError(
      'unsupported-version',
      t(
        'This library was saved by a newer version of Aniframe (format v{version}). Update Aniframe to open it; your files were left untouched.',
        { version: String(rec.version) }
      )
    );
  }
  if (rec.folders !== undefined && !Array.isArray(rec.folders)) {
    throw new LibraryLoadError(
      'corrupt',
      t('The library index file is damaged and could not be read. Your existing files were left untouched.')
    );
  }
  if (rec.items !== undefined && !Array.isArray(rec.items)) {
    throw new LibraryLoadError(
      'corrupt',
      t('The library index file is damaged and could not be read. Your existing files were left untouched.')
    );
  }

  const folders: LibraryFolder[] = [];
  const folderIds = new Set<string>();
  if (Array.isArray(rec.folders)) {
    for (const f of rec.folders) {
      if (!f || typeof f !== 'object') continue;
      const fRec = f as Record<string, unknown>;
      const id = typeof fRec.id === 'string' && SAFE_ASSET_ID_RE.test(fRec.id) ? fRec.id : createLibraryId('fld');
      if (folderIds.has(id)) continue;
      folderIds.add(id);
      const now = Date.now();
      folders.push({
        id,
        name: sanitizeLibraryName(fRec.name, 'Folder'),
        createdAt: typeof fRec.createdAt === 'number' && Number.isFinite(fRec.createdAt) ? fRec.createdAt : now,
        updatedAt: typeof fRec.updatedAt === 'number' && Number.isFinite(fRec.updatedAt) ? fRec.updatedAt : now,
      });
      if (folders.length >= LIBRARY_LIMITS.maxFolders) break;
    }
  }

  const items: LibraryItemMeta[] = [];
  const itemIds = new Set<string>();
  if (Array.isArray(rec.items)) {
    for (const it of rec.items) {
      if (!it || typeof it !== 'object') continue;
      const iRec = it as Record<string, unknown>;
      if (!VALID_ITEM_KINDS.has(iRec.kind as LibraryItemKind)) continue;
      const kind = iRec.kind as LibraryItemKind;
      const id = typeof iRec.id === 'string' && SAFE_ASSET_ID_RE.test(iRec.id) ? iRec.id : createLibraryId('item');
      if (itemIds.has(id)) continue;
      itemIds.add(id);

      const folderId =
        typeof iRec.folderId === 'string' && folderIds.has(iRec.folderId) ? iRec.folderId : null;
      const now = Date.now();
      const base: LibraryItemMeta = {
        id,
        kind,
        name: sanitizeLibraryName(iRec.name, 'Untitled'),
        folderId,
        tags: sanitizeLibraryTags(iRec.tags),
        favourite: Boolean(iRec.favourite),
        thumbnailDataUrl: kind === 'brush-tip' ? '' : sanitizeThumbnailDataUrl(iRec.thumbnailDataUrl),
        createdAt: typeof iRec.createdAt === 'number' && Number.isFinite(iRec.createdAt) ? iRec.createdAt : now,
        updatedAt: typeof iRec.updatedAt === 'number' && Number.isFinite(iRec.updatedAt) ? iRec.updatedAt : now,
        byteSize: kind === 'brush-tip' ? 0 : Math.max(0, Math.floor(Number(iRec.byteSize) || 0)),
      };

      if (kind === 'brush-tip') {
        const tipLink = sanitizeBrushTipLink(iRec.tipLink);
        if (!tipLink) continue;
        base.tipLink = tipLink;
      } else {
        const assetId = typeof iRec.assetId === 'string' && SAFE_ASSET_ID_RE.test(iRec.assetId) ? iRec.assetId : null;
        if (!assetId) continue;
        base.assetId = assetId;
        base.assetExt = kind === 'layer-template' ? 'json' : 'bin';
        if (kind === 'layer-template') {
          base.layerCount = Math.max(1, Math.floor(Number(iRec.layerCount) || 1));
          base.sourceWidth = Math.round(clampFinite(iRec.sourceWidth, 1, LIBRARY_LIMITS.maxImageDim, 1440));
          base.sourceHeight = Math.round(clampFinite(iRec.sourceHeight, 1, LIBRARY_LIMITS.maxImageDim, 900));
          if (iRec.containsPicture === true) base.containsPicture = true;
        } else if (kind === 'image') {
          base.width = Math.round(clampFinite(iRec.width, 1, LIBRARY_LIMITS.maxImageDim, 1));
          base.height = Math.round(clampFinite(iRec.height, 1, LIBRARY_LIMITS.maxImageDim, 1));
          base.mimeType =
            iRec.mimeType === 'image/jpeg' || iRec.mimeType === 'image/webp' ? iRec.mimeType : 'image/png';
          if (typeof iRec.seamless === 'boolean') base.seamless = iRec.seamless;
        }
      }
      items.push(base);
      if (items.length >= LIBRARY_LIMITS.maxItems) break;
    }
  }

  return { version: LIBRARY_SCHEMA_VERSION, folders, items };
}

export async function loadLibraryIndexFromBackend(
  backend: LibraryStorageBackend = getLibraryStorageBackend()
): Promise<LibraryIndexFile> {
  let raw: string | null;
  try {
    raw = await backend.loadIndex();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isDamaged = /damaged|corrupt|json|parse/i.test(msg);
    throw new LibraryLoadError(
      isDamaged ? 'corrupt' : 'io',
      isDamaged
        ? t('The library index file is damaged and could not be read. Your existing files were left untouched.')
        : msg || t('Could not read the library folder. Your existing files were left untouched.')
    );
  }
  if (raw === null) {
    return { version: LIBRARY_SCHEMA_VERSION, folders: [], items: [] };
  }
  if (!raw.trim()) {
    throw new LibraryLoadError(
      'corrupt',
      t('The library index file is damaged and could not be read. Your existing files were left untouched.')
    );
  }
  let parsed: unknown;
  try {
    parsed = safeJsonParse(raw);
  } catch {
    throw new LibraryLoadError(
      'corrupt',
      t('The library index file is damaged and could not be read. Your existing files were left untouched.')
    );
  }
  return sanitizeLibraryIndex(parsed);
}

export async function saveLibraryIndexToBackend(
  index: LibraryIndexFile,
  backend: LibraryStorageBackend = getLibraryStorageBackend()
): Promise<void> {
  const clean: LibraryIndexFile = {
    version: LIBRARY_SCHEMA_VERSION,
    folders: index.folders,
    items: index.items,
  };
  await backend.saveIndex(JSON.stringify(clean));
}

export interface ParsedLibraryBundle {
  folders: LibraryFolder[];
  entries: Array<{
    meta: LibraryItemMeta;
    payloadBytes: Uint8Array | null;
  }>;
  warnings: string[];
}

/**
 * Exports one item or a set of items (with their referenced folders) into a compressed `.inklib` bundle.
 * Brush-tip items export ONLY their tip link (never copied pixel data).
 * Checks import limits (item count and uncompressed bundle size) and reports any missing asset files by name.
 */
export async function exportLibraryBundle(
  items: readonly LibraryItemMeta[],
  folders: readonly LibraryFolder[],
  readAsset: (assetId: string, ext: LibraryAssetExt) => Promise<Uint8Array | null>
): Promise<Uint8Array> {
  if (items.length === 0) {
    throw new Error(t('Select at least one library item to export.'));
  }
  if (items.length > LIBRARY_LIMITS.maxImportItems) {
    throw new Error(
      t(
        'Cannot export {count} items at once (limit {max}). Filter by folder or tag to export smaller sets.',
        { count: items.length, max: LIBRARY_LIMITS.maxImportItems }
      )
    );
  }
  const referencedFolderIds = new Set(items.map((i) => i.folderId).filter((id): id is string => Boolean(id)));
  const exportedFolders = folders.filter((f) => referencedFolderIds.has(f.id));

  const exportedItems: Array<Record<string, unknown>> = [];
  const missingNames: string[] = [];
  let runningEstimate = 256;

  for (const item of items) {
    if (item.kind === 'brush-tip') {
      exportedItems.push({ meta: item });
      continue;
    }
    if (!item.assetId || !item.assetExt) {
      missingNames.push(item.name);
      continue;
    }
    const assetBytes = await readAsset(item.assetId, item.assetExt);
    if (!assetBytes) {
      missingNames.push(item.name);
      continue;
    }
    // Base64 expands binary images by ~4/3; reject early before building an oversized envelope
    runningEstimate += item.kind === 'image' ? Math.ceil((assetBytes.byteLength * 4) / 3) : assetBytes.byteLength;
    if (runningEstimate > LIBRARY_LIMITS.maxImportFileBytes) {
      const limitMb = Math.round(LIBRARY_LIMITS.maxImportFileBytes / (1024 * 1024));
      throw new Error(
        t('Export exceeds the {max} MB bundle limit. Export fewer items at once.', { max: limitMb })
      );
    }
    if (item.kind === 'layer-template') {
      const payload = safeJsonParse(new TextDecoder().decode(assetBytes));
      exportedItems.push({ meta: item, payload });
    } else {
      exportedItems.push({ meta: item, imageBase64: bytesToBase64(assetBytes) });
    }
  }

  if (missingNames.length > 0) {
    throw new Error(
      t('Could not export because data files are missing for: {names}. Nothing was exported.', {
        names: missingNames.join(', '),
      })
    );
  }

  const envelope = {
    format: LIBRARY_BUNDLE_FORMAT,
    version: LIBRARY_SCHEMA_VERSION,
    exportedAt: Date.now(),
    folders: exportedFolders,
    items: exportedItems,
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(envelope));
  if (jsonBytes.byteLength > LIBRARY_LIMITS.maxImportFileBytes) {
    const limitMb = Math.round(LIBRARY_LIMITS.maxImportFileBytes / (1024 * 1024));
    throw new Error(
      t('Export exceeds the {max} MB bundle limit. Export fewer items at once.', { max: limitMb })
    );
  }
  const gzipped = gzipSync(jsonBytes, { level: 6 });
  if (gzipped.byteLength > LIBRARY_LIMITS.maxImportFileBytes) {
    const limitMb = Math.round(LIBRARY_LIMITS.maxImportFileBytes / (1024 * 1024));
    throw new Error(
      t('Export exceeds the {max} MB bundle limit. Export fewer items at once.', { max: limitMb })
    );
  }
  return gzipped;
}

/**
 * Parses and strictly validates an untrusted `.inklib` (gzipped or plain JSON) file.
 * - Rejects oversized raw or decompressed payloads (defends against zip bombs)
 * - Strips `__proto__` / `constructor` / `prototype` (defends against prototype pollution)
 * - Regenerates all item, asset, and folder IDs (defends against path traversal / overwrite)
 * - Rejects non-raster / SVG thumbnails, invalid image magic/dimensions, and cyclic layer trees
 */
export function parseUntrustedLibraryBundle(rawBytes: Uint8Array): ParsedLibraryBundle {
  if (rawBytes.byteLength === 0) {
    throw new Error(t('The library file is empty. Nothing was changed.'));
  }
  if (rawBytes.byteLength > LIBRARY_LIMITS.maxImportFileBytes) {
    throw new Error(t('The library file exceeds the 64 MB import limit. Nothing was changed.'));
  }

  const isGzip = rawBytes.byteLength >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
  const jsonBytes = isGzip
    ? gunzipBounded(rawBytes, LIBRARY_LIMITS.maxImportFileBytes)
    : rawBytes;

  let parsed: unknown;
  try {
    parsed = safeJsonParse(new TextDecoder('utf-8', { fatal: false }).decode(jsonBytes));
  } catch {
    throw new Error(
      t('Could not read this library file (corrupted or unsupported format). Nothing was changed.')
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(t('Invalid library bundle structure. Nothing was changed.'));
  }
  const env = parsed as Record<string, unknown>;
  if (env.format !== LIBRARY_BUNDLE_FORMAT) {
    throw new Error(t('This file is not an Aniframe library bundle (.inklib). Nothing was changed.'));
  }
  if (env.version !== LIBRARY_SCHEMA_VERSION) {
    throw new Error(
      t(
        'Unsupported library bundle version ({version}). Update Aniframe to import it. Nothing was changed.',
        { version: String(env.version) }
      )
    );
  }
  if (!Array.isArray(env.items) || env.items.length === 0) {
    throw new Error(t('This library bundle contains no items. Nothing was changed.'));
  }
  if (env.items.length > LIBRARY_LIMITS.maxImportItems) {
    throw new Error(
      t('This bundle contains more than {max} items. Split it into smaller sets. Nothing was changed.', {
        max: LIBRARY_LIMITS.maxImportItems,
      })
    );
  }

  const warnings: string[] = [];
  const now = Date.now();
  const folderIdMap = new Map<string, string>();
  const folders: LibraryFolder[] = [];
  if (Array.isArray(env.folders)) {
    for (const f of env.folders) {
      if (!f || typeof f !== 'object') continue;
      const fRec = f as Record<string, unknown>;
      const rawId = typeof fRec.id === 'string' ? fRec.id : '';
      const freshId = createLibraryId('fld');
      if (rawId) folderIdMap.set(rawId, freshId);
      folders.push({
        id: freshId,
        name: sanitizeLibraryName(fRec.name, 'Imported Folder'),
        createdAt: now,
        updatedAt: now,
      });
      if (folders.length >= LIBRARY_LIMITS.maxFolders) break;
    }
  }

  const entries: ParsedLibraryBundle['entries'] = [];
  for (let i = 0; i < env.items.length; i++) {
    const rawEntry = env.items[i];
    if (!rawEntry || typeof rawEntry !== 'object') {
      warnings.push(t('Skipped malformed item #{index}.', { index: i + 1 }));
      continue;
    }
    const eRec = rawEntry as Record<string, unknown>;
    const mRec = eRec.meta && typeof eRec.meta === 'object' ? (eRec.meta as Record<string, unknown>) : null;
    if (!mRec || !VALID_ITEM_KINDS.has(mRec.kind as LibraryItemKind)) {
      warnings.push(t('Skipped item #{index} with unsupported type.', { index: i + 1 }));
      continue;
    }

    const kind = mRec.kind as LibraryItemKind;
    const freshId = createLibraryId('item');
    const mappedFolderId =
      typeof mRec.folderId === 'string' ? (folderIdMap.get(mRec.folderId) ?? null) : null;
    const name = sanitizeLibraryName(mRec.name, 'Imported Item');
    const tags = sanitizeLibraryTags(mRec.tags);
    const favourite = Boolean(mRec.favourite);
    const thumbnailDataUrl = kind === 'brush-tip' ? '' : sanitizeThumbnailDataUrl(mRec.thumbnailDataUrl);

    try {
      if (kind === 'brush-tip') {
        const tipLink = sanitizeBrushTipLink(mRec.tipLink);
        if (!tipLink) {
          warnings.push(t('Skipped brush tip "{name}" (invalid tip link).', { name }));
          continue;
        }
        entries.push({
          meta: {
            id: freshId,
            kind: 'brush-tip',
            name,
            folderId: mappedFolderId,
            tags,
            favourite,
            thumbnailDataUrl: '',
            createdAt: now,
            updatedAt: now,
            byteSize: 0,
            tipLink,
          },
          payloadBytes: null,
        });
      } else if (kind === 'layer-template') {
        const cleanPayload = sanitizeLayerTemplatePayload(eRec.payload);
        const payloadBytes = new TextEncoder().encode(JSON.stringify(cleanPayload));
        if (payloadBytes.byteLength > LIBRARY_LIMITS.maxAssetBytes) {
          warnings.push(t('Skipped template "{name}" (exceeds size limit).', { name }));
          continue;
        }
        const freshAssetId = createLibraryId('ast');
        const containsPicture = cleanPayload.layers.some((l) => l.meta.isPicture === true);
        entries.push({
          meta: {
            id: freshId,
            kind: 'layer-template',
            name,
            folderId: mappedFolderId,
            tags,
            favourite,
            thumbnailDataUrl,
            createdAt: now,
            updatedAt: now,
            byteSize: payloadBytes.byteLength,
            assetId: freshAssetId,
            assetExt: 'json',
            layerCount: cleanPayload.layers.length,
            sourceWidth: cleanPayload.sourceWidth,
            sourceHeight: cleanPayload.sourceHeight,
            ...(containsPicture ? { containsPicture: true } : {}),
          },
          payloadBytes,
        });
      } else if (kind === 'image') {
        if (typeof eRec.imageBase64 !== 'string') {
          warnings.push(t('Skipped image "{name}" (missing image bytes).', { name }));
          continue;
        }
        const imgBytes = base64ToBytes(eRec.imageBase64);
        if (imgBytes.byteLength > LIBRARY_LIMITS.maxAssetBytes) {
          warnings.push(t('Skipped image "{name}" (exceeds size limit).', { name }));
          continue;
        }
        const header = inspectImageHeader(imgBytes);
        const freshAssetId = createLibraryId('ast');
        entries.push({
          meta: {
            id: freshId,
            kind: 'image',
            name,
            folderId: mappedFolderId,
            tags,
            favourite,
            thumbnailDataUrl,
            createdAt: now,
            updatedAt: now,
            byteSize: imgBytes.byteLength,
            assetId: freshAssetId,
            assetExt: 'bin',
            width: header.width,
            height: header.height,
            mimeType: header.mimeType,
            seamless: typeof mRec.seamless === 'boolean' ? mRec.seamless : true,
          },
          payloadBytes: imgBytes,
        });
      }
    } catch (err) {
      warnings.push(
        t('Skipped "{name}": {reason}', {
          name,
          reason: err instanceof Error ? err.message : t('invalid data'),
        })
      );
    }
  }

  if (entries.length === 0) {
    throw new Error(
      warnings[0] ?? t('No valid items were found in this library bundle. Nothing was changed.')
    );
  }
  return { folders, entries, warnings };
}
