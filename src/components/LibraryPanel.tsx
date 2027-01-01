import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Brush,
  Check,
  Download,
  Folder,
  FolderPlus,
  Grid2x2,
  Image as ImageIcon,
  Layers,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Tag,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { BUILTIN_TIP_TILES, useUserTips } from '../utils/brushTipLibrary';
import {
  LIBRARY_FILE_EXTENSION,
  LIBRARY_LIMITS,
  type LibraryItemKind,
  type LibraryItemMeta,
} from '../utils/libraryTypes';
import { resolveLibraryBrushTip } from '../utils/libraryLayerOps';
import {
  filterLibraryItems,
  libraryStoreActions,
  useLibraryStore,
} from '../stores/useLibraryStore';
import { uiStoreActions } from '../stores/useUiStore';
import { saveFileWithDialog } from '../utils/fileSaveDialog';

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const LibraryPanel: React.FC = React.memo(() => {
  const { t } = useI18n();
  const loaded = useLibraryStore((s) => s.loaded);
  const loading = useLibraryStore((s) => s.loading);
  const loadError = useLibraryStore((s) => s.error);
  const loadFailureKind = useLibraryStore((s) => s.loadFailureKind);
  const folders = useLibraryStore((s) => s.folders);
  const items = useLibraryStore((s) => s.items);
  const filters = useLibraryStore((s) => s.filters);
  const undoDeleteStack = useLibraryStore((s) => s.undoDeleteStack);
  const totalBytes = useLibraryStore((s) => s.totalBytes);
  const userTips = useUserTips();

  const [busyId, setBusyId] = useState<string | null>(null);
  const [scaleToCanvas, setScaleToCanvas] = useState(false);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [showTipLinker, setShowTipLinker] = useState(false);
  const [editingTagsItemId, setEditingTagsItemId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [renamingItemId, setRenamingItemId] = useState<string | null>(null);
  const [renameItemDraft, setRenameItemDraft] = useState('');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameFolderDraft, setRenameFolderDraft] = useState('');
  const [importWarnings, setImportWarnings] = useState<string[]>([]);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const bundleInputRef = useRef<HTMLInputElement>(null);

  const writeBlocked = !loaded || loadFailureKind !== null;

  useEffect(() => {
    if (!loaded && loadFailureKind === null) void libraryStoreActions.load();
  }, [loaded, loadFailureKind]);

  const visibleItems = useMemo(
    () => filterLibraryItems(items, folders, filters),
    [items, folders, filters]
  );

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const tag of item.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag]) => tag)
      .slice(0, 24);
  }, [items]);

  const activeFolderIdForNew =
    filters.folderId !== 'all' && filters.folderId !== 'unfiled' ? filters.folderId : null;

  const handleRetryLoad = useCallback(async () => {
    await libraryStoreActions.retryLoad();
  }, []);

  const handleResetCorruptIndex = useCallback(async () => {
    const confirmed = await uiStoreActions.confirmDialog({
      title: t('Start fresh index'),
      message: t(
        'Keep the damaged index file renamed beside it and start a fresh empty library index? Your saved asset files stay in the library folder.'
      ),
      variant: 'danger',
      confirmLabel: t('Start fresh index'),
    });
    if (!confirmed) return;
    setBusyId('__reset_index__');
    try {
      await libraryStoreActions.resetCorruptIndexWithBackup();
      uiStoreActions.showToast(
        t('Started a fresh library index. The damaged index was kept renamed beside it.')
      );
    } catch (err) {
      uiStoreActions.showToast(
        err instanceof Error ? err.message : t('Could not reset library index.')
      );
    } finally {
      setBusyId(null);
    }
  }, [t]);

  const handleClearFilters = useCallback(() => {
    libraryStoreActions.setFilter({
      searchQuery: '',
      kind: 'all',
      folderId: 'all',
      tag: null,
      favouritesOnly: false,
    });
  }, []);

  const handleSaveTemplate = useCallback(async () => {
    setBusyId('__save_tpl__');
    try {
      const saved = await libraryStoreActions.saveSelectedLayersAsTemplate({
        folderId: activeFolderIdForNew,
      });
      uiStoreActions.showToast(t('Saved "{name}" to Library', { name: saved.name }));
    } catch (err) {
      uiStoreActions.showToast(
        err instanceof Error ? err.message : t('Could not save layer template.')
      );
    } finally {
      setBusyId(null);
    }
  }, [activeFolderIdForNew, t]);

  const handleImportImageFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      setBusyId('__import_img__');
      try {
        let added = 0;
        for (const file of Array.from(files)) {
          const buf = new Uint8Array(await file.arrayBuffer());
          const baseName = file.name.replace(/\.[a-z0-9]+$/i, '').trim() || 'Image';
          await libraryStoreActions.addImageBytes({
            name: baseName,
            bytes: buf,
            folderId: activeFolderIdForNew,
          });
          added += 1;
        }
        if (added > 0) {
          uiStoreActions.showToast(t('Added {n} image(s) to Library', { n: added }));
        }
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not import image.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [activeFolderIdForNew, t]
  );

  const handleImportBundleFile = useCallback(
    async (files: FileList | null) => {
      const file = files?.[0];
      if (!file) return;
      setBusyId('__import_bundle__');
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const res = await libraryStoreActions.importBundleBytes(bytes, file.name);
        setImportWarnings(res.warnings);
        if (res.warnings.length > 0) {
          uiStoreActions.showToast(
            t('Imported {n} item(s) to Library ({skipped} skipped — see warnings)', {
              n: res.importedCount,
              skipped: res.warnings.length,
            })
          );
        } else {
          uiStoreActions.showToast(t('Imported {n} item(s) to Library', { n: res.importedCount }));
        }
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not import library file.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [t]
  );

  const handleExport = useCallback(
    async (itemIds?: string[]) => {
      setBusyId(itemIds?.length === 1 ? itemIds[0] : '__export__');
      try {
        const { bytes, suggestedFileName } = await libraryStoreActions.exportItems(itemIds);
        const res = await saveFileWithDialog({
          data: bytes,
          suggestedName: suggestedFileName,
          mimeType: 'application/octet-stream',
          description: t('Aniframe Library'),
          extensions: [LIBRARY_FILE_EXTENSION],
          category: 'other',
          title: t('Export Library'),
        });
        if (res.saved) {
          uiStoreActions.showToast(t('Exported {name}', { name: res.fileName }));
        }
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not export library.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [t]
  );

  const handleCreateFolder = useCallback(async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    try {
      const created = await libraryStoreActions.createFolder(trimmed);
      setNewFolderName('');
      setShowNewFolder(false);
      libraryStoreActions.setFilter({ folderId: created.id });
    } catch (err) {
      uiStoreActions.showToast(err instanceof Error ? err.message : t('Could not create folder.'));
    }
  }, [newFolderName, t]);

  const handleCommitRenameFolder = useCallback(
    async (folderId: string) => {
      const trimmed = renameFolderDraft.trim();
      if (!trimmed) {
        setRenamingFolderId(null);
        return;
      }
      try {
        await libraryStoreActions.renameFolder(folderId, trimmed);
        setRenamingFolderId(null);
        setRenameFolderDraft('');
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not rename folder.')
        );
      }
    },
    [renameFolderDraft, t]
  );

  const handleCommitRenameItem = useCallback(
    async (itemId: string) => {
      const trimmed = renameItemDraft.trim();
      if (!trimmed) {
        setRenamingItemId(null);
        return;
      }
      try {
        await libraryStoreActions.renameItem(itemId, trimmed);
        setRenamingItemId(null);
        setRenameItemDraft('');
      } catch (err) {
        uiStoreActions.showToast(err instanceof Error ? err.message : t('Could not rename item.'));
      }
    },
    [renameItemDraft, t]
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string, folderName: string) => {
      const confirmed = await uiStoreActions.confirmDialog({
        title: t('Delete Folder'),
        message: t('Delete folder "{name}"? Its items will stay in Unfiled.', {
          name: folderName,
        }),
        variant: 'danger',
        confirmLabel: t('Delete'),
      });
      if (!confirmed) return;
      try {
        await libraryStoreActions.deleteFolder(folderId);
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not delete folder.')
        );
      }
    },
    [t]
  );

  const handleDeleteItem = useCallback(
    async (item: LibraryItemMeta) => {
      const confirmed = await uiStoreActions.confirmDialog({
        title: t('Delete Library Item'),
        message: t('Delete "{name}" from Library? You can undo this during this session.', {
          name: item.name,
        }),
        variant: 'danger',
        confirmLabel: t('Delete'),
      });
      if (!confirmed) return;
      try {
        await libraryStoreActions.deleteItem(item.id);
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not delete library item.')
        );
      }
    },
    [t]
  );

  const handleUndoDelete = useCallback(async () => {
    try {
      const restored = await libraryStoreActions.undoLastDelete();
      if (restored) {
        uiStoreActions.showToast(t('Restored "{name}"', { name: restored.name }));
      }
    } catch (err) {
      uiStoreActions.showToast(
        err instanceof Error ? err.message : t('Could not restore library item.')
      );
    }
  }, [t]);

  const handleInsertTemplate = useCallback(
    async (item: LibraryItemMeta) => {
      setBusyId(item.id);
      try {
        await libraryStoreActions.insertTemplateItem(item.id, { scaleToCanvas });
        uiStoreActions.showToast(t('Inserted "{name}"', { name: item.name }));
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not insert layer template.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [scaleToCanvas, t]
  );

  const handlePlaceImage = useCallback(
    async (item: LibraryItemMeta) => {
      setBusyId(item.id);
      try {
        await libraryStoreActions.placeImageItem(item.id, { scaleToCanvas });
        uiStoreActions.showToast(t('Placed "{name}" as a layer', { name: item.name }));
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not place image on layer.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [scaleToCanvas, t]
  );

  const handleUseImageAsFillTexture = useCallback(
    async (item: LibraryItemMeta) => {
      setBusyId(item.id);
      try {
        await libraryStoreActions.applyImageAsFillTexture(item.id);
        uiStoreActions.showToast(t('Applied "{name}" as repeating fill texture', { name: item.name }));
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not apply fill texture.')
        );
      } finally {
        setBusyId(null);
      }
    },
    [t]
  );

  const handleApplyTip = useCallback(
    (item: LibraryItemMeta) => {
      const res = libraryStoreActions.applyBrushTipItem(item.id);
      if (res.ok) {
        uiStoreActions.showToast(t('Applied brush tip "{name}"', { name: item.name }));
      } else if (res.error) {
        uiStoreActions.showToast(res.error);
      }
    },
    [t]
  );

  const handleCommitTags = useCallback(
    async (itemId: string) => {
      const parsed = tagDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        await libraryStoreActions.setItemTags(itemId, parsed);
        setEditingTagsItemId(null);
        setTagDraft('');
      } catch (err) {
        uiStoreActions.showToast(
          err instanceof Error ? err.message : t('Could not update tags.')
        );
      }
    },
    [tagDraft, t]
  );

  const kindTabs: ReadonlyArray<{ id: 'all' | LibraryItemKind; label: string }> = useMemo(
    () => [
      { id: 'all', label: t('All') },
      { id: 'layer-template', label: t('Templates') },
      { id: 'image', label: t('Images') },
      { id: 'brush-tip', label: t('Brush Tips') },
    ],
    [t]
  );

  const latestDeleted = undoDeleteStack[0] ?? null;

  return (
    <div
      data-testid="library-panel"
      className="flex flex-col h-full min-h-0 overflow-y-auto bg-ui-panel text-ui-primary text-[11px] select-none"
    >
      {/* Hidden file pickers */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleImportImageFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={bundleInputRef}
        type="file"
        accept={`.${LIBRARY_FILE_EXTENSION},.json`}
        className="hidden"
        onChange={(e) => {
          void handleImportBundleFile(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Search + Favourites + Import/Export */}
      <div className="p-2 border-b border-ui-subtle space-y-1.5 shrink-0">
        <div className="flex items-center gap-1">
          <div className="relative flex-1 min-w-0">
            <Search className="w-3 h-3 text-ui-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              data-testid="library-search-input"
              value={filters.searchQuery}
              onChange={(e) => libraryStoreActions.setFilter({ searchQuery: e.target.value })}
              placeholder={t('Search library...')}
              className="w-full h-6 pl-6 pr-7 rounded-ui-xs bg-ui-input border border-ui-subtle text-[11px] text-ui-primary placeholder:text-ui-muted focus:outline-none focus:border-ui-accent"
            />
            {filters.searchQuery && (
              <button
                type="button"
                aria-label={t('Clear search')}
                onClick={() => libraryStoreActions.setFilter({ searchQuery: '' })}
                className="absolute right-0 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-ui-muted hover:text-ui-primary cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            data-testid="library-favourites-filter"
            aria-label={t('Favourites only')}
            aria-pressed={filters.favouritesOnly}
            title={t('Favourites only')}
            onClick={() =>
              libraryStoreActions.setFilter({ favouritesOnly: !filters.favouritesOnly })
            }
            className={`min-w-6 h-6 px-1.5 rounded-ui-xs border flex items-center justify-center gap-1 cursor-pointer transition-colors ${
              filters.favouritesOnly
                ? 'bg-ui-accent/20 border-ui-accent text-ui-accent'
                : 'bg-ui-control border-ui-subtle text-ui-muted hover:text-ui-primary'
            }`}
          >
            <Star className={`w-3 h-3 ${filters.favouritesOnly ? 'fill-current' : ''}`} />
          </button>
          <button
            type="button"
            data-testid="library-import-bundle"
            aria-label={t('Import Library (.inklib)')}
            title={t('Import Library (.inklib)')}
            disabled={busyId !== null || writeBlocked}
            onClick={() => bundleInputRef.current?.click()}
            className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-control border border-ui-subtle text-ui-muted hover:text-ui-primary disabled:opacity-40 flex items-center justify-center cursor-pointer"
          >
            <Upload className="w-3 h-3" />
          </button>
          <button
            type="button"
            data-testid="library-export-set"
            aria-label={t('Export visible set (.inklib)')}
            title={t('Export visible set (.inklib)')}
            disabled={busyId !== null || writeBlocked || visibleItems.length === 0}
            onClick={() => void handleExport(visibleItems.map((i) => i.id))}
            className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-control border border-ui-subtle text-ui-muted hover:text-ui-primary disabled:opacity-40 flex items-center justify-center cursor-pointer"
          >
            <Download className="w-3 h-3" />
          </button>
        </div>

        {/* Kind tabs */}
        <div className="flex flex-wrap items-center gap-1">
          {kindTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={`library-tab-${tab.id}`}
              aria-pressed={filters.kind === tab.id}
              onClick={() => libraryStoreActions.setFilter({ kind: tab.id })}
              className={`flex-auto min-w-6 h-6 px-1.5 whitespace-nowrap rounded-ui-xs text-[10px] font-medium cursor-pointer transition-colors ${
                filters.kind === tab.id
                  ? 'bg-ui-accent text-ui-accent-contrast'
                  : 'bg-ui-control text-ui-muted hover:text-ui-primary'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Add actions */}
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="library-save-template"
            disabled={busyId !== null || writeBlocked}
            onClick={() => void handleSaveTemplate()}
            className="min-w-6 h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle flex items-center gap-1 text-[10px] cursor-pointer disabled:opacity-40"
          >
            <Layers className="w-3 h-3" />
            <span>{t('Save Layers')}</span>
          </button>
          <button
            type="button"
            data-testid="library-add-image"
            disabled={busyId !== null || writeBlocked}
            onClick={() => imageInputRef.current?.click()}
            className="min-w-6 h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle flex items-center gap-1 text-[10px] cursor-pointer disabled:opacity-40"
          >
            <ImageIcon className="w-3 h-3" />
            <span>{t('Add Image')}</span>
          </button>
          <button
            type="button"
            data-testid="library-link-tip-toggle"
            aria-pressed={showTipLinker}
            disabled={writeBlocked}
            onClick={() => setShowTipLinker((v) => !v)}
            className={`min-w-6 h-6 px-2 rounded-ui-xs border flex items-center gap-1 text-[10px] cursor-pointer disabled:opacity-40 ${
              showTipLinker
                ? 'bg-ui-accent/20 border-ui-accent text-ui-accent'
                : 'bg-ui-control hover:bg-ui-control-hover border-ui-subtle'
            }`}
          >
            <Link2 className="w-3 h-3" />
            <span>{t('Link Tip')}</span>
          </button>
          <label className="ml-auto min-h-6 flex items-center gap-1 text-[10px] text-ui-muted cursor-pointer">
            <input
              type="checkbox"
              data-testid="library-scale-to-fit"
              checked={scaleToCanvas}
              onChange={(e) => setScaleToCanvas(e.target.checked)}
              className="accent-ui-accent"
            />
            <span>{t('Scale to fit')}</span>
          </label>
        </div>

        {/* Inline Brush Tip Linker (links to existing brushTipLibrary, never copies pixels) */}
        {showTipLinker && !writeBlocked && (
          <div
            data-testid="library-tip-linker"
            className="p-1.5 rounded-ui-xs bg-ui-header border border-ui-subtle space-y-1"
          >
            <div className="text-[10px] text-ui-muted">
              {t('Link a tip from Tip Library (no copy stored):')}
            </div>
            <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
              {BUILTIN_TIP_TILES.map((tile) => (
                <button
                  key={`builtin-${tile.id}`}
                  type="button"
                  onClick={() => {
                    void libraryStoreActions
                      .linkBrushTip(
                        { source: 'builtin', tipId: tile.id },
                        tile.label,
                        { folderId: activeFolderIdForNew }
                      )
                      .then(() => setShowTipLinker(false))
                      .catch((err) => {
                        uiStoreActions.showToast(
                          err instanceof Error ? err.message : t('Could not link brush tip.')
                        );
                      });
                  }}
                  className="min-w-6 h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] cursor-pointer"
                >
                  {t(tile.label)}
                </button>
              ))}
              {userTips.map((tip) => (
                <button
                  key={`user-${tip.id}`}
                  type="button"
                  onClick={() => {
                    void libraryStoreActions
                      .linkBrushTip(
                        { source: 'user', tipId: tip.id },
                        tip.name,
                        { folderId: activeFolderIdForNew }
                      )
                      .then(() => setShowTipLinker(false))
                      .catch((err) => {
                        uiStoreActions.showToast(
                          err instanceof Error ? err.message : t('Could not link brush tip.')
                        );
                      });
                  }}
                  className="min-w-6 h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] cursor-pointer"
                >
                  {tip.name}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Folder bar */}
      <div className="px-2 py-1 border-b border-ui-subtle flex flex-wrap items-center gap-1 shrink-0">
        <button
          type="button"
          aria-pressed={filters.folderId === 'all'}
          onClick={() => libraryStoreActions.setFilter({ folderId: 'all' })}
          className={`min-w-6 h-6 px-2 rounded-ui-xs text-[10px] cursor-pointer ${
            filters.folderId === 'all'
              ? 'bg-ui-accent/20 text-ui-accent font-medium'
              : 'text-ui-muted hover:text-ui-primary'
          }`}
        >
          {t('All')}
        </button>
        <button
          type="button"
          aria-pressed={filters.folderId === 'unfiled'}
          onClick={() => libraryStoreActions.setFilter({ folderId: 'unfiled' })}
          className={`min-w-6 h-6 px-2 rounded-ui-xs text-[10px] cursor-pointer ${
            filters.folderId === 'unfiled'
              ? 'bg-ui-accent/20 text-ui-accent font-medium'
              : 'text-ui-muted hover:text-ui-primary'
          }`}
        >
          {t('Unfiled')}
        </button>
        {folders.map((folder) =>
          renamingFolderId === folder.id ? (
            <div key={folder.id} className="inline-flex items-center gap-1">
              <input
                type="text"
                data-testid="library-rename-folder-input"
                aria-label={t('Rename folder')}
                value={renameFolderDraft}
                onChange={(e) => setRenameFolderDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCommitRenameFolder(folder.id);
                  if (e.key === 'Escape') setRenamingFolderId(null);
                }}
                className="w-24 h-6 px-1.5 rounded-ui-xs bg-ui-input border border-ui-accent text-[10px] focus:outline-none"
              />
              <button
                type="button"
                data-testid="library-rename-folder-save"
                aria-label={t('OK')}
                onClick={() => void handleCommitRenameFolder(folder.id)}
                className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] flex items-center justify-center cursor-pointer"
              >
                <Check className="w-3 h-3" />
              </button>
              <button
                type="button"
                aria-label={t('Cancel')}
                onClick={() => setRenamingFolderId(null)}
                className="min-w-6 h-6 px-1 rounded-ui-xs bg-ui-control border border-ui-subtle text-ui-muted hover:text-ui-primary flex items-center justify-center cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ) : (
            <div key={folder.id} className="inline-flex items-center gap-0.5">
              <button
                type="button"
                data-testid={`library-folder-${folder.id}`}
                aria-pressed={filters.folderId === folder.id}
                onClick={() => libraryStoreActions.setFilter({ folderId: folder.id })}
                className={`min-w-6 h-6 px-2 rounded-ui-xs text-[10px] inline-flex items-center gap-1 cursor-pointer ${
                  filters.folderId === folder.id
                    ? 'bg-ui-accent/20 text-ui-accent font-medium'
                    : 'text-ui-muted hover:text-ui-primary'
                }`}
              >
                <Folder className="w-3 h-3" />
                <span>{folder.name}</span>
              </button>
              {filters.folderId === folder.id && !writeBlocked && (
                <>
                  <button
                    type="button"
                    data-testid={`library-rename-folder-${folder.id}`}
                    aria-label={t('Rename folder')}
                    title={t('Rename folder')}
                    onClick={() => {
                      setRenamingFolderId(folder.id);
                      setRenameFolderDraft(folder.name);
                    }}
                    className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('Delete Folder')}
                    title={t('Delete Folder')}
                    onClick={() => void handleDeleteFolder(folder.id, folder.name)}
                    className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-danger cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          )
        )}
        {showNewFolder && !writeBlocked ? (
          <div className="inline-flex items-center gap-1">
            <input
              type="text"
              data-testid="library-new-folder-input"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateFolder();
                if (e.key === 'Escape') setShowNewFolder(false);
              }}
              placeholder={t('Folder name')}
              className="w-24 h-6 px-1.5 rounded-ui-xs bg-ui-input border border-ui-accent text-[10px] focus:outline-none"
            />
            <button
              type="button"
              aria-label={t('New Folder')}
              onClick={() => void handleCreateFolder()}
              className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] flex items-center justify-center cursor-pointer"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-testid="library-new-folder-btn"
            aria-label={t('New Folder')}
            title={t('New Folder')}
            disabled={writeBlocked}
            onClick={() => setShowNewFolder(true)}
            className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary disabled:opacity-40 cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Tag filter strip */}
      {allTags.length > 0 && (
        <div className="px-2 py-1 border-b border-ui-subtle flex flex-wrap items-center gap-1 shrink-0">
          <Tag className="w-3 h-3 text-ui-muted shrink-0" />
          {allTags.map((tag) => {
            const active = filters.tag?.toLowerCase() === tag.toLowerCase();
            return (
              <button
                key={tag}
                type="button"
                aria-pressed={active}
                onClick={() => libraryStoreActions.setFilter({ tag: active ? null : tag })}
                className={`min-w-6 h-6 px-2 rounded-full text-[10px] cursor-pointer ${
                  active
                    ? 'bg-ui-accent text-ui-accent-contrast'
                    : 'bg-ui-control text-ui-muted hover:text-ui-primary'
                }`}
              >
                #{tag}
              </button>
            );
          })}
        </div>
      )}

      {/* Import Warnings Banner */}
      {importWarnings.length > 0 && (
        <div
          data-testid="library-import-warnings"
          className="px-2 py-1.5 bg-ui-header border-b border-ui-subtle space-y-1 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-medium text-ui-primary inline-flex items-center gap-1">
              <AlertTriangle className="w-3 h-3 text-ui-accent shrink-0" />
              <span>{t('Import warnings')}</span>
            </span>
            <button
              type="button"
              aria-label={t('Dismiss error')}
              onClick={() => setImportWarnings([])}
              className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
          <ul className="space-y-0.5 max-h-24 overflow-y-auto text-[10px] text-ui-muted">
            {importWarnings.map((warning, idx) => (
              <li key={idx} className="break-words">
                • {warning}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Session Undo Delete Banner */}
      {latestDeleted && (
        <div className="px-2 py-1 bg-ui-header border-b border-ui-subtle flex items-center justify-between gap-2 shrink-0">
          <span className="truncate text-[10px] text-ui-muted">
            {t('Deleted "{name}"', { name: latestDeleted.item.name })}
          </span>
          <button
            type="button"
            data-testid="library-undo-delete"
            onClick={() => void handleUndoDelete()}
            className="min-w-6 h-6 px-2 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <Undo2 className="w-3 h-3" />
            <span>{t('Undo')}</span>
          </button>
        </div>
      )}

      {/* Item Grid. In a short panel the controls scroll away instead of squeezing the items out. */}
      <div className="flex-1 min-h-44 overflow-y-auto p-2">
        {loading ? (
          <div className="py-8 text-center text-ui-muted text-[11px]">{t('Loading library...')}</div>
        ) : loadFailureKind !== null ? (
          <div
            data-testid="library-load-error"
            className="py-6 px-3 text-center space-y-2.5 rounded-ui-sm border border-ui-subtle bg-ui-header"
          >
            <AlertTriangle className="w-6 h-6 mx-auto text-ui-accent" />
            <p className="text-[11px] text-ui-primary break-words">
              {loadError || t('Failed to load library.')}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <button
                type="button"
                data-testid="library-retry-load"
                onClick={() => void handleRetryLoad()}
                className="min-w-6 h-6 px-2.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>{t('Try again')}</span>
              </button>
              {loadFailureKind === 'corrupt' && (
                <button
                  type="button"
                  data-testid="library-reset-corrupt"
                  disabled={busyId !== null}
                  onClick={() => void handleResetCorruptIndex()}
                  className="min-w-6 h-6 px-2.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] font-medium cursor-pointer disabled:opacity-40"
                >
                  {t('Start fresh index')}
                </button>
              )}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div
            data-testid="library-empty-unpopulated"
            className="py-8 px-3 text-center text-ui-muted space-y-1.5"
          >
            <Grid2x2 className="w-6 h-6 mx-auto opacity-50" />
            <p className="text-[11px] text-ui-primary">{t('Your library is empty.')}</p>
            <p className="text-[10px] opacity-80">
              {t('Save selected layers, add images, or link brush tips to build your local library.')}
            </p>
          </div>
        ) : visibleItems.length === 0 ? (
          <div
            data-testid="library-empty-filtered"
            className="py-8 px-3 text-center text-ui-muted space-y-2"
          >
            <Grid2x2 className="w-6 h-6 mx-auto opacity-50" />
            <p className="text-[11px]">{t('No library items match your filter.')}</p>
            <button
              type="button"
              data-testid="library-clear-filters"
              onClick={handleClearFilters}
              className="min-w-6 h-6 px-2.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary cursor-pointer"
            >
              {t('Clear filters')}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {visibleItems.map((item) => {
              const tipResolved =
                item.kind === 'brush-tip' && item.tipLink
                  ? resolveLibraryBrushTip(item.tipLink)
                  : null;
              const previewUrl =
                item.kind === 'brush-tip'
                  ? tipResolved?.dataUrl || ''
                  : item.thumbnailDataUrl;
              const isBusy = busyId === item.id;

              return (
                <div
                  key={item.id}
                  data-testid={`library-item-${item.id}`}
                  className="rounded-ui-sm border border-ui-subtle bg-ui-header flex flex-col overflow-hidden"
                >
                  {/* Thumbnail */}
                  <div className="relative h-20 bg-ui-input flex items-center justify-center overflow-hidden border-b border-ui-subtle">
                    {previewUrl ? (
                      <img
                        src={previewUrl}
                        alt={item.name}
                        className="max-w-full max-h-full object-contain"
                      />
                    ) : item.kind === 'brush-tip' ? (
                      <Brush className="w-5 h-5 text-ui-muted" />
                    ) : item.kind === 'layer-template' ? (
                      <Layers className="w-5 h-5 text-ui-muted" />
                    ) : (
                      <ImageIcon className="w-5 h-5 text-ui-muted" />
                    )}

                    {/* Top badges */}
                    <button
                      type="button"
                      data-testid={`library-fav-${item.id}`}
                      aria-label={t('Toggle Favourite')}
                      aria-pressed={item.favourite}
                      title={t('Toggle Favourite')}
                      onClick={() => void libraryStoreActions.toggleFavourite(item.id)}
                      className={`absolute top-1 left-1 w-6 h-6 rounded-full flex items-center justify-center cursor-pointer ${
                        item.favourite
                          ? 'bg-ui-panel/85 text-ui-accent'
                          : 'bg-ui-panel/70 text-ui-muted hover:text-ui-primary'
                      }`}
                    >
                      <Star className={`w-3 h-3 ${item.favourite ? 'fill-current' : ''}`} />
                    </button>

                    <div className="absolute top-1 right-1 flex items-center gap-0.5">
                      <button
                        type="button"
                        data-testid={`library-export-${item.id}`}
                        aria-label={t('Export item')}
                        title={t('Export item')}
                        onClick={() => void handleExport([item.id])}
                        className="w-6 h-6 rounded-full bg-ui-panel/75 text-ui-muted hover:text-ui-primary flex items-center justify-center cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        data-testid={`library-delete-${item.id}`}
                        aria-label={t('Delete')}
                        title={t('Delete')}
                        onClick={() => void handleDeleteItem(item)}
                        className="w-6 h-6 rounded-full bg-ui-panel/75 text-ui-muted hover:text-ui-danger flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>

                    {item.containsPicture && (
                      <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-ui-panel/85 text-[10px] text-ui-muted">
                        {t('Picture')}
                      </span>
                    )}
                    {item.kind === 'brush-tip' && tipResolved && !tipResolved.found && (
                      <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-ui-danger/85 text-white text-[10px]">
                        {t('Missing tip')}
                      </span>
                    )}
                  </div>

                  {/* Metadata & actions */}
                  <div className="p-1.5 flex flex-col gap-1 flex-1">
                    {renamingItemId === item.id ? (
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          data-testid={`library-rename-item-input-${item.id}`}
                          aria-label={t('Rename item')}
                          value={renameItemDraft}
                          onChange={(e) => setRenameItemDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleCommitRenameItem(item.id);
                            if (e.key === 'Escape') setRenamingItemId(null);
                          }}
                          className="flex-1 min-w-0 h-6 px-1.5 rounded-ui-xs bg-ui-panel border border-ui-accent text-[10px] focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid={`library-rename-item-save-${item.id}`}
                          aria-label={t('OK')}
                          onClick={() => void handleCommitRenameItem(item.id)}
                          className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] flex items-center justify-center cursor-pointer"
                        >
                          <Check className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-0.5">
                        <span className="font-medium truncate text-[10px]" title={item.name}>
                          {item.name}
                        </span>
                        <div className="flex items-center shrink-0">
                          <button
                            type="button"
                            data-testid={`library-rename-item-${item.id}`}
                            aria-label={t('Rename item')}
                            title={t('Rename item')}
                            onClick={() => {
                              setRenamingItemId(item.id);
                              setRenameItemDraft(item.name);
                              setEditingTagsItemId(null);
                            }}
                            className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={t('Edit tags')}
                            title={t('Edit tags')}
                            onClick={() => {
                              setEditingTagsItemId(editingTagsItemId === item.id ? null : item.id);
                              setTagDraft(item.tags.join(', '));
                              setRenamingItemId(null);
                            }}
                            className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary cursor-pointer"
                          >
                            <Tag className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}

                    {editingTagsItemId === item.id ? (
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          value={tagDraft}
                          onChange={(e) => setTagDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleCommitTags(item.id);
                            if (e.key === 'Escape') setEditingTagsItemId(null);
                          }}
                          placeholder={t('tag1, tag2')}
                          className="flex-1 min-w-0 h-6 px-1.5 rounded-ui-xs bg-ui-panel border border-ui-accent text-[10px]"
                        />
                        <button
                          type="button"
                          onClick={() => void handleCommitTags(item.id)}
                          className="min-w-6 h-6 px-1.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] cursor-pointer"
                        >
                          {t('OK')}
                        </button>
                      </div>
                    ) : (
                      item.tags.length > 0 && (
                        <div className="flex flex-wrap gap-0.5">
                          {item.tags.slice(0, 3).map((tag) => (
                            <span
                              key={tag}
                              className="px-1.5 py-0.5 rounded bg-ui-panel text-[10px] text-ui-muted"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )
                    )}

                    {/* Folder assignment selector when folders exist */}
                    {folders.length > 0 && (
                      <select
                        aria-label={t('Folder')}
                        value={item.folderId ?? ''}
                        onChange={(e) =>
                          void libraryStoreActions.setItemFolder(item.id, e.target.value || null)
                        }
                        className="h-6 rounded-ui-xs bg-ui-panel border border-ui-subtle text-[10px] text-ui-muted px-1"
                      >
                        <option value="">{t('Unfiled')}</option>
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                    )}

                    {/* Primary action buttons */}
                    <div className="mt-auto pt-1 flex items-center gap-1">
                      {item.kind === 'layer-template' && (
                        <button
                          type="button"
                          data-testid={`library-insert-template-${item.id}`}
                          disabled={isBusy}
                          onClick={() => void handleInsertTemplate(item)}
                          className="flex-1 min-w-6 h-6 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium cursor-pointer disabled:opacity-40"
                        >
                          {t('Insert')}
                        </button>
                      )}
                      {item.kind === 'image' && (
                        <>
                          <button
                            type="button"
                            data-testid={`library-place-image-${item.id}`}
                            disabled={isBusy}
                            onClick={() => void handlePlaceImage(item)}
                            className="flex-1 min-w-6 h-6 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium cursor-pointer disabled:opacity-40"
                          >
                            {t('Place Layer')}
                          </button>
                          <button
                            type="button"
                            data-testid={`library-fill-texture-${item.id}`}
                            disabled={isBusy}
                            onClick={() => void handleUseImageAsFillTexture(item)}
                            className="flex-1 min-w-6 h-6 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] cursor-pointer disabled:opacity-40"
                          >
                            {t('Fill Texture')}
                          </button>
                        </>
                      )}
                      {item.kind === 'brush-tip' && (
                        <button
                          type="button"
                          data-testid={`library-apply-tip-${item.id}`}
                          disabled={tipResolved !== null && !tipResolved.found}
                          onClick={() => handleApplyTip(item)}
                          className="flex-1 min-w-6 h-6 rounded-ui-xs bg-ui-accent text-ui-accent-contrast text-[10px] font-medium cursor-pointer disabled:opacity-40"
                        >
                          {t('Use Tip')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Quota footer */}
      <div className="px-2 py-1 border-t border-ui-subtle flex items-center justify-between text-[10px] text-ui-muted shrink-0">
        <span>
          {items.length} / {LIBRARY_LIMITS.maxItems} {t('items')}
        </span>
        <span>
          {formatByteSize(totalBytes)} / {formatByteSize(LIBRARY_LIMITS.maxTotalBytes)}
        </span>
      </div>
    </div>
  );
});

LibraryPanel.displayName = 'LibraryPanel';
