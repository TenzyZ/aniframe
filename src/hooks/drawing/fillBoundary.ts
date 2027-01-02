/** What the magic wand and the fill tools share about the lines they stop at. */
import { useDocumentStore } from '../../stores';
import { t } from '../../i18n';
import { buildCelVisibilityOverrides } from '../../utils/animationEngine';

/** Drawings of the animation that are not on screen now: their lines are not part of the picture. */
export function drawingsOffScreen(): string[] {
  const { documents, activeDocumentId, animationTimeline } = useDocumentStore.getState();
  const own = documents.find((d) => d.id === activeDocumentId)?.animation;
  const timeline = own === undefined ? animationTimeline : own;
  if (!timeline) return [];
  return Object.entries(buildCelVisibilityOverrides(timeline, timeline.currentFrame))
    .filter(([, shown]) => !shown)
    .map(([id]) => id);
}

/** The message for a fill or wand that found no layer to read its lines from, or null. */
export function noBoundaryMessage(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (raw.includes('No Reference layer is visible.')) {
    return t('No Reference layer is visible. Mark your line layer as Reference, or choose All layers.');
  }
  if (raw.includes('No selected layer is visible.')) {
    return t('No selected layer is visible. Select a visible layer or folder in the Layers panel.');
  }
  return null;
}
