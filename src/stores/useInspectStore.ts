/**
 * How the screen shows the drawing while it is being checked. View state only: none of it
 * reaches layers, saved files, exports or history.
 */
import { isBackgroundLayerId } from '../hooks/drawing/types';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';

export type ScreenPixels = 'auto' | 'sharp' | 'smooth';

const KEY = 'aniframe.inspect.pixels';

function readPixels(): ScreenPixels {
  try {
    const kept = localStorage.getItem(KEY);
    return kept === 'sharp' || kept === 'smooth' ? kept : 'auto';
  } catch {
    return 'auto';
  }
}

interface InspectState {
  pixels: ScreenPixels;
  /** Bright green in place of the paper. Never remembered: it would look like lost paper. */
  backing: boolean;
  setPixels(pixels: ScreenPixels): void;
  /** Turns the green backing over, or to `on`. */
  toggleGreenBacking(on?: boolean): void;
}

export const useInspectStore = createStore<InspectState>(() => ({
  pixels: readPixels(),
  backing: false,
  setPixels(pixels) {
    try {
      localStorage.setItem(KEY, pixels);
    } catch {
      // The choice still holds until the app closes.
    }
    useInspectStore.setState({ pixels });
  },
  toggleGreenBacking(on) {
    useInspectStore.setState((s) => ({ backing: on ?? !s.backing }));
  },
}));

// The backing was for the drawing it was turned on for.
let shown = useDocumentStore.getState().activeDocumentId;
useDocumentStore.subscribe(() => {
  const active = useDocumentStore.getState().activeDocumentId;
  if (active === shown) return;
  shown = active;
  useInspectStore.getState().toggleGreenBacking(false);
});

/**
 * What the screen's display config takes from this view. The green takes the paper's place by
 * hiding the paper layers on screen only; the layers themselves are not changed.
 */
export function inspectDisplay(
  { pixels, backing }: { pixels: ScreenPixels; backing: boolean },
  layers: ReadonlyArray<{ id: string }>,
  celVisibilityOverrides: Record<string, boolean>
) {
  const paper = backing ? layers.filter((l) => isBackgroundLayerId(l.id)).map((l) => [l.id, false]) : [];
  return {
    pixelFilter: pixels,
    backingColor: backing ? ([0, 1, 0, 1] as [number, number, number, number]) : null,
    celVisibilityOverrides: { ...celVisibilityOverrides, ...Object.fromEntries(paper) },
  };
}

/** For a menu entry or shortcut. */
export const toggleSharpPixels = () => {
  const { pixels, setPixels } = useInspectStore.getState();
  setPixels(pixels === 'sharp' ? 'auto' : 'sharp');
};
export const toggleGreenBacking = () => useInspectStore.getState().toggleGreenBacking();
