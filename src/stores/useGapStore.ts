/**
 * Openings marked over the canvas. View state only, like the tracing guide: it is never saved,
 * flattened, exported or part of the undo history, and it goes away when the document changes.
 */
import { t } from '../i18n';
import { recoveryService } from '../services/recoveryService';
import type { LineGap } from '../utils/lineGaps';
import { findLineGapsAsync } from '../utils/lineGapsAsync';
import {
  getHistorySnapshotEntries,
  getNativeDocumentState,
  readNativeLayerBoundsRgba,
  subscribeNativeHistory,
  subscribeNativeStrokeCommitted,
  type NativeHistoryStateSnapshot,
} from '../utils/nativeEngineBridge';
import { createStore, type UseBoundStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';
import { uiStoreActions } from './useUiStore';

export interface GapMarks {
  layerId: string;
  gaps: LineGap[];
  /** The one the view was last moved to; -1 before any. */
  index: number;
  /** The history when they were found; any other means the drawing changed. */
  historyKey: string;
}

interface GapState {
  /** By document ID. */
  marks: Record<string, GapMarks>;
  show(docId: string, marks: Omit<GapMarks, 'index'>): void;
  step(docId: string, by: 1 | -1): LineGap | undefined;
  clear(docId: string): void;
}

export const useGapStore: UseBoundStore<GapState> = createStore<GapState>(() => ({
  marks: {},
  show(docId, marks) {
    watch();
    useGapStore.setState((s) => ({ marks: { ...s.marks, [docId]: { ...marks, index: -1 } } }));
  },
  step(docId, by) {
    const marks = useGapStore.getState().marks[docId];
    const count = marks?.gaps.length ?? 0;
    if (!count) return undefined;
    const index = marks.index < 0 ? (by > 0 ? 0 : count - 1) : (marks.index + by + count) % count;
    useGapStore.setState((s) => ({ marks: { ...s.marks, [docId]: { ...marks, index } } }));
    return marks.gaps[index];
  },
  clear(docId) {
    if (!useGapStore.getState().marks[docId]) return;
    useGapStore.setState((s) => {
      const { [docId]: _removed, ...marks } = s.marks;
      return { marks };
    });
  },
}));

/** As the MCP adapter writes it, so a key from either side compares. */
export function historyKeyOf(history: NativeHistoryStateSnapshot): string {
  const entries = getHistorySnapshotEntries(history);
  return `${history.index}:${entries[history.index]?.id ?? ''}:${entries.length}`;
}

function changed(docId: string, history: NativeHistoryStateSnapshot | undefined): void {
  const marks = useGapStore.getState().marks[docId];
  // A late report of the edit before the search must not take the marks away.
  if (marks && history && historyKeyOf(history) !== marks.historyKey) useGapStore.getState().clear(docId);
}

let watching = false;
function watch(): void {
  if (watching) return;
  watching = true;
  subscribeNativeHistory((ev) => changed(ev.docId, ev.history));
  subscribeNativeStrokeCommitted((ev) => {
    if (ev.docId) changed(ev.docId, ev.history ?? undefined);
  });
  // A reopened file gets its old ID back, so a closed tab's marks must not wait for it.
  useDocumentStore.subscribe(() => {
    const open = useDocumentStore.getState().documents;
    for (const docId of Object.keys(useGapStore.getState().marks)) {
      if (!open.some((d) => d.id === docId)) useGapStore.getState().clear(docId);
    }
  });
}

/** The artist's own "find gaps", from a menu; needs no agent. */
export async function findGapsOnActiveLayer(maxGap = 8): Promise<void> {
  const docId = useDocumentStore.getState().activeDocumentId;
  if (!docId || recoveryService.isStrokeInProgress()) return;
  try {
    const state = await getNativeDocumentState(docId);
    const layerId = state?.activeLayerId;
    if (!state || !layerId) return;
    const pixels = await readNativeLayerBoundsRgba(layerId, docId);
    const { width, height } = state.dimensions;
    const result = await findLineGapsAsync(pixels, width, height, { maxGap });
    if (useDocumentStore.getState().activeDocumentId !== docId) return;
    if (!result.hasInk) {
      uiStoreActions.showToast(t('This layer has no lines to check.'));
      return;
    }
    useGapStore.getState().show(docId, { layerId, gaps: result.gaps, historyKey: historyKeyOf(state.history) });
  } catch (error) {
    console.warn('[Gaps] Search failed:', error);
    uiStoreActions.showToast(t('Could not look for gaps.'));
  }
}
