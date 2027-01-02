import type { LayerItem } from '../types/editor';
import { MAX_CANVAS_DIM } from './canvasResizeCrop';

export const LIBRARY_SCHEMA_VERSION = 1 as const;
export const LIBRARY_BUNDLE_FORMAT = 'aniframe-library' as const;
export const LIBRARY_FILE_EXTENSION = 'inklib' as const;

/** Matches `ink_engine::tools::vector_layer::VECTOR_MAX_STROKES`. */
export const LIBRARY_VECTOR_MAX_STROKES = 5_000;
export const LIBRARY_MAX_COMIC_FRAMES = 256;

export type LibraryLoadFailureKind = 'corrupt' | 'unsupported-version' | 'io';

export const LIBRARY_LIMITS = {
  maxItems: 500,
  maxFolders: 100,
  maxTagsPerItem: 20,
  maxTagLength: 32,
  maxNameLength: 100,
  maxThumbnailBytes: 96 * 1024,
  maxAssetBytes: 32 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  /** Matches `ink_engine::MAX_CANVAS_DIM` (20000) so full B4 600 dpi and large canvases round-trip. */
  maxImageDim: MAX_CANVAS_DIM,
  /** Fits a full B4 600 dpi page (6071 × 8598 = 52.2M px) with headroom while blocking OOM bombs. */
  maxImagePixels: 64_000_000,
  maxRasterPixels: 64_000_000,
  maxRasterUncompressedBytes: 64_000_000 * 4,
  maxMaskUncompressedBytes: 64_000_000,
  maxTemplateLayers: 64,
  maxImportFileBytes: 64 * 1024 * 1024,
  maxImportItems: 100,
  maxUndoDeletes: 20,
  maxUndoDeleteBytes: 64 * 1024 * 1024,
} as const;

export type LibraryItemKind = 'layer-template' | 'image' | 'brush-tip';
export type LibraryImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type LibraryAssetExt = 'json' | 'bin';

export interface LibraryFolder {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

/** Lightweight link into brushTipLibrary (never stores a duplicate copy of tip pixels). */
export interface LibraryBrushTipLink {
  source: 'builtin' | 'user';
  tipId: string;
}

export interface LibraryItemMeta {
  id: string;
  kind: LibraryItemKind;
  name: string;
  folderId: string | null;
  tags: string[];
  favourite: boolean;
  /** Compact PNG/WebP/JPEG preview data URL (omitted for brush-tip links, resolved live). */
  thumbnailDataUrl: string;
  createdAt: number;
  updatedAt: number;
  byteSize: number;
  /** Stored asset identifier under library/assets (absent for brush-tip links). */
  assetId?: string;
  assetExt?: LibraryAssetExt;
  // Layer-template summary
  layerCount?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  containsPicture?: boolean;
  // Image / pattern summary
  width?: number;
  height?: number;
  mimeType?: LibraryImageMime;
  seamless?: boolean;
  // Brush-tip link
  tipLink?: LibraryBrushTipLink;
}

export type LibrarySerializedLayerMeta = Omit<
  LayerItem,
  | 'id'
  | 'parentId'
  | 'maskCanvas'
  | 'thumbnailUrl'
  | 'maskThumbnailUrl'
  | 'ownerPeerId'
  | 'ownerPeerName'
  | 'reservedByPeerId'
  | 'reservedByPeerName'
>;

export interface LibraryTemplateRasterData {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Zlib-compressed raw RGBA8 bytes (width * height * 4), base64-encoded. */
  rgbaZlibBase64: string;
}

export interface LibraryTemplateMaskData {
  width: number;
  height: number;
  defaultColor: number;
  /** Zlib-compressed 8-bit grayscale mask bytes (width * height), base64-encoded. */
  maskZlibBase64: string;
}

export interface LibraryTemplateLayerPayload {
  localId: string;
  parentLocalId: string | null;
  meta: LibrarySerializedLayerMeta;
  raster?: LibraryTemplateRasterData;
  mask?: LibraryTemplateMaskData;
}

export interface LibraryLayerTemplatePayload {
  kind: 'layer-template';
  version: typeof LIBRARY_SCHEMA_VERSION;
  sourceWidth: number;
  sourceHeight: number;
  layers: LibraryTemplateLayerPayload[];
}

export interface LibraryIndexFile {
  version: typeof LIBRARY_SCHEMA_VERSION;
  folders: LibraryFolder[];
  items: LibraryItemMeta[];
}

export interface LibraryDiskStats {
  totalBytes: number;
  assetCount: number;
  rootPath: string;
}

export interface LibraryFilterState {
  searchQuery: string;
  kind: 'all' | LibraryItemKind;
  folderId: 'all' | 'unfiled' | string;
  tag: string | null;
  favouritesOnly: boolean;
}

export interface DeletedLibraryRecord {
  item: LibraryItemMeta;
  assetBytes: Uint8Array | null;
  deletedAt: number;
}
