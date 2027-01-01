/**
 * Several rendered frames on one picture, each labelled with a tiny built-in font, and
 * onion-skin ghosts. Works on raw RGBA, so it needs no canvas.
 */
export interface RgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
}

/** 3x5 glyphs, one number per row, most significant bit on the left. */
const GLYPHS: Record<string, number[]> = {
  '0': [7, 5, 5, 5, 7],
  '1': [2, 6, 2, 2, 7],
  '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7],
  '7': [7, 1, 1, 1, 1],
  '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7],
  F: [7, 4, 7, 4, 4],
  X: [0, 5, 2, 5, 0],
  '-': [0, 0, 7, 0, 0],
  M: [5, 7, 7, 5, 5],
  S: [3, 4, 2, 1, 6],
};

const SCALE = 2;
const LABEL_HEIGHT = 5 * SCALE + 6;
const GAP = 6;

interface ContactSheetLayout {
  columns: number;
  rows: number;
  /** The size each frame is shown at. */
  tileWidth: number;
  tileHeight: number;
  width: number;
  height: number;
}

/** The grid that shows `count` frames of this shape largest within `maxSize` px. */
export function layoutContactSheet(count: number, frameWidth: number, frameHeight: number, maxSize: number): ContactSheetLayout {
  let best: ContactSheetLayout | null = null;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const scale = Math.min(
      1,
      (maxSize - GAP * (columns + 1)) / (columns * frameWidth),
      (maxSize - GAP * (rows + 1) - LABEL_HEIGHT * rows) / (rows * frameHeight)
    );
    if (scale <= 0) continue;
    const tileWidth = Math.max(1, Math.floor(frameWidth * scale));
    const tileHeight = Math.max(1, Math.floor(frameHeight * scale));
    const width = columns * tileWidth + GAP * (columns + 1);
    const height = rows * (tileHeight + LABEL_HEIGHT) + GAP * (rows + 1);
    // At the same tile size, the squarer sheet.
    const better =
      !best ||
      tileWidth > best.tileWidth ||
      (tileWidth === best.tileWidth && Math.max(width, height) < Math.max(best.width, best.height));
    if (better) best = { columns, rows, tileWidth, tileHeight, width, height };
  }
  return best!;
}

/**
 * A grid of set rows and columns, for sheets where the place of a tile means something. Tiles are
 * `tileSide` px on their longest side, smaller when the sheet would be wider than `maxWidth`.
 */
export function gridLayout(
  columns: number,
  rows: number,
  frameWidth: number,
  frameHeight: number,
  tileSide: number,
  maxWidth = 1024
): ContactSheetLayout {
  const scale = Math.min(tileSide / Math.max(frameWidth, frameHeight), (maxWidth - GAP * (columns + 1)) / (columns * frameWidth));
  const tileWidth = Math.max(1, Math.floor(frameWidth * scale));
  const tileHeight = Math.max(1, Math.floor(frameHeight * scale));
  return {
    columns,
    rows,
    tileWidth,
    tileHeight,
    width: columns * tileWidth + GAP * (columns + 1),
    height: rows * (tileHeight + LABEL_HEIGHT) + GAP * (rows + 1),
  };
}

type Ink = readonly [number, number, number];

/** Blends one pixel of an opaque or transparent picture, `strength` 0..1. */
function blend(target: RgbaImage, x: number, y: number, color: Ink, strength: number): void {
  if (x < 0 || y < 0 || x >= target.width || y >= target.height || strength <= 0) return;
  const at = (y * target.width + x) * 4;
  const amount = Math.min(1, strength);
  for (let c = 0; c < 3; c++) target.rgba[at + c] = Math.round(target.rgba[at + c] * (1 - amount) + color[c] * amount);
  target.rgba[at + 3] = Math.round(target.rgba[at + 3] + (255 - target.rgba[at + 3]) * amount);
}

/** Text in the built-in font, which has digits and a few letters; other characters leave a space. */
export function drawText(
  target: RgbaImage,
  text: string,
  x: number,
  y: number,
  color: Ink = [255, 255, 255],
  maxX = target.width
): void {
  let left = Math.round(x);
  const top = Math.round(y);
  for (const char of text) {
    const glyph = GLYPHS[char];
    if (glyph && left + 3 * SCALE <= maxX) {
      for (let row = 0; row < 5 * SCALE; row++) {
        for (let column = 0; column < 3 * SCALE; column++) {
          if (glyph[Math.floor(row / SCALE)] & (4 >> Math.floor(column / SCALE))) blend(target, left + column, top + row, color, 1);
        }
      }
    }
    left += 4 * SCALE;
  }
}

/** How wide `drawText` draws it, and how tall. */
export const textSize = (text: string) => ({ width: Math.max(0, text.length * 4 - 1) * SCALE, height: 5 * SCALE });

/** A round-capped line with soft edges, `width` px wide. A line of no length is a dot. */
export function drawLine(
  target: RgbaImage,
  a: { x: number; y: number },
  b: { x: number; y: number },
  width: number,
  color: Ink,
  opacity = 1
): void {
  const half = width / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const right = Math.min(target.width - 1, Math.ceil(Math.max(a.x, b.x) + half));
  const bottom = Math.min(target.height - 1, Math.ceil(Math.max(a.y, b.y) + half));
  for (let y = Math.max(0, Math.floor(Math.min(a.y, b.y) - half)); y <= bottom; y++) {
    for (let x = Math.max(0, Math.floor(Math.min(a.x, b.x) - half)); x <= right; x++) {
      const along = length ? Math.max(0, Math.min(1, ((x + 0.5 - a.x) * dx + (y + 0.5 - a.y) * dy) / length)) : 0;
      const away = Math.hypot(x + 0.5 - a.x - along * dx, y + 0.5 - a.y - along * dy);
      blend(target, x, y, color, Math.min(1, half + 0.5 - away) * opacity);
    }
  }
}

/** Dark sheet with one labelled tile per image, in reading order. */
export function composeContactSheet(
  layout: ContactSheetLayout,
  tiles: Array<{ image: RgbaImage; label: string; bar?: number }>
): RgbaImage {
  const { columns, tileWidth, tileHeight, width, height } = layout;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([40, 40, 40, 255], i);
  const sheet = { width, height, rgba };
  tiles.forEach(({ image, label, bar }, i) => {
    const x = GAP + (i % columns) * (tileWidth + GAP);
    const y = GAP + Math.floor(i / columns) * (tileHeight + LABEL_HEIGHT + GAP);
    // Nearest neighbour: the renderer already scaled the frame, give or take a pixel.
    for (let row = 0; row < tileHeight; row++) {
      const sy = Math.min(image.height - 1, Math.floor((row * image.height) / tileHeight));
      for (let column = 0; column < tileWidth; column++) {
        const sx = Math.min(image.width - 1, Math.floor((column * image.width) / tileWidth));
        const from = (sy * image.width + sx) * 4;
        rgba.set(image.rgba.subarray(from, from + 4), ((y + row) * width + x + column) * 4);
      }
    }
    drawText(sheet, label, x, y + tileHeight + 4, undefined, x + tileWidth);
    // A time bar under the label, in the gap: `bar` 0..1 of the tile's width.
    if (bar !== undefined) {
      const length = Math.max(1, Math.round(tileWidth * bar));
      for (let row = 1; row < 5; row++) {
        for (let column = 0; column < length; column++) blend(sheet, x + column, y + tileHeight + LABEL_HEIGHT + row, [255, 196, 0], 1);
      }
    }
  });
  return sheet;
}

/**
 * Tints what is painted on each ghost over the picture. Multiplies, so the picture's own dark
 * lines stay dark. Ghosts have a transparent background and the picture's size.
 */
export function addOnionGhosts(
  picture: RgbaImage,
  ghosts: Array<{ image: RgbaImage; tint: [number, number, number]; opacity?: number }>
): RgbaImage {
  const rgba = new Uint8Array(picture.rgba);
  for (const { image, tint, opacity = 0.6 } of ghosts) {
    const strength = Math.max(0, Math.min(1, opacity));
    if (strength === 0) continue;
    for (let i = 0; i < rgba.length; i += 4) {
      const alpha = (image.rgba[i + 3] / 255) * strength;
      if (alpha === 0) continue;
      for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(rgba[i + c] * (1 - alpha * (1 - tint[c] / 255)));
    }
  }
  return { width: picture.width, height: picture.height, rgba };
}
