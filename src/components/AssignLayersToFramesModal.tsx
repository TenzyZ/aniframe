import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Layers, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AnimationTimeline, LayerItem } from '../types/editor';
import {
  MAX_ANIMATION_FRAMES,
  assignLayersToFrames,
  getActiveTrackId,
  getAssignableAnimationLayers,
  listAnimationTracks,
} from '../utils/animationEngine';

export interface AssignLayersToFramesModalProps {
  isOpen: boolean;
  layers: LayerItem[];
  timeline: AnimationTimeline;
  onApply: (nextTimeline: AnimationTimeline) => void;
  onClose: () => void;
}

export const AssignLayersToFramesModal: React.FC<AssignLayersToFramesModalProps> = ({
  isOpen,
  layers,
  timeline,
  onApply,
  onClose,
}) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const assignable = useMemo(() => getAssignableAnimationLayers(layers), [layers]);
  const tracks = useMemo(() => listAnimationTracks(timeline), [timeline]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(assignable.map((l) => l.id)));
  const [order, setOrder] = useState<'bottom-first' | 'top-first'>('bottom-first');
  const [startFrameDraft, setStartFrameDraft] = useState<string>('1');
  const [framesEachDraft, setFramesEachDraft] = useState<string>('1');
  const [trackId, setTrackId] = useState<string>(() => getActiveTrackId(timeline));

  useEffect(() => {
    if (!isOpen) return;
    setSelectedIds(new Set(assignable.map((l) => l.id)));
    setTrackId(getActiveTrackId(timeline));
    setStartFrameDraft('1');
    setFramesEachDraft('1');
    setOrder('bottom-first');
  }, [isOpen, assignable, timeline]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !isOpen) return;
    dialog.showModal?.();
    return () => {
      dialog.close?.();
    };
  }, [isOpen]);

  const orderedSelectedIds = useMemo(
    () => assignable.filter((l) => selectedIds.has(l.id)).map((l) => l.id),
    [assignable, selectedIds]
  );

  const parsedStart = Math.max(1, Math.min(MAX_ANIMATION_FRAMES, parseInt(startFrameDraft, 10) || 1));
  const parsedFramesEach = Math.max(1, Math.min(MAX_ANIMATION_FRAMES, parseInt(framesEachDraft, 10) || 1));
  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);

  const preview = useMemo(() => {
    if (orderedSelectedIds.length === 0) return null;
    return assignLayersToFrames(timeline, {
      layerIds: orderedSelectedIds,
      order,
      startFrame: parsedStart - 1,
      framesPerLayer: parsedFramesEach,
      trackId,
      validLayerIds,
    });
  }, [timeline, orderedSelectedIds, order, parsedStart, parsedFramesEach, trackId, validLayerIds]);

  if (!isOpen) return null;

  const toggleLayer = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleConfirm = () => {
    if (!preview || preview.assignedCount === 0) return;
    onApply(preview.timeline);
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t('Assign Layers to Frames')}
      data-testid="assign-layers-modal"
      data-native-occluder="true"
      className="m-auto bg-ui-elevated text-ui-primary rounded-ui-lg shadow-ui-popover backdrop:bg-ui-overlay"
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="border border-ui-default rounded-ui-lg p-4 w-[420px] max-w-[92vw] max-h-[88vh] flex flex-col gap-3 text-xs">
        <div className="flex items-center justify-between">
          <span className="font-medium text-ui-primary">{t('Assign Layers to Frames')}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Close')}
            className="p-1 text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover rounded-ui-xs cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center justify-between text-[11px] text-ui-secondary">
          <span>{t('Layers (stacking order)')}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="assign-layers-select-all"
              onClick={() => setSelectedIds(new Set(assignable.map((l) => l.id)))}
              className="text-ui-accent hover:underline cursor-pointer"
            >
              {t('Select All')}
            </button>
            <button
              type="button"
              data-testid="assign-layers-select-none"
              onClick={() => setSelectedIds(new Set())}
              className="text-ui-muted hover:text-ui-primary hover:underline cursor-pointer"
            >
              {t('Clear')}
            </button>
          </div>
        </div>

        <div className="max-h-48 overflow-y-auto border border-ui-subtle rounded-ui-sm bg-ui-input divide-y divide-ui-subtle">
          {assignable.length === 0 ? (
            <div className="p-3 text-center text-ui-muted text-[11px]">
              {t('No raster layers or folders available to assign.')}
            </div>
          ) : (
            assignable.map((layer) => {
              const checked = selectedIds.has(layer.id);
              return (
                <label
                  key={layer.id}
                  className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-ui-control-hover cursor-pointer text-[11px]"
                >
                  <input
                    type="checkbox"
                    data-testid={`assign-layers-check-${layer.id}`}
                    checked={checked}
                    onChange={(e) => toggleLayer(layer.id, e.target.checked)}
                  />
                  {layer.type === 'folder' ? (
                    <Folder className="w-3.5 h-3.5 text-ui-muted shrink-0" />
                  ) : (
                    <Layers className="w-3.5 h-3.5 text-ui-muted shrink-0" />
                  )}
                  <span className="truncate flex-1 text-ui-primary">{layer.name}</span>
                </label>
              );
            })
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5 text-[11px]">
          <label className="flex flex-col gap-1 text-ui-secondary">
            <span>{t('Order')}</span>
            <select
              data-testid="assign-layers-order"
              value={order}
              onChange={(e) => setOrder(e.target.value as 'bottom-first' | 'top-first')}
              className="h-7 px-2 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-primary"
            >
              <option value="bottom-first">{t('Bottom to Top')}</option>
              <option value="top-first">{t('Top to Bottom')}</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-ui-secondary">
            <span>{t('Animation Track')}</span>
            <select
              data-testid="assign-layers-track"
              value={trackId}
              onChange={(e) => setTrackId(e.target.value)}
              className="h-7 px-2 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-primary"
            >
              {tracks.map((tr) => (
                <option key={tr.id} value={tr.id}>
                  {tr.name || t('Track {n}', { n: 1 })}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-ui-secondary">
            <span>{t('Start Frame')}</span>
            <input
              type="number"
              data-testid="assign-layers-start-frame"
              min={1}
              max={MAX_ANIMATION_FRAMES}
              value={startFrameDraft}
              onChange={(e) => setStartFrameDraft(e.target.value)}
              className="h-7 px-2 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-primary font-ui-mono tabular-nums"
            />
          </label>

          <label className="flex flex-col gap-1 text-ui-secondary">
            <span>{t('Frames Each')}</span>
            <input
              type="number"
              data-testid="assign-layers-frames-each"
              min={1}
              max={MAX_ANIMATION_FRAMES}
              value={framesEachDraft}
              onChange={(e) => setFramesEachDraft(e.target.value)}
              className="h-7 px-2 rounded-ui-sm bg-ui-input border border-ui-subtle text-ui-primary font-ui-mono tabular-nums"
            />
          </label>
        </div>

        {preview && preview.assignedCount > 0 && (
          <div className="text-[11px] text-ui-secondary bg-ui-input border border-ui-subtle rounded-ui-sm px-2.5 py-1.5">
            <span>
              {t('{count} layers → F{start}–F{end}', {
                count: preview.assignedCount,
                start: preview.startFrame + 1,
                end: preview.endFrame + 1,
              })}
            </span>
            {preview.truncatedCount > 0 && (
              <span className="block text-ui-warning mt-0.5">
                {t('{count} layers skipped past the {max}-frame limit.', {
                  count: preview.truncatedCount,
                  max: MAX_ANIMATION_FRAMES,
                })}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="h-7 px-3 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-ui-secondary hover:text-ui-primary cursor-pointer"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="assign-layers-apply"
            disabled={!preview || preview.assignedCount === 0}
            onClick={handleConfirm}
            className="h-7 px-3 rounded-ui-sm bg-ui-accent text-ui-accent-contrast font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          >
            {t('Assign')}
          </button>
        </div>
      </div>
    </dialog>
  );
};
