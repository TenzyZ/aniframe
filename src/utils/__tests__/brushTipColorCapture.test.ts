import { afterEach, describe, expect, it } from 'vitest';
import {
  addUserTip,
  createTipFromRgba,
  fitColorRgbaToTip,
  getUserTips,
  resetUserTipsCacheForTests,
} from '../brushTipLibrary';
import {
  canvasTipCaptureKeepsColors,
  finishCanvasTipCapture,
  startCanvasTipCapture,
} from '../canvasTipCapture';

function decodePngHeader(dataUrl: string): { width: number; height: number } {
  const b64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  const binary = atob(b64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    buf[i] = binary.charCodeAt(i);
  }
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  expect(buf[0]).toBe(0x89);
  expect(buf[1]).toBe(0x50);
  expect(buf[2]).toBe(0x4e);
  expect(buf[3]).toBe(0x47);
  const view = new DataView(buf.buffer);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return { width, height };
}

describe('coloured brush tip capture ("Keep colours")', () => {
  afterEach(() => {
    finishCanvasTipCapture(null);
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('aniframe:userBrushTips');
    }
    resetUserTipsCacheForTests();
  });

  it('fitColorRgbaToTip preserves RGB colours and transparency on RGBA artwork', () => {
    const w = 40;
    const h = 40;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const o = (y * w + x) * 4;
        if (x < 20) {
          rgba[o] = 220;
          rgba[o + 1] = 40;
          rgba[o + 2] = 50;
          rgba[o + 3] = 255;
        } else {
          rgba[o] = 30;
          rgba[o + 1] = 90;
          rgba[o + 2] = 230;
          rgba[o + 3] = 255;
        }
      }
    }

    const fitted = fitColorRgbaToTip(rgba, w, h, 32);
    expect(fitted).not.toBeNull();
    // Corners (margin) stay transparent
    expect(fitted![3]).toBe(0);
    // Centre-left stays red, centre-right stays blue (not turned white!)
    const leftIdx = (16 * 32 + 10) * 4;
    const rightIdx = (16 * 32 + 22) * 4;
    expect(fitted![leftIdx]).toBeGreaterThan(190);
    expect(fitted![leftIdx + 1]).toBeLessThan(70);
    expect(fitted![leftIdx + 2]).toBeLessThan(80);
    expect(fitted![leftIdx + 3]).toBeGreaterThan(240);

    expect(fitted![rightIdx]).toBeLessThan(60);
    expect(fitted![rightIdx + 1]).toBeLessThan(120);
    expect(fitted![rightIdx + 2]).toBeGreaterThan(200);
    expect(fitted![rightIdx + 3]).toBeGreaterThan(240);
  });

  it('fitColorRgbaToTip strips uniform white paper while keeping bright yellow and interior highlights', () => {
    const w = 40;
    const h = 40;
    const rgba = new Uint8ClampedArray(w * h * 4);
    rgba.fill(255); // opaque white paper
    // Draw a bright yellow ring (luminance ~0.91 — nearly invisible under ink-mask!) with a white highlight inside
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const insideHole = x >= 17 && x < 23 && y >= 17 && y < 23;
        if (!insideHole) {
          const o = (y * w + x) * 4;
          rgba[o] = 255;
          rgba[o + 1] = 230;
          rgba[o + 2] = 0;
          rgba[o + 3] = 255;
        }
      }
    }

    const fitted = fitColorRgbaToTip(rgba, w, h, 32);
    expect(fitted).not.toBeNull();
    // Exterior paper is stripped to transparent
    expect(fitted![3]).toBe(0);
    // Yellow ring stays vivid and opaque
    const ringIdx = (16 * 32 + 8) * 4;
    expect(fitted![ringIdx]).toBeGreaterThan(230);
    expect(fitted![ringIdx + 1]).toBeGreaterThan(200);
    expect(fitted![ringIdx + 2]).toBeLessThan(30);
    expect(fitted![ringIdx + 3]).toBeGreaterThan(240);
    // Interior white highlight stays opaque white (not punched out by paper removal)
    const centerIdx = (16 * 32 + 16) * 4;
    expect(fitted![centerIdx]).toBeGreaterThan(240);
    expect(fitted![centerIdx + 1]).toBeGreaterThan(240);
    expect(fitted![centerIdx + 2]).toBeGreaterThan(240);
    expect(fitted![centerIdx + 3]).toBeGreaterThan(240);

    // Blank white paper returns null
    const blank = new Uint8ClampedArray(16 * 16 * 4).fill(255);
    expect(fitColorRgbaToTip(blank, 16, 16, 32)).toBeNull();
  });

  it('keeps the colours only when asked, for one capture at a time', async () => {
    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 4; y < 12; y++) {
      for (let x = 4; x < 12; x++) {
        const o = (y * w + x) * 4;
        rgba[o] = 20;
        rgba[o + 1] = 180;
        rgba[o + 2] = 90;
        rgba[o + 3] = 255;
      }
    }

    const maskUrl = createTipFromRgba(rgba, w, h);
    expect(maskUrl).toBeTruthy();
    const maskPng = decodePngHeader(maskUrl!);
    expect(maskPng.width).toBe(maskPng.height);

    const colorUrl = createTipFromRgba(rgba, w, h, { preserveColor: true });
    expect(colorUrl).toBeTruthy();
    expect(colorUrl).not.toBe(maskUrl);

    const first = startCanvasTipCapture({ keepColors: true });
    expect(canvasTipCaptureKeepsColors()).toBe(true);
    // A plain capture started next is an ink mask again, and cancels the first.
    const second = startCanvasTipCapture();
    expect(canvasTipCaptureKeepsColors()).toBe(false);
    finishCanvasTipCapture(maskUrl);
    expect(await first).toBeNull();
    expect(await second).toBe(maskUrl);
  });

  it('persists isColor on UserBrushTip in storage', () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    try {
      resetUserTipsCacheForTests();
      const saved = addUserTip({
        name: 'Rainbow Leaf',
        dataUrl: 'data:image/png;base64,AAAA',
        source: 'canvas',
        isColor: true,
      });
      expect(saved?.isColor).toBe(true);

      resetUserTipsCacheForTests();
      const reloaded = getUserTips();
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0].isColor).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});
