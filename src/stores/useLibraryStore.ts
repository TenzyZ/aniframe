import { createStore } from './createStore';
import { t } from '../i18n';
import {
  LIBRARY_LIMITS,
  LIBRARY_SCHEMA_VERSION,
  type DeletedLibraryRecord,
  type LibraryAssetExt,
  type LibraryBrushTipLink,
  type LibraryFilterState,
  type LibraryFolder,
  type LibraryItemMeta,
  type LibraryLayerTemplatePayload,
  type LibraryLoadFailureKind,
} from '../utils/libraryTypes';
import {
  LibraryLoadError,
  bytesToBase64,
  createLibraryId,
  exportLibraryBundle,
  getLibraryStorageBackend,
  inspectImageHeader,
  loadLibraryIndexFromBackend,
  parseUntrustedLibraryBundle,
  safeJsonParse,
  sanitizeBrushTipLink,
  sanitizeLayerTemplatePayload,
  sanitizeLibraryName,
  sanitizeLibraryTags,
  sanitizeThumbnailDataUrl,
  saveLibraryIndexToBackend,
} from '../utils/libraryStorage';
import {
  applyLibraryBrushTip,
  applyLibraryImageAsRepeatingFill,
  captureLayerTemplate,
  collectTemplateSourceLayers,
  insertLayerTemplateIntoDocument,
  placeLibraryImageOnLayer,
  resolveLibraryBrushTip,
} from '../utils/libraryLayerOps';
import { getLibraryDocumentBridge } from '../utils/libraryDocumentBridge';

export interface LibraryStoreState {
  loaded: boolean;
  loading: boolean;
  error: string | null;
  loadFailureKind: LibraryLoadFailureKind | null;
  folders: LibraryFolder[];
  items: LibraryItemMeta[];
  filters: LibraryFilterState;
  undoDeleteStack: DeletedLibraryRecord[];
  totalBytes: number;
}

const createInitialState = (): LibraryStoreState => ({
  loaded: false,
  loading: false,
  error: null,
  loadFailureKind: null,
  folders: [],
  items: [],
  filters: {
    searchQuery: '',
    kind: 'all',
    folderId: 'all',
    tag: null,
    favouritesOnly: false,
  },
  undoDeleteStack: [],
  totalBytes: 0,
});

export const useLibraryStore = createStore<LibraryStoreState>(
  createInitialState,
  import.meta.hot?.data
);

let inFlightLoad: Promise<void> | null = null;
let indexSaveQueue: Promise<void> = Promise.resolve();

function sumItemBytes(items: readonly LibraryItemMeta[]): number {
  let total = 0;
  for (const item of items) total += item.byteSize;
  return total;
}

function assertLibraryWritable(): void {
  const state = useLibraryStore.getState();
  if (!state.loaded || state.loadFailureKind !== null) {
    throw new Error(
      t(
        'Library could not be loaded, so saving is paused to protect your files. Try again or start a fresh index.'
      )
    );
  }
}

/**
 * Serializes every `index.json` persistence in strict FIFO order so two rapid edits
 * never overwrite each other out of order. Always captures the latest store snapshot
 * at the moment each queued write executes.
 */
function persistCurrentIndex(): Promise<void> {
  const run = indexSaveQueue.then(async () => {
    const { folders, items } = useLibraryStore.getState();
    await saveLibraryIndexToBackend({
      version: LIBRARY_SCHEMA_VERSION,
      folders,
      items,
    });
  });
  // Keep the queue alive even if one write fails
  indexSaveQueue = run.catch(() => {});
  return run;
}

function pushUndoDeleteRecord(
  stack: readonly DeletedLibraryRecord[],
  record: DeletedLibraryRecord
): DeletedLibraryRecord[] {
  const next = [record, ...stack].slice(0, LIBRARY_LIMITS.maxUndoDeletes);
  let bytes = 0;
  const bounded: DeletedLibraryRecord[] = [];
  for (const entry of next) {
    const sz = entry.assetBytes?.byteLength ?? 0;
    if (bounded.length > 0 && bytes + sz > LIBRARY_LIMITS.maxUndoDeleteBytes) break;
    bytes += sz;
    bounded.push(entry);
  }
  return bounded;
}

/** Pure search & filter helper (matches item name, tags, folder name, kind, favourites). */
export function filterLibraryItems(
  items: readonly LibraryItemMeta[],
  folders: readonly LibraryFolder[],
  filters: LibraryFilterState
): LibraryItemMeta[] {
  const folderNameById = new Map<string, string>();
  for (const f of folders) folderNameById.set(f.id, f.name.toLowerCase());

  const query = filters.searchQuery.trim().toLowerCase();
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const tagFilter = filters.tag ? filters.tag.toLowerCase() : null;

  return items.filter((item) => {
    if (filters.kind !== 'all' && item.kind !== filters.kind) return false;
    if (filters.favouritesOnly && !item.favourite) return false;
    if (filters.folderId === 'unfiled') {
      if (item.folderId !== null) return false;
    } else if (filters.folderId !== 'all') {
      if (item.folderId !== filters.folderId) return false;
    }
    if (tagFilter && !item.tags.some((t) => t.toLowerCase() === tagFilter)) return false;

    if (terms.length > 0) {
      const folderName = item.folderId ? (folderNameById.get(item.folderId) ?? '') : '';
      const haystack = `${item.name} ${item.tags.join(' ')} ${folderName} ${item.kind}`.toLowerCase();
      for (const term of terms) {
        if (!haystack.includes(term)) return false;
      }
    }
    return true;
  });
}

async function makeImageThumbnailDataUrl(
  bytes: Uint8Array,
  mimeType: string
): Promise<string> {
  // Small images can be used directly as their own thumbnail if within cap
  if (bytes.byteLength <= Math.floor(LIBRARY_LIMITS.maxThumbnailBytes * 0.65)) {
    const candidate = `data:${mimeType};base64,${bytesToBase64(bytes)}`;
    const safe = sanitizeThumbnailDataUrl(candidate);
    if (safe) return safe;
  }
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return '';
  }
  try {
    const blob = new Blob([bytes.slice()], { type: mimeType });
    const bmp = await createImageBitmap(blob);
    try {
      const k = Math.min(1, 128 / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * k));
      const h = Math.max(1, Math.round(bmp.height * k));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(bmp, 0, 0, w, h);
      const url = canvas.toDataURL('image/png');
      canvas.width = 0;
      canvas.height = 0;
      return sanitizeThumbnailDataUrl(url);
    } finally {
      bmp.close();
    }
  } catch {
    return '';
  }
}

export const libraryStoreActions = {
  resetForTests(): void {
    inFlightLoad = null;
    indexSaveQueue = Promise.resolve();
    useLibraryStore.setState(createInitialState());
  },

  async load(): Promise<void> {
    const cur = useLibraryStore.getState();
    if (cur.loaded) return;
    if (cur.loadFailureKind !== null) return;
    if (inFlightLoad) return inFlightLoad;
    useLibraryStore.setState({ loading: true, error: null, loadFailureKind: null });
    inFlightLoad = (async () => {
      try {
        const index = await loadLibraryIndexFromBackend();
        const stats = await getLibraryStorageBackend()
          .getStats()
          .catch(() => ({ totalBytes: sumItemBytes(index.items), assetCount: 0, rootPath: '' }));
        useLibraryStore.setState({
          loaded: true,
          loading: false,
          error: null,
          loadFailureKind: null,
          folders: index.folders,
          items: index.items,
          totalBytes: Math.max(stats.totalBytes, sumItemBytes(index.items)),
        });
      } catch (err) {
        const failureKind: LibraryLoadFailureKind =
          err instanceof LibraryLoadError ? err.kind : 'io';
        useLibraryStore.setState({
          loaded: false,
          loading: false,
          error: err instanceof Error ? err.message : t('Failed to load library.'),
          loadFailureKind: failureKind,
        });
      } finally {
        inFlightLoad = null;
      }
    })();
    return inFlightLoad;
  },

  async retryLoad(): Promise<void> {
    useLibraryStore.setState({ loaded: false, error: null, loadFailureKind: null });
    await this.load();
  },

  async resetCorruptIndexWithBackup(): Promise<string> {
    const state = useLibraryStore.getState();
    if (state.loadFailureKind !== 'corrupt') {
      throw new Error(
        t('A fresh library index can only be started when the existing index file is damaged.')
      );
    }
    const backupPath = await getLibraryStorageBackend().backupAndResetIndex();
    useLibraryStore.setState({
      loaded: false,
      error: null,
      loadFailureKind: null,
      folders: [],
      items: [],
      totalBytes: 0,
      undoDeleteStack: [],
    });
    await this.load();
    return backupPath;
  },

  setFilter(patch: Partial<LibraryFilterState>): void {
    useLibraryStore.setState((prev) => ({
      filters: { ...prev.filters, ...patch },
    }));
  },

  async createFolder(name: string): Promise<LibraryFolder> {
    await this.load();
    assertLibraryWritable();
    const state = useLibraryStore.getState();
    if (state.folders.length >= LIBRARY_LIMITS.maxFolders) {
      throw new Error(
        t('Library supports at most {max} folders.', { max: LIBRARY_LIMITS.maxFolders })
      );
    }
    const now = Date.now();
    const folder: LibraryFolder = {
      id: createLibraryId('fld'),
      name: sanitizeLibraryName(name, 'New Folder'),
      createdAt: now,
      updatedAt: now,
    };
    const prevFolders = state.folders;
    useLibraryStore.setState((prev) => ({ folders: [...prev.folders, folder] }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ folders: prevFolders });
      throw err;
    }
    return folder;
  },

  async renameFolder(folderId: string, name: string): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const clean = sanitizeLibraryName(name, 'Folder');
    const prevFolders = useLibraryStore.getState().folders;
    useLibraryStore.setState((prev) => ({
      folders: prev.folders.map((f) =>
        f.id === folderId ? { ...f, name: clean, updatedAt: Date.now() } : f
      ),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ folders: prevFolders });
      throw err;
    }
  },

  async deleteFolder(folderId: string): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const prevState = useLibraryStore.getState();
    useLibraryStore.setState((prev) => ({
      folders: prev.folders.filter((f) => f.id !== folderId),
      items: prev.items.map((item) =>
        item.folderId === folderId ? { ...item, folderId: null, updatedAt: Date.now() } : item
      ),
      filters:
        prev.filters.folderId === folderId ? { ...prev.filters, folderId: 'all' } : prev.filters,
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({
        folders: prevState.folders,
        items: prevState.items,
        filters: prevState.filters,
      });
      throw err;
    }
  },

  async renameItem(itemId: string, name: string): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const clean = sanitizeLibraryName(name, 'Untitled');
    const prevItems = useLibraryStore.getState().items;
    useLibraryStore.setState((prev) => ({
      items: prev.items.map((i) =>
        i.id === itemId ? { ...i, name: clean, updatedAt: Date.now() } : i
      ),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ items: prevItems });
      throw err;
    }
  },

  async setItemTags(itemId: string, tags: string[]): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const clean = sanitizeLibraryTags(tags);
    const prevItems = useLibraryStore.getState().items;
    useLibraryStore.setState((prev) => ({
      items: prev.items.map((i) =>
        i.id === itemId ? { ...i, tags: clean, updatedAt: Date.now() } : i
      ),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ items: prevItems });
      throw err;
    }
  },

  async setItemFolder(itemId: string, folderId: string | null): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const prevItems = useLibraryStore.getState().items;
    const validFolderId =
      folderId && useLibraryStore.getState().folders.some((f) => f.id === folderId)
        ? folderId
        : null;
    useLibraryStore.setState((prev) => ({
      items: prev.items.map((i) =>
        i.id === itemId ? { ...i, folderId: validFolderId, updatedAt: Date.now() } : i
      ),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ items: prevItems });
      throw err;
    }
  },

  async toggleFavourite(itemId: string): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const prevItems = useLibraryStore.getState().items;
    useLibraryStore.setState((prev) => ({
      items: prev.items.map((i) =>
        i.id === itemId ? { ...i, favourite: !i.favourite, updatedAt: Date.now() } : i
      ),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ items: prevItems });
      throw err;
    }
  },

  async saveSelectedLayersAsTemplate(options?: {
    name?: string;
    folderId?: string | null;
    tags?: string[];
  }): Promise<LibraryItemMeta> {
    await this.load();
    assertLibraryWritable();
    if (useLibraryStore.getState().items.length >= LIBRARY_LIMITS.maxItems) {
      throw new Error(
        t('Library is full ({max} items). Delete unused items first.', {
          max: LIBRARY_LIMITS.maxItems,
        })
      );
    }
    const bridge = getLibraryDocumentBridge();
    const docId = bridge?.getActiveDocumentId();
    if (!bridge || !docId) {
      throw new Error(t('Open a document first to save a layer template.'));
    }
    const sourceLayers = collectTemplateSourceLayers(
      bridge.getLayers(),
      bridge.getSelectedLayerIds(),
      bridge.getActiveLayerId()
    );
    const { meta, payloadBytes } = await captureLayerTemplate({
      docId,
      name: options?.name ?? sourceLayers[0]?.name ?? 'Layer Template',
      sourceLayers,
      sourceDimensions: bridge.getDimensions(),
      folderId: options?.folderId ?? null,
      tags: options?.tags ?? [],
    });

    const backend = getLibraryStorageBackend();
    const prevTotalBytes = useLibraryStore.getState().totalBytes;
    const totalBytes = await backend.writeAsset(meta.assetId!, meta.assetExt!, payloadBytes);
    try {
      useLibraryStore.setState((prev) => ({
        items: [meta, ...prev.items],
        totalBytes,
      }));
      await persistCurrentIndex();
    } catch (err) {
      await backend.deleteAsset(meta.assetId!, meta.assetExt!).catch(() => {});
      useLibraryStore.setState((prev) => ({
        items: prev.items.filter((i) => i.id !== meta.id),
        totalBytes: prevTotalBytes,
      }));
      throw err;
    }
    return meta;
  },

  async addImageBytes(options: {
    name: string;
    bytes: Uint8Array;
    folderId?: string | null;
    tags?: string[];
    seamless?: boolean;
  }): Promise<LibraryItemMeta> {
    await this.load();
    assertLibraryWritable();
    if (useLibraryStore.getState().items.length >= LIBRARY_LIMITS.maxItems) {
      throw new Error(
        t('Library is full ({max} items). Delete unused items first.', {
          max: LIBRARY_LIMITS.maxItems,
        })
      );
    }
    if (options.bytes.byteLength === 0) {
      throw new Error(t('The image file is empty. Nothing was changed.'));
    }
    if (options.bytes.byteLength > LIBRARY_LIMITS.maxAssetBytes) {
      throw new Error(t('Image exceeds the 32 MB library item limit. Nothing was changed.'));
    }
    const header = inspectImageHeader(options.bytes);
    const thumbnailDataUrl = await makeImageThumbnailDataUrl(options.bytes, header.mimeType);
    const now = Date.now();
    const meta: LibraryItemMeta = {
      id: createLibraryId('item'),
      kind: 'image',
      name: sanitizeLibraryName(options.name, 'Image'),
      folderId: options.folderId ?? null,
      tags: sanitizeLibraryTags(options.tags),
      favourite: false,
      thumbnailDataUrl,
      createdAt: now,
      updatedAt: now,
      byteSize: options.bytes.byteLength,
      assetId: createLibraryId('ast'),
      assetExt: 'bin',
      width: header.width,
      height: header.height,
      mimeType: header.mimeType,
      seamless: options.seamless ?? true,
    };

    const backend = getLibraryStorageBackend();
    const prevTotalBytes = useLibraryStore.getState().totalBytes;
    const totalBytes = await backend.writeAsset(meta.assetId!, meta.assetExt!, options.bytes);
    try {
      useLibraryStore.setState((prev) => ({
        items: [meta, ...prev.items],
        totalBytes,
      }));
      await persistCurrentIndex();
    } catch (err) {
      await backend.deleteAsset(meta.assetId!, meta.assetExt!).catch(() => {});
      useLibraryStore.setState((prev) => ({
        items: prev.items.filter((i) => i.id !== meta.id),
        totalBytes: prevTotalBytes,
      }));
      throw err;
    }
    return meta;
  },

  async linkBrushTip(
    tipLink: LibraryBrushTipLink,
    name?: string,
    options?: { folderId?: string | null; tags?: string[] }
  ): Promise<LibraryItemMeta> {
    await this.load();
    assertLibraryWritable();
    const cleanLink = sanitizeBrushTipLink(tipLink);
    if (!cleanLink) {
      throw new Error(t('Invalid brush tip link.'));
    }
    const existing = useLibraryStore.getState().items.find(
      (i) =>
        i.kind === 'brush-tip' &&
        i.tipLink?.source === cleanLink.source &&
        i.tipLink?.tipId === cleanLink.tipId
    );
    if (existing) return existing;

    if (useLibraryStore.getState().items.length >= LIBRARY_LIMITS.maxItems) {
      throw new Error(
        t('Library is full ({max} items). Delete unused items first.', {
          max: LIBRARY_LIMITS.maxItems,
        })
      );
    }
    const resolved = resolveLibraryBrushTip(cleanLink);
    const now = Date.now();
    const meta: LibraryItemMeta = {
      id: createLibraryId('item'),
      kind: 'brush-tip',
      name: sanitizeLibraryName(name ?? resolved.name, 'Brush Tip'),
      folderId: options?.folderId ?? null,
      tags: sanitizeLibraryTags(options?.tags),
      favourite: false,
      thumbnailDataUrl: '',
      createdAt: now,
      updatedAt: now,
      byteSize: 0,
      tipLink: cleanLink,
    };
    const prevItems = useLibraryStore.getState().items;
    useLibraryStore.setState((prev) => ({
      items: [meta, ...prev.items],
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({ items: prevItems });
      throw err;
    }
    return meta;
  },

  async insertTemplateItem(
    itemId: string,
    options?: { scaleToCanvas?: boolean }
  ): Promise<void> {
    const item = useLibraryStore.getState().items.find((i) => i.id === itemId);
    if (!item || item.kind !== 'layer-template' || !item.assetId || !item.assetExt) {
      throw new Error(t('Layer template not found.'));
    }
    const bridge = getLibraryDocumentBridge();
    const docId = bridge?.getActiveDocumentId();
    if (!bridge || !docId) {
      throw new Error(t('Open a document first to insert a layer template.'));
    }
    const bytes = await getLibraryStorageBackend().readAsset(item.assetId, item.assetExt);
    if (!bytes) {
      throw new Error(
        t('The template data file is missing from the library folder. Nothing was changed.')
      );
    }
    const payload = sanitizeLayerTemplatePayload(
      safeJsonParse(new TextDecoder().decode(bytes))
    ) as LibraryLayerTemplatePayload;
    await insertLayerTemplateIntoDocument(docId, payload, bridge, {
      scaleToCanvas: options?.scaleToCanvas,
      templateName: item.name,
    });
  },

  async placeImageItem(
    itemId: string,
    options?: { scaleToCanvas?: boolean }
  ): Promise<string> {
    const item = useLibraryStore.getState().items.find((i) => i.id === itemId);
    if (!item || item.kind !== 'image' || !item.assetId || !item.assetExt) {
      throw new Error(t('Library image not found.'));
    }
    const bridge = getLibraryDocumentBridge();
    const docId = bridge?.getActiveDocumentId();
    if (!bridge || !docId) {
      throw new Error(t('Open a document first to place an image.'));
    }
    const bytes = await getLibraryStorageBackend().readAsset(item.assetId, item.assetExt);
    if (!bytes) {
      throw new Error(
        t('The image file is missing from the library folder. Nothing was changed.')
      );
    }
    return placeLibraryImageOnLayer(docId, item, bytes, bridge, {
      scaleToCanvas: options?.scaleToCanvas,
    });
  },

  async applyImageAsFillTexture(itemId: string): Promise<string> {
    const item = useLibraryStore.getState().items.find((i) => i.id === itemId);
    if (!item || item.kind !== 'image' || !item.assetId || !item.assetExt) {
      throw new Error(t('Library image not found.'));
    }
    const bridge = getLibraryDocumentBridge();
    const docId = bridge?.getActiveDocumentId();
    if (!bridge || !docId) {
      throw new Error(t('Open a document first to apply a repeating fill texture.'));
    }
    const bytes = await getLibraryStorageBackend().readAsset(item.assetId, item.assetExt);
    if (!bytes) {
      throw new Error(
        t('The image file is missing from the library folder. Nothing was changed.')
      );
    }
    return applyLibraryImageAsRepeatingFill(docId, item, bytes, bridge, {
      seamless: item.seamless ?? true,
      flatten: false,
    });
  },

  applyBrushTipItem(itemId: string): { ok: boolean; error?: string } {
    const item = useLibraryStore.getState().items.find((i) => i.id === itemId);
    if (!item || item.kind !== 'brush-tip' || !item.tipLink) {
      return { ok: false, error: t('Brush tip link not found.') };
    }
    return applyLibraryBrushTip(item.tipLink);
  },

  async deleteItem(itemId: string): Promise<void> {
    await this.load();
    assertLibraryWritable();
    const state = useLibraryStore.getState();
    const item = state.items.find((i) => i.id === itemId);
    if (!item) return;

    const backend = getLibraryStorageBackend();
    let assetBytes: Uint8Array | null = null;
    if (item.assetId && item.assetExt) {
      assetBytes = await backend.readAsset(item.assetId, item.assetExt).catch(() => null);
    }

    const prevItems = state.items;
    const prevTotalBytes = state.totalBytes;
    const prevUndoStack = state.undoDeleteStack;
    const nextItems = state.items.filter((i) => i.id !== itemId);
    const record: DeletedLibraryRecord = {
      item,
      assetBytes,
      deletedAt: Date.now(),
    };

    useLibraryStore.setState((prev) => ({
      items: nextItems,
      totalBytes: sumItemBytes(nextItems),
      undoDeleteStack: pushUndoDeleteRecord(prev.undoDeleteStack, record),
    }));
    try {
      await persistCurrentIndex();
    } catch (err) {
      useLibraryStore.setState({
        items: prevItems,
        totalBytes: prevTotalBytes,
        undoDeleteStack: prevUndoStack,
      });
      throw err;
    }
    if (item.assetId && item.assetExt) {
      await backend.deleteAsset(item.assetId, item.assetExt).catch(() => {});
    }
  },

  async undoLastDelete(): Promise<LibraryItemMeta | null> {
    await this.load();
    assertLibraryWritable();
    const state = useLibraryStore.getState();
    const latest = state.undoDeleteStack[0];
    if (!latest) return null;

    const backend = getLibraryStorageBackend();
    let wroteAsset = false;
    if (latest.item.assetId && latest.item.assetExt && latest.assetBytes) {
      await backend.writeAsset(latest.item.assetId, latest.item.assetExt, latest.assetBytes);
      wroteAsset = true;
    }

    const restoredFolderId =
      latest.item.folderId && state.folders.some((f) => f.id === latest.item.folderId)
        ? latest.item.folderId
        : null;
    const restoredItem: LibraryItemMeta = { ...latest.item, folderId: restoredFolderId };

    const prevItems = state.items;
    const prevTotalBytes = state.totalBytes;
    const prevUndoStack = state.undoDeleteStack;

    useLibraryStore.setState((prev) => {
      const nextItems = [restoredItem, ...prev.items.filter((i) => i.id !== restoredItem.id)];
      return {
        items: nextItems,
        totalBytes: sumItemBytes(nextItems),
        undoDeleteStack: prev.undoDeleteStack.slice(1),
      };
    });
    try {
      await persistCurrentIndex();
    } catch (err) {
      if (wroteAsset && latest.item.assetId && latest.item.assetExt) {
        await backend.deleteAsset(latest.item.assetId, latest.item.assetExt).catch(() => {});
      }
      useLibraryStore.setState({
        items: prevItems,
        totalBytes: prevTotalBytes,
        undoDeleteStack: prevUndoStack,
      });
      throw err;
    }
    return restoredItem;
  },

  async exportItems(itemIds?: readonly string[]): Promise<{
    bytes: Uint8Array;
    suggestedFileName: string;
  }> {
    await this.load();
    assertLibraryWritable();
    const { items, folders } = useLibraryStore.getState();
    const selected =
      itemIds && itemIds.length > 0
        ? items.filter((i) => itemIds.includes(i.id))
        : items;
    const backend = getLibraryStorageBackend();
    const bytes = await exportLibraryBundle(selected, folders, (id, ext: LibraryAssetExt) =>
      backend.readAsset(id, ext)
    );
    const baseName =
      selected.length === 1
        ? selected[0].name.replace(/[^A-Za-z0-9._ -]/g, '').trim() || 'library-item'
        : 'aniframe-library';
    return { bytes, suggestedFileName: `${baseName}.inklib` };
  },

  async importBundleBytes(
    rawBytes: Uint8Array,
    _fileName?: string
  ): Promise<{ importedCount: number; warnings: string[] }> {
    await this.load();
    assertLibraryWritable();
    const parsed = parseUntrustedLibraryBundle(rawBytes);
    const state = useLibraryStore.getState();

    if (state.items.length + parsed.entries.length > LIBRARY_LIMITS.maxItems) {
      throw new Error(
        t(
          'Importing {count} item(s) would exceed the {max}-item library limit. Nothing was changed.',
          { count: parsed.entries.length, max: LIBRARY_LIMITS.maxItems }
        )
      );
    }

    const backend = getLibraryStorageBackend();
    const writtenAssets: Array<{ id: string; ext: LibraryAssetExt }> = [];
    let totalBytes = state.totalBytes;
    const addedFolderIds = new Set<string>();
    const addedItemIds = new Set<string>();
    const prevTotalBytes = state.totalBytes;

    try {
      for (const entry of parsed.entries) {
        if (entry.meta.assetId && entry.meta.assetExt && entry.payloadBytes) {
          totalBytes = await backend.writeAsset(
            entry.meta.assetId,
            entry.meta.assetExt,
            entry.payloadBytes
          );
          writtenAssets.push({ id: entry.meta.assetId, ext: entry.meta.assetExt });
        }
      }

      const existingFolders = [...useLibraryStore.getState().folders];
      const availableFolderSlots = Math.max(0, LIBRARY_LIMITS.maxFolders - existingFolders.length);
      const addedFolders = parsed.folders.slice(0, availableFolderSlots);
      for (const f of addedFolders) addedFolderIds.add(f.id);
      const allowedFolderIds = new Set([...existingFolders, ...addedFolders].map((f) => f.id));

      const importedMetas = parsed.entries.map((e) => {
        addedItemIds.add(e.meta.id);
        return {
          ...e.meta,
          folderId: e.meta.folderId && allowedFolderIds.has(e.meta.folderId) ? e.meta.folderId : null,
        };
      });

      useLibraryStore.setState((prev) => ({
        folders: [...prev.folders, ...addedFolders],
        items: [...importedMetas, ...prev.items],
        totalBytes,
      }));
      await persistCurrentIndex();
      return { importedCount: importedMetas.length, warnings: parsed.warnings };
    } catch (err) {
      // Roll back written asset files AND in-memory items/folders so failed imports leave library clean
      for (const w of writtenAssets) {
        await backend.deleteAsset(w.id, w.ext).catch(() => {});
      }
      if (addedItemIds.size > 0 || addedFolderIds.size > 0) {
        useLibraryStore.setState((prev) => ({
          folders: prev.folders.filter((f) => !addedFolderIds.has(f.id)),
          items: prev.items.filter((i) => !addedItemIds.has(i.id)),
          totalBytes: prevTotalBytes,
        }));
      }
      throw err;
    }
  },
};
