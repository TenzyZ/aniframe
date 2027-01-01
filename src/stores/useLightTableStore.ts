/**
 * The light table: other drawings pinned translucent over the canvas, each moved and turned on its
 * own, as guides for an in-between (tap-wari). View state, not layers, so it changes no pixels,
 * timing or history and is never saved or exported.
 */
import { compositeOver } from '../utils/scene3dMath';
import type { Rgba } from '../utils/pixelPatch';
import { createStore } from './createStore';
import { useDocumentStore } from './useDocumentStore';

export interface LightPin {
  layerId: string;
  /** Document pixels. */
  offsetX: number;
  offsetY: number;
  /** Degrees clockwise about the canvas centre. */
  rotation: number;
  opacity: number;
}

export const MAX_LIGHT_PINS = 4;
const NEW_PIN = { offsetX: 0, offsetY: 0, rotation: 0, opacity: 0.35 };

export const useLightTableStore = createStore<{ pins: Record<string, LightPin[]> }>(() => ({
  /** By document ID, until that tab closes. */
  pins: {},
}));

const store = (docId: string, pins: LightPin[]) =>
  useLightTableStore.setState((s) => {
    const { [docId]: _old, ...others } = s.pins;
    return { pins: pins.length ? { ...others, [docId]: pins } : others };
  });

/** Pins a layer, or changes the pin it has. A pin too many takes the oldest one off. */
export function setLightPin(docId: string, layerId: string, patch: Partial<Omit<LightPin, 'layerId'>> = {}): void {
  const pins = useLightTableStore.getState().pins[docId] ?? [];
  const pinned = pins.find((pin) => pin.layerId === layerId);
  store(
    docId,
    pinned
      ? pins.map((pin) => (pin === pinned ? { ...pin, ...patch } : pin))
      : [...pins, { ...NEW_PIN, ...patch, layerId }].slice(-MAX_LIGHT_PINS)
  );
}

/** Takes one pin off, or all of them. */
export function clearLightPins(docId: string, layerId?: string): void {
  const pins = useLightTableStore.getState().pins[docId] ?? [];
  store(docId, layerId === undefined ? [] : pins.filter((pin) => pin.layerId !== layerId));
}

// A reopened file gets its old ID back, so a closed tab's pins must not wait for it.
useDocumentStore.subscribe(() => {
  const open = useDocumentStore.getState().documents;
  for (const docId of Object.keys(useLightTableStore.getState().pins)) {
    if (!open.some((d) => d.id === docId)) clearLightPins(docId);
  }
});

/** Where a point of the pinned drawing shows (`at`), and which of its points shows somewhere (`from`). */
export function placeLightPin(pin: LightPin, width: number, height: number) {
  const angle = (pin.rotation * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const cx = width / 2;
  const cy = height / 2;
  return {
    at: (x: number, y: number) => ({
      x: cx + (x - cx) * cos - (y - cy) * sin + pin.offsetX,
      y: cy + (x - cx) * sin + (y - cy) * cos + pin.offsetY,
    }),
    from: (x: number, y: number) => {
      const dx = x - pin.offsetX - cx;
      const dy = y - pin.offsetY - cy;
      return { x: cx + dx * cos + dy * sin, y: cy - dx * sin + dy * cos };
    },
  };
}

/**
 * `picture` of the document area `area` with a pinned drawing over it. `drawing` is that drawing
 * alone, the whole canvas on a clear ground.
 */
export function compositeLightPin(
  picture: Rgba,
  area: { x: number; y: number; width: number; height: number },
  drawing: Rgba,
  pin: LightPin,
  width: number,
  height: number
): Rgba {
  const { from } = placeLightPin(pin, width, height);
  const over = new Uint8ClampedArray(picture.rgba.length);
  const scale = drawing.width / width;
  for (let y = 0; y < picture.height; y++) {
    for (let x = 0; x < picture.width; x++) {
      const p = from(area.x + ((x + 0.5) * area.width) / picture.width, area.y + ((y + 0.5) * area.height) / picture.height);
      const u = p.x * scale - 0.5;
      const v = p.y * scale - 0.5;
      const left = Math.floor(u);
      const top = Math.floor(v);
      // Smooth sampling, so that a turned line stays a line. Colours weigh as much as they cover.
      let alpha = 0;
      const colour = [0, 0, 0];
      for (let j = 0; j < 2; j++) {
        for (let i = 0; i < 2; i++) {
          const sx = left + i;
          const sy = top + j;
          if (sx < 0 || sy < 0 || sx >= drawing.width || sy >= drawing.height) continue;
          const at = (sy * drawing.width + sx) * 4;
          const part = (i ? u - left : 1 - (u - left)) * (j ? v - top : 1 - (v - top)) * drawing.rgba[at + 3];
          alpha += part;
          for (let c = 0; c < 3; c++) colour[c] += drawing.rgba[at + c] * part;
        }
      }
      if (alpha <= 0) continue;
      over.set([colour[0] / alpha, colour[1] / alpha, colour[2] / alpha, alpha], (y * picture.width + x) * 4);
    }
  }
  return { width: picture.width, height: picture.height, rgba: compositeOver(picture.rgba, over, pin.opacity) };
}
