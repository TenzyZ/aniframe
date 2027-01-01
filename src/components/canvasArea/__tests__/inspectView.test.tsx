import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { useDocumentStore } from '../../../stores/useDocumentStore';
import { inspectDisplay, useInspectStore } from '../../../stores/useInspectStore';
import type { BrushSettings } from '../../../types/editor';
import { StatusBar } from '../../StatusBar';

const layers = [{ id: 'ink' }, { id: 'layer-bg-doc' }];

/** The opening tag and label of one status bar button. */
function button(id: string): string {
  const html = renderToStaticMarkup(
    <StatusBar
      tool="brush"
      brushSettings={{ smoothing: false, stabilization: 0 } as BrushSettings}
      zoom={1}
      rotation={0}
      onResetRotation={() => {}}
    />
  );
  return new RegExp(`<button[^>]*data-testid="${id}"[^>]*>[^<]*`).exec(html)![0];
}

beforeEach(() => {
  useDocumentStore.setState({ activeDocumentId: 'doc' });
  useInspectStore.getState().setPixels('auto');
  useInspectStore.getState().toggleGreenBacking(false);
});

describe('the inspection view on screen', () => {
  it('hides only the paper and shows green, over the cel that was already hidden', () => {
    const cels = { 'cel-2': false };
    expect(inspectDisplay({ pixels: 'auto', backing: false }, layers, cels)).toEqual({
      pixelFilter: 'auto',
      backingColor: null,
      celVisibilityOverrides: cels,
    });
    expect(inspectDisplay({ pixels: 'sharp', backing: true }, layers, cels)).toEqual({
      pixelFilter: 'sharp',
      backingColor: [0, 1, 0, 1],
      celVisibilityOverrides: { 'cel-2': false, 'layer-bg-doc': false },
    });
    expect(cels).toEqual({ 'cel-2': false });
  });

  it("shows an agent's switch on two pressed buttons", () => {
    expect(button('status-sharp-pixels')).toMatch(/aria-pressed="false".*>Sharp pixels$/);
    expect(button('status-green-backing')).toMatch(/aria-pressed="false".*>Green backing$/);
    useInspectStore.getState().setPixels('smooth');
    useInspectStore.getState().toggleGreenBacking(true);
    expect(button('status-sharp-pixels')).toMatch(/aria-pressed="true".*>Smooth pixels$/);
    expect(button('status-green-backing')).toMatch(/aria-pressed="true"/);
  });
});
