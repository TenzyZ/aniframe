import { zlibSync } from 'fflate';
import { t } from '../i18n';
import {
  DEFAULT_BRISTLE_SETTINGS,
  hasTileBackedLayer,
  isFolderLikeLayer,
  type ComicFrame,
  type LayerItem,
  type LayerStyles,
  type TextLayerData,
  type VectorKnot,
  type VectorStroke,
} from '../types/editor';
import { encodeRgbaToPngDataUrl } from './abrPng';
import { BUILTIN_TIP_TILES, getUserTips } from './brushTipLibrary';
import { getPreloadedBuiltinTipImage } from './presetBrushes';
import { toolStoreActions, useToolStore } from '../stores/useToolStore';
import { isBackgroundLayerId } from '../hooks/layerManager/layerTreeOps';
import {
  ensureToneTextureRegistered,
  importToneTextureFile,
} from '../services/toneTextureLibrary';
import {
  libraryInsertLayersAtomic,
  readNativeLayerBoundsRgba,
  readNativeLayerMaskRgba,
  requestNativeThumbnails,
  type NativeLibraryMaskPatch,
  type NativeLibraryRasterPatch,
} from './nativeEngineBridge';
import type { LibraryDocumentBridge } from './libraryDocumentBridge';
import {
  LIBRARY_LIMITS,
  LIBRARY_SCHEMA_VERSION,
  type LibraryBrushTipLink,
  type LibraryItemMeta,
  type LibraryLayerTemplatePayload,
  type LibrarySerializedLayerMeta,
  type LibraryTemplateLayerPayload,
  type LibraryTemplateMaskData,
  type LibraryTemplateRasterData,
} from './libraryTypes';
import {
  assertValidLayerRasterDimensions,
  base64ToBytes,
  bytesToBase64,
  createLibraryId,
  sanitizeLibraryName,
  sanitizeLibraryTags,
  sanitizeTemplateLayerMeta,
  unzlibBounded,
} from './libraryStorage';

const THUMB_MAX_DIM = 128;

/**
 * Collects the selected layers (or the active layer) plus all descendants of any selected folder,
 * preserving top-to-bottom stack order and skipping the locked background layer.
 */
export function collectTemplateSourceLayers(
  allLayers: readonly LayerItem[],
  selectedLayerIds: readonly string[],
  activeLayerId: string
): LayerItem[] {
  const roots = new Set<string>(
    selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : []
  );
  if (roots.size === 0) return [];

  const included = new Set<string>();
  const childrenByParent = new Map<string, string[]>();
  for (const l of allLayers) {
    if (l.parentId) {
      const list = childrenByParent.get(l.parentId) ?? [];
      list.push(l.id);
      childrenByParent.set(l.parentId, list);
    }
  }

  const visit = (id: string) => {
    if (included.has(id) || isBackgroundLayerId(id)) return;
    included.add(id);
    const kids = childrenByParent.get(id);
    if (kids) {
      for (const kid of kids) visit(kid);
    }
  };
  for (const id of roots) visit(id);

  return allLayers.filter((l) => included.has(l.id));
}

function stripEphemeralLayerFields(layer: LayerItem): LibrarySerializedLayerMeta {
  const {
    id: _id,
    parentId: _parentId,
    maskCanvas: _maskCanvas,
    thumbnailUrl: _thumb,
    maskThumbnailUrl: _maskThumb,
    ownerPeerId: _ownerId,
    ownerPeerName: _ownerName,
    reservedByPeerId: _resId,
    reservedByPeerName: _resName,
    ...rest
  } = layer;
  return sanitizeTemplateLayerMeta(JSON.parse(JSON.stringify(rest)));
}

/** Pure bilinear RGBA8 rescaler (straight alpha, premultiplied during filtering). */
export function rescaleRgbaBilinear(
  src: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8Array {
  const w = Math.max(1, Math.round(dstW));
  const h = Math.max(1, Math.round(dstH));
  if (w === srcW && h === srcH) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice();

  const out = new Uint8Array(w * h * 4);
  const scaleX = srcW / w;
  const scaleY = srcH / h;

  for (let y = 0; y < h; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const ty = Math.max(0, Math.min(1, sy - y0));

    for (let x = 0; x < w; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const tx = Math.max(0, Math.min(1, sx - x0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      const a00 = src[i00 + 3] / 255;
      const a10 = src[i10 + 3] / 255;
      const a01 = src[i01 + 3] / 255;
      const a11 = src[i11 + 3] / 255;

      const pa = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const o = (y * w + x) * 4;
      const aByte = Math.round(Math.max(0, Math.min(1, pa)) * 255);
      if (aByte > 0 && pa > 1e-6) {
        const pr =
          src[i00] * a00 * w00 +
          src[i10] * a10 * w10 +
          src[i01] * a01 * w01 +
          src[i11] * a11 * w11;
        const pg =
          src[i00 + 1] * a00 * w00 +
          src[i10 + 1] * a10 * w10 +
          src[i01 + 1] * a01 * w01 +
          src[i11 + 1] * a11 * w11;
        const pb =
          src[i00 + 2] * a00 * w00 +
          src[i10 + 2] * a10 * w10 +
          src[i01 + 2] * a01 * w01 +
          src[i11 + 2] * a11 * w11;
        out[o] = Math.max(0, Math.min(255, Math.round(pr / pa)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(pg / pa)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(pb / pa)));
        out[o + 3] = aByte;
      }
    }
  }
  return out;
}

/** Pure bilinear 8-bit mask rescaler. */
export function rescaleMask8Bilinear(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8Array {
  const w = Math.max(1, Math.round(dstW));
  const h = Math.max(1, Math.round(dstH));
  if (w === srcW && h === srcH) return src.slice();

  const out = new Uint8Array(w * h);
  const scaleX = srcW / w;
  const scaleY = srcH / h;

  for (let y = 0; y < h; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const ty = Math.max(0, Math.min(1, sy - y0));

    for (let x = 0; x < w; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const tx = Math.max(0, Math.min(1, sx - x0));

      const v00 = src[y0 * srcW + x0];
      const v10 = src[y0 * srcW + x1];
      const v01 = src[y1 * srcW + x0];
      const v11 = src[y1 * srcW + x1];
      const v =
        v00 * (1 - tx) * (1 - ty) +
        v10 * tx * (1 - ty) +
        v01 * (1 - tx) * ty +
        v11 * tx * ty;
      out[y * w + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  return out;
}

/** Pure-TS thumbnail composer from captured layer pixel rects (works with zero DOM canvas). */
export function buildTemplateThumbnailDataUrl(
  rects: ReadonlyArray<{ x: number; y: number; width: number; height: number; rgba: Uint8Array; opacity: number }>,
  fallbackW: number,
  fallbackH: number
): string {
  if (rects.length === 0) {
    // Simple minimal transparent placeholder PNG for metadata-only / adjustment templates
    return encodeRgbaToPngDataUrl(new Uint8Array(16 * 16 * 4), 16, 16);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  const bw = Math.max(1, Number.isFinite(maxX - minX) ? maxX - minX : fallbackW);
  const bh = Math.max(1, Number.isFinite(maxY - minY) ? maxY - minY : fallbackH);
  const scale = Math.min(1, THUMB_MAX_DIM / Math.max(bw, bh));
  const tw = Math.max(1, Math.round(bw * scale));
  const th = Math.max(1, Math.round(bh * scale));
  const out = new Uint8Array(tw * th * 4);

  // Composite bottom-to-top (rects are collected top-to-bottom)
  for (let idx = rects.length - 1; idx >= 0; idx--) {
    const r = rects[idx];
    const layerOpacity = Math.max(0, Math.min(1, r.opacity));
    for (let ty = 0; ty < th; ty++) {
      const docY = minY + ((ty + 0.5) * bh) / th;
      const sy = Math.floor(docY - r.y);
      if (sy < 0 || sy >= r.height) continue;
      for (let tx = 0; tx < tw; tx++) {
        const docX = minX + ((tx + 0.5) * bw) / tw;
        const sx = Math.floor(docX - r.x);
        if (sx < 0 || sx >= r.width) continue;
        const si = (sy * r.width + sx) * 4;
        const sa = (r.rgba[si + 3] / 255) * layerOpacity;
        if (sa <= 0) continue;
        const di = (ty * tw + tx) * 4;
        const da = out[di + 3] / 255;
        const outA = sa + da * (1 - sa);
        if (outA > 1e-6) {
          out[di] = Math.round((r.rgba[si] * sa + out[di] * da * (1 - sa)) / outA);
          out[di + 1] = Math.round((r.rgba[si + 1] * sa + out[di + 1] * da * (1 - sa)) / outA);
          out[di + 2] = Math.round((r.rgba[si + 2] * sa + out[di + 2] * da * (1 - sa)) / outA);
          out[di + 3] = Math.round(outA * 255);
        }
      }
    }
  }
  return encodeRgbaToPngDataUrl(out, tw, th);
}

/**
 * Captures selected layers (or a folder subtree) from the active native document into a
 * self-contained Library Layer Template payload with paint, masks, styles, tone, adjustments, and `isPicture`.
 */
export async function captureLayerTemplate(options: {
  docId: string;
  name: string;
  sourceLayers: readonly LayerItem[];
  sourceDimensions: { width: number; height: number };
  folderId?: string | null;
  tags?: string[];
}): Promise<{ meta: LibraryItemMeta; payloadBytes: Uint8Array }> {
  const { docId, sourceLayers, sourceDimensions } = options;
  if (sourceLayers.length === 0) {
    throw new Error(t('Select at least one non-background layer or folder to save as a template.'));
  }
  if (sourceLayers.length > LIBRARY_LIMITS.maxTemplateLayers) {
    throw new Error(
      t('A layer template can hold at most {max} layers.', { max: LIBRARY_LIMITS.maxTemplateLayers })
    );
  }
  const srcW = Math.max(1, Math.round(sourceDimensions.width));
  const srcH = Math.max(1, Math.round(sourceDimensions.height));
  if (srcW > LIBRARY_LIMITS.maxImageDim || srcH > LIBRARY_LIMITS.maxImageDim) {
    throw new Error(
      t('Canvas dimensions ({w}×{h}) exceed the {max} px library limit.', {
        w: srcW,
        h: srcH,
        max: LIBRARY_LIMITS.maxImageDim,
      })
    );
  }

  const localIdBySourceId = new Map<string, string>();
  sourceLayers.forEach((layer, index) => {
    localIdBySourceId.set(layer.id, `tpl_${index}`);
  });

  const payloadLayers: LibraryTemplateLayerPayload[] = [];
  const thumbRects: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    rgba: Uint8Array;
    opacity: number;
  }> = [];

  for (const layer of sourceLayers) {
    const localId = localIdBySourceId.get(layer.id)!;
    const parentLocalId = layer.parentId ? (localIdBySourceId.get(layer.parentId) ?? null) : null;
    const meta = stripEphemeralLayerFields(layer);

    let raster: LibraryTemplateRasterData | undefined;
    if (hasTileBackedLayer(layer)) {
      const bounds = await readNativeLayerBoundsRgba(layer.id, docId);
      if (bounds && bounds.width > 0 && bounds.height > 0 && bounds.rgba.byteLength === bounds.width * bounds.height * 4) {
        assertValidLayerRasterDimensions(bounds.width, bounds.height, meta.name);
        if (bounds.rgba.byteLength > LIBRARY_LIMITS.maxRasterUncompressedBytes) {
          throw new Error(t('Layer "{name}" pixels exceed the library size limit.', { name: meta.name }));
        }
        const rawBytes = new Uint8Array(bounds.rgba.buffer, bounds.rgba.byteOffset, bounds.rgba.byteLength);
        const compressed = zlibSync(rawBytes, { level: 6 });
        raster = {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          rgbaZlibBase64: bytesToBase64(compressed),
        };
        if (layer.visible) {
          thumbRects.push({
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            rgba: rawBytes,
            opacity: layer.opacity,
          });
        }
      }
    }

    let mask: LibraryTemplateMaskData | undefined;
    if (layer.hasMask || layer.maskCanvas) {
      meta.hasMask = true;
      const maskData = await readNativeLayerMaskRgba(layer.id, docId);
      if (maskData && maskData.width > 0 && maskData.height > 0) {
        assertValidLayerRasterDimensions(maskData.width, maskData.height, meta.name);
        const pixelCount = maskData.width * maskData.height;
        if (pixelCount > LIBRARY_LIMITS.maxMaskUncompressedBytes) {
          throw new Error(t('Layer "{name}" mask exceeds the library size limit.', { name: meta.name }));
        }
        const mask8 = new Uint8Array(pixelCount);
        for (let i = 0; i < pixelCount; i++) {
          mask8[i] = maskData.rgba[i * 4];
        }
        mask = {
          width: maskData.width,
          height: maskData.height,
          defaultColor: maskData.defaultColor,
          maskZlibBase64: bytesToBase64(zlibSync(mask8, { level: 6 })),
        };
      }
    }

    payloadLayers.push({
      localId,
      parentLocalId,
      meta,
      ...(raster ? { raster } : {}),
      ...(mask ? { mask } : {}),
    });
  }

  const payload: LibraryLayerTemplatePayload = {
    kind: 'layer-template',
    version: LIBRARY_SCHEMA_VERSION,
    sourceWidth: srcW,
    sourceHeight: srcH,
    layers: payloadLayers,
  };

  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  if (payloadBytes.byteLength > LIBRARY_LIMITS.maxAssetBytes) {
    throw new Error(
      t('This layer template exceeds the 32 MB per-item limit. Try saving fewer layers.')
    );
  }

  const now = Date.now();
  const containsPicture = payloadLayers.some((l) => l.meta.isPicture === true);
  const thumbnailDataUrl = buildTemplateThumbnailDataUrl(
    thumbRects,
    payload.sourceWidth,
    payload.sourceHeight
  );

  const meta: LibraryItemMeta = {
    id: createLibraryId('item'),
    kind: 'layer-template',
    name: sanitizeLibraryName(options.name, sourceLayers[0]?.name || 'Layer Template'),
    folderId: options.folderId ?? null,
    tags: sanitizeLibraryTags(options.tags),
    favourite: false,
    thumbnailDataUrl,
    createdAt: now,
    updatedAt: now,
    byteSize: payloadBytes.byteLength,
    assetId: createLibraryId('ast'),
    assetExt: 'json',
    layerCount: payloadLayers.length,
    sourceWidth: payload.sourceWidth,
    sourceHeight: payload.sourceHeight,
    ...(containsPicture ? { containsPicture: true } : {}),
  };

  return { meta, payloadBytes };
}

export interface TemplateInsertionPlan {
  nextLayers: LayerItem[];
  insertedIds: string[];
  topInsertedId: string;
  replacements: NativeLibraryRasterPatch[];
  maskReplacements: NativeLibraryMaskPatch[];
}

function findInsertionPoint(
  existingLayers: readonly LayerItem[],
  activeLayerId: string
): { insertIndex: number; targetParentId: string | null } {
  const activeIdx = existingLayers.findIndex((l) => l.id === activeLayerId);
  if (activeIdx === -1) {
    return { insertIndex: 0, targetParentId: null };
  }
  const active = existingLayers[activeIdx];
  if (isBackgroundLayerId(active.id)) {
    return { insertIndex: activeIdx, targetParentId: null };
  }
  if (isFolderLikeLayer(active)) {
    return { insertIndex: activeIdx + 1, targetParentId: active.id };
  }
  return { insertIndex: activeIdx, targetParentId: active.parentId };
}

function scaleVectorKnot(knot: VectorKnot, scale: number): VectorKnot {
  return {
    ...knot,
    x: knot.x * scale,
    y: knot.y * scale,
    width: Math.max(0.25, Math.min(2000, knot.width * scale)),
    ...(knot.handleIn
      ? { handleIn: { x: knot.handleIn.x * scale, y: knot.handleIn.y * scale } }
      : {}),
    ...(knot.handleOut
      ? { handleOut: { x: knot.handleOut.x * scale, y: knot.handleOut.y * scale } }
      : {}),
  };
}

function remapAndScaleVectorStrokes(
  strokes: VectorStroke[],
  freshLayerId: string,
  scale: number,
  shouldRescale: boolean
): VectorStroke[] {
  return strokes.map((stroke) => {
    if (!shouldRescale) {
      return { ...stroke, layerId: freshLayerId };
    }
    return {
      ...stroke,
      layerId: freshLayerId,
      knots: stroke.knots.map((k) => scaleVectorKnot(k, scale)),
      ...(stroke.contours
        ? {
            contours: stroke.contours.map((c) => ({
              ...c,
              knots: c.knots.map((k) => scaleVectorKnot(k, scale)),
            })),
          }
        : {}),
      baseWidth: Math.max(0.25, Math.min(2000, stroke.baseWidth * scale)),
      bounds: {
        minX: stroke.bounds.minX * scale,
        minY: stroke.bounds.minY * scale,
        maxX: stroke.bounds.maxX * scale,
        maxY: stroke.bounds.maxY * scale,
      },
    };
  });
}

function remapAndScaleComicFrames(
  frames: ComicFrame[],
  freshLayerId: string,
  scale: number,
  shouldRescale: boolean
): ComicFrame[] {
  return frames.map((frame) => {
    if (!shouldRescale) {
      return { ...frame, layerId: freshLayerId };
    }
    return {
      ...frame,
      layerId: freshLayerId,
      polygon: frame.polygon.map((pt) => ({ x: pt.x * scale, y: pt.y * scale })),
      borderWidth: Math.max(0.5, Math.min(200, frame.borderWidth * scale)),
      gutterVertical: Math.max(0, Math.min(500, frame.gutterVertical * scale)),
      gutterHorizontal: Math.max(0, Math.min(500, frame.gutterHorizontal * scale)),
    };
  });
}

function scaleTextData(textData: TextLayerData, scale: number): TextLayerData {
  return {
    ...textData,
    x: textData.x * scale,
    y: textData.y * scale,
    fontSize: Math.max(4, Math.min(2000, Math.round(textData.fontSize * scale))),
    outlineWidth:
      textData.outlineWidth > 0
        ? Math.max(0.5, Math.min(200, textData.outlineWidth * scale))
        : textData.outlineWidth,
    ...(typeof textData.maxWidth === 'number'
      ? { maxWidth: Math.max(10, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(textData.maxWidth * scale))) }
      : {}),
    ...(typeof textData.letterSpacing === 'number'
      ? { letterSpacing: Math.max(-200, Math.min(500, textData.letterSpacing * scale)) }
      : {}),
  };
}

/** Spread is a percentage of the blur, so it stays. */
function scaleLayerStyles(styles: LayerStyles, scale: number): LayerStyles {
  const out: LayerStyles = { ...styles };
  if (styles.stroke) {
    out.stroke = {
      ...styles.stroke,
      size:
        styles.stroke.size > 0
          ? Math.max(0.5, Math.min(200, styles.stroke.size * scale))
          : 0,
    };
  }
  if (styles.dropShadow) {
    out.dropShadow = {
      ...styles.dropShadow,
      distance: Math.max(0, Math.min(500, styles.dropShadow.distance * scale)),
      blur: Math.max(0, Math.min(200, styles.dropShadow.blur * scale)),
    };
  }
  if (styles.outerGlow) {
    out.outerGlow = {
      ...styles.outerGlow,
      blur: Math.max(0, Math.min(200, styles.outerGlow.blur * scale)),
    };
  }
  return out;
}

function applyTemplateScaleToMeta(
  clonedMeta: LibrarySerializedLayerMeta,
  freshId: string,
  scaleFactor: number,
  shouldRescale: boolean
): LibrarySerializedLayerMeta {
  const next: LibrarySerializedLayerMeta = { ...clonedMeta };
  if (next.vectorStrokes?.length) {
    next.vectorStrokes = remapAndScaleVectorStrokes(
      next.vectorStrokes,
      freshId,
      scaleFactor,
      shouldRescale
    );
  }
  if (next.comicFrames?.length) {
    next.comicFrames = remapAndScaleComicFrames(
      next.comicFrames,
      freshId,
      scaleFactor,
      shouldRescale
    );
  }
  if (shouldRescale) {
    if (next.textData) {
      next.textData = scaleTextData(next.textData, scaleFactor);
    }
    if (next.styles) {
      next.styles = scaleLayerStyles(next.styles, scaleFactor);
    }
    if (typeof next.toneOffsetX === 'number') {
      next.toneOffsetX = Math.max(
        -LIBRARY_LIMITS.maxImageDim,
        Math.min(LIBRARY_LIMITS.maxImageDim, next.toneOffsetX * scaleFactor)
      );
    }
    if (typeof next.toneOffsetY === 'number') {
      next.toneOffsetY = Math.max(
        -LIBRARY_LIMITS.maxImageDim,
        Math.min(LIBRARY_LIMITS.maxImageDim, next.toneOffsetY * scaleFactor)
      );
    }
    if (typeof next.toneTextureScale === 'number') {
      next.toneTextureScale = Math.max(10, Math.min(800, next.toneTextureScale * scaleFactor));
    }
  }
  return next;
}

/**
 * Pure insertion planner: creates brand-new independent LayerItems with fresh IDs and remapped
 * folder links. Scales raster/mask pixels, vector strokes, text, comic frames, styles, and tone
 * ONLY when `options.scaleToCanvas === true`.
 */
export function buildTemplateInsertionPlan(
  payload: LibraryLayerTemplatePayload,
  existingLayers: readonly LayerItem[],
  targetDimensions: { width: number; height: number },
  activeLayerId: string,
  options: { scaleToCanvas?: boolean } = {}
): TemplateInsertionPlan {
  const scaleToCanvas = options.scaleToCanvas === true;
  const scaleFactor = scaleToCanvas
    ? Math.min(
        targetDimensions.width / Math.max(1, payload.sourceWidth),
        targetDimensions.height / Math.max(1, payload.sourceHeight)
      )
    : 1;
  const shouldRescale = scaleToCanvas && Math.abs(scaleFactor - 1) > 1e-4;

  const { insertIndex, targetParentId } = findInsertionPoint(existingLayers, activeLayerId);
  const stamp = Date.now().toString(36);
  const idMap = new Map<string, string>();
  payload.layers.forEach((entry, idx) => {
    const rand = Math.random().toString(36).slice(2, 7);
    const prefix = isFolderLikeLayer(entry.meta) ? 'folder' : entry.meta.type;
    idMap.set(entry.localId, `${prefix}-tpl-${stamp}-${idx}-${rand}`);
  });

  const newLayerItems: LayerItem[] = [];
  const replacements: NativeLibraryRasterPatch[] = [];
  const maskReplacements: NativeLibraryMaskPatch[] = [];

  for (const entry of payload.layers) {
    const freshId = idMap.get(entry.localId)!;
    const parentId = entry.parentLocalId
      ? (idMap.get(entry.parentLocalId) ?? targetParentId)
      : targetParentId;
    // Deep clone metadata so mutating inserted layers can NEVER affect the template payload
    const rawCloned = JSON.parse(JSON.stringify(entry.meta)) as LibrarySerializedLayerMeta;
    const clonedMeta = applyTemplateScaleToMeta(rawCloned, freshId, scaleFactor, shouldRescale);
    const layerItem: LayerItem = {
      ...clonedMeta,
      id: freshId,
      parentId,
      thumbnailUrl: '',
      ...(entry.mask ? { hasMask: true } : {}),
    };
    newLayerItems.push(layerItem);

    if (entry.raster) {
      const expectedBytes = entry.raster.width * entry.raster.height * 4;
      const rawRgba = unzlibBounded(base64ToBytes(entry.raster.rgbaZlibBase64), expectedBytes);
      if (shouldRescale) {
        const dstW = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(entry.raster.width * scaleFactor)));
        const dstH = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(entry.raster.height * scaleFactor)));
        const scaled = rescaleRgbaBilinear(rawRgba, entry.raster.width, entry.raster.height, dstW, dstH);
        replacements.push({
          layerId: freshId,
          x: Math.round(entry.raster.x * scaleFactor),
          y: Math.round(entry.raster.y * scaleFactor),
          width: dstW,
          height: dstH,
          bytes: scaled,
        });
      } else {
        replacements.push({
          layerId: freshId,
          x: entry.raster.x,
          y: entry.raster.y,
          width: entry.raster.width,
          height: entry.raster.height,
          bytes: rawRgba,
        });
      }
    }

    if (entry.mask) {
      const expectedMaskBytes = entry.mask.width * entry.mask.height;
      const rawMask = unzlibBounded(base64ToBytes(entry.mask.maskZlibBase64), expectedMaskBytes);
      if (shouldRescale) {
        const dstW = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(entry.mask.width * scaleFactor)));
        const dstH = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(entry.mask.height * scaleFactor)));
        const scaled = rescaleMask8Bilinear(rawMask, entry.mask.width, entry.mask.height, dstW, dstH);
        maskReplacements.push({
          layerId: freshId,
          x: 0,
          y: 0,
          width: dstW,
          height: dstH,
          defaultValue: entry.mask.defaultColor,
          bytes: scaled,
        });
      } else {
        maskReplacements.push({
          layerId: freshId,
          x: 0,
          y: 0,
          width: entry.mask.width,
          height: entry.mask.height,
          defaultValue: entry.mask.defaultColor,
          bytes: rawMask,
        });
      }
    }
  }

  const nextLayers = existingLayers.map((l) =>
    targetParentId && l.id === targetParentId && l.collapsed ? { ...l, collapsed: false } : l
  );
  nextLayers.splice(insertIndex, 0, ...newLayerItems);

  const insertedIds = newLayerItems.map((l) => l.id);
  return {
    nextLayers,
    insertedIds,
    topInsertedId: insertedIds[0],
    replacements,
    maskReplacements,
  };
}

/**
 * Inserts a layer template into the active document as ONE atomic undo step (including
 * folders, clipping, blend modes, styles, tone, adjustments, paint, painted masks, and `isPicture`).
 */
export async function insertLayerTemplateIntoDocument(
  docId: string,
  payload: LibraryLayerTemplatePayload,
  bridge: LibraryDocumentBridge,
  options: { scaleToCanvas?: boolean; templateName?: string } = {}
): Promise<TemplateInsertionPlan> {
  // Ensure any user tone textures referenced by template layers are uploaded to ink-engine
  const toneTexIds = new Set<string>();
  for (const l of payload.layers) {
    if (l.meta.toneTextureId?.startsWith('user:')) toneTexIds.add(l.meta.toneTextureId);
  }
  for (const id of toneTexIds) {
    await ensureToneTextureRegistered(id);
  }

  const plan = buildTemplateInsertionPlan(
    payload,
    bridge.getLayers(),
    bridge.getDimensions(),
    bridge.getActiveLayerId(),
    { scaleToCanvas: options.scaleToCanvas }
  );
  const historyLabel = options.templateName
    ? `Insert Template: ${options.templateName}`
    : 'Insert Layer Template';

  const ipcLayers = plan.nextLayers.map((l) =>
    plan.insertedIds.includes(l.id) ? { ...l, thumbnailUrl: '' } : l
  );

  const snap = await libraryInsertLayersAtomic(docId, ipcLayers, plan.topInsertedId, {
    historyLabel,
    replacements: plan.replacements,
    maskReplacements: plan.maskReplacements,
  });
  if (!snap) {
    throw new Error(t('The native drawing engine is not ready. Nothing was changed.'));
  }

  bridge.commitLayers(plan.nextLayers, plan.topInsertedId);
  void requestNativeThumbnails(docId, plan.insertedIds).catch(() => {});
  return plan;
}

/** Decodes PNG/JPEG/WebP bytes to straight RGBA8 in browser runtimes. */
export async function decodeImageBytesToRgba(
  bytes: Uint8Array,
  mimeType: string
): Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> {
  const blob = new Blob([bytes.slice()], { type: mimeType });
  if (typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
    const bmp = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas 2D is unavailable.');
      ctx.drawImage(bmp, 0, 0);
      const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
      canvas.width = 0;
      canvas.height = 0;
      return { width: bmp.width, height: bmp.height, rgba: img.data };
    } finally {
      bmp.close();
    }
  }
  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const url = URL.createObjectURL(blob);
    try {
      const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode image.'));
        el.src = url;
      });
      const w = imgEl.naturalWidth || imgEl.width;
      const h = imgEl.naturalHeight || imgEl.height;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas 2D is unavailable.');
      ctx.drawImage(imgEl, 0, 0);
      const img = ctx.getImageData(0, 0, w, h);
      canvas.width = 0;
      canvas.height = 0;
      return { width: w, height: h, rgba: img.data };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  throw new Error('Image decoding is unavailable in this environment.');
}

/**
 * Places a Library Image/Pattern item onto a new independent layer marked `isPicture: true`
 * as ONE undo step. Keeps 1:1 original size by default and scales ONLY when asked.
 */
export async function placeLibraryImageOnLayer(
  docId: string,
  item: LibraryItemMeta,
  imageBytes: Uint8Array,
  bridge: LibraryDocumentBridge,
  options: {
    scaleToCanvas?: boolean;
    decodeRgba?: (bytes: Uint8Array, mimeType: string) => Promise<{ width: number; height: number; rgba: Uint8ClampedArray | Uint8Array }>;
  } = {}
): Promise<string> {
  const mime = item.mimeType ?? 'image/png';
  const decoder = options.decodeRgba ?? decodeImageBytesToRgba;
  const decoded = await decoder(imageBytes, mime);
  const targetDims = bridge.getDimensions();
  const scaleToCanvas = options.scaleToCanvas === true;

  let width = decoded.width;
  let height = decoded.height;
  let pixels: Uint8Array =
    decoded.rgba instanceof Uint8Array && !(decoded.rgba instanceof Uint8ClampedArray)
      ? decoded.rgba
      : new Uint8Array(decoded.rgba.buffer, decoded.rgba.byteOffset, decoded.rgba.byteLength);

  if (scaleToCanvas) {
    const k = Math.min(targetDims.width / Math.max(1, width), targetDims.height / Math.max(1, height));
    if (Math.abs(k - 1) > 1e-4) {
      const dstW = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(width * k)));
      const dstH = Math.max(1, Math.min(LIBRARY_LIMITS.maxImageDim, Math.round(height * k)));
      pixels = rescaleRgbaBilinear(pixels, width, height, dstW, dstH);
      width = dstW;
      height = dstH;
    }
  }

  const offsetX = Math.round((targetDims.width - width) / 2);
  const offsetY = Math.round((targetDims.height - height) / 2);

  const existing = bridge.getLayers();
  const { insertIndex, targetParentId } = findInsertionPoint(existing, bridge.getActiveLayerId());
  const newId = `raster-lib-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const newLayer: LayerItem = {
    id: newId,
    name: item.name,
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: targetParentId,
    thumbnailUrl: '',
    isPicture: true,
  };

  const nextLayers = existing.map((l) =>
    targetParentId && l.id === targetParentId && l.collapsed ? { ...l, collapsed: false } : l
  );
  nextLayers.splice(insertIndex, 0, newLayer);

  const historyLabel = `Place Image: ${item.name}`;
  const replacement: NativeLibraryRasterPatch = {
    layerId: newId,
    x: offsetX,
    y: offsetY,
    width,
    height,
    bytes: pixels,
  };
  const snap = await libraryInsertLayersAtomic(docId, nextLayers, newId, {
    historyLabel,
    replacements: [replacement],
    maskReplacements: [],
  });
  if (!snap) {
    throw new Error(t('The native drawing engine is not ready. Nothing was changed.'));
  }

  bridge.commitLayers(nextLayers, newId);
  void requestNativeThumbnails(docId, [newId]).catch(() => {});
  return newId;
}

/**
 * Registers a Library Image/Pattern item into Aniframe's existing repeating fill texture
 * system (`toneTextureLibrary`) and applies it as a repeating texture fill on the active layer.
 */
export async function applyLibraryImageAsRepeatingFill(
  _docId: string,
  item: LibraryItemMeta,
  imageBytes: Uint8Array,
  bridge: LibraryDocumentBridge,
  options: { seamless?: boolean; flatten?: boolean } = {}
): Promise<string> {
  const mime = item.mimeType ?? 'image/png';
  const blob = new Blob([imageBytes.slice()], { type: mime }) as Blob & { name?: string };
  blob.name = item.name;
  const entry = await importToneTextureFile(blob, {
    seamless: options.seamless ?? item.seamless ?? true,
    flatten: options.flatten ?? false,
    name: item.name,
  });

  const layers = bridge.getLayers();
  const activeId = bridge.getActiveLayerId();
  const active = layers.find((l) => l.id === activeId);
  const target =
    active && !isBackgroundLayerId(active.id) && !isFolderLikeLayer(active)
      ? active
      : layers.find((l) => !isBackgroundLayerId(l.id) && !isFolderLikeLayer(l));

  if (!target) {
    throw new Error(t('Select a drawing layer first to apply a repeating fill texture.'));
  }

  bridge.setToneSettings(target.id, {
    toneDotShape: 'texture',
    toneTextureId: entry.id,
    toneTextureScale: target.toneTextureScale ?? 100,
    toneTextureMix: target.toneTextureMix ?? 0,
    toneTextureInvert: target.toneTextureInvert ?? false,
  });
  return entry.id;
}

export interface ResolvedLibraryBrushTip {
  found: boolean;
  name: string;
  dataUrl: string;
  isColor: boolean;
}

/** Live resolution of a Library brush-tip link against `brushTipLibrary` (never stored as a copy). */
export function resolveLibraryBrushTip(link: LibraryBrushTipLink): ResolvedLibraryBrushTip {
  if (link.source === 'builtin') {
    const tile = BUILTIN_TIP_TILES.find((t) => t.id === link.tipId);
    if (!tile) return { found: false, name: link.tipId, dataUrl: '', isColor: false };
    return { found: true, name: tile.label, dataUrl: tile.generate(), isColor: false };
  }
  const tip = getUserTips().find((t) => t.id === link.tipId);
  if (!tip) return { found: false, name: link.tipId, dataUrl: '', isColor: false };
  return { found: true, name: tip.name, dataUrl: tip.dataUrl, isColor: Boolean(tip.isColor) };
}

/** Applies a linked brush tip directly to the active brush settings. */
export function applyLibraryBrushTip(link: LibraryBrushTipLink): { ok: boolean; error?: string } {
  const resolved = resolveLibraryBrushTip(link);
  if (!resolved.found) {
    return {
      ok: false,
      error: t('The linked brush tip is no longer in the Tip Library. Nothing was changed.'),
    };
  }
  const bs = useToolStore.getState().brushSettings;
  const bristle = { ...DEFAULT_BRISTLE_SETTINGS, ...(bs.bristle || {}) };
  if (!resolved.dataUrl) {
    toolStoreActions.updateBrushSettings({
      customTipDataUrl: undefined,
      customTipImage: undefined,
      subTips: undefined,
      subTipImages: undefined,
      isColorTip: false,
      isDualToneTip: false,
      ...(bristle.profile === 'custom' ? { bristle: { ...bristle, profile: 'round' } } : {}),
    });
    return { ok: true };
  }
  toolStoreActions.updateBrushSettings({
    customTipDataUrl: resolved.dataUrl,
    customTipImage: getPreloadedBuiltinTipImage(resolved.dataUrl),
    subTips: undefined,
    subTipImages: undefined,
    isColorTip: resolved.isColor,
    isDualToneTip: false,
    bristle: { ...bristle, profile: 'custom' },
  });
  return { ok: true };
}
