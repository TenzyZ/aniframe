import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDocumentStore } from '../useDocumentStore';
import { toggleGreenBacking, toggleSharpPixels, useInspectStore } from '../useInspectStore';

const kept = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => kept.set(key, value),
});

describe('the inspection view', () => {
  beforeEach(() => {
    kept.clear();
    useDocumentStore.setState({ activeDocumentId: 'a' });
    useInspectStore.getState().setPixels('auto');
    useInspectStore.getState().toggleGreenBacking(false);
  });

  it('remembers the pixel setting and never the green backing', async () => {
    toggleSharpPixels();
    toggleGreenBacking();
    expect(useInspectStore.getState()).toMatchObject({ pixels: 'sharp', backing: true });
    vi.resetModules();
    const reopened = await import('../useInspectStore');
    expect(reopened.useInspectStore.getState()).toMatchObject({ pixels: 'sharp', backing: false });
    toggleSharpPixels();
    expect(useInspectStore.getState().pixels).toBe('auto');
  });

  it('turns the backing off when the document changes or closes', () => {
    for (const next of ['b', null]) {
      useDocumentStore.setState({ activeDocumentId: 'a' });
      toggleGreenBacking();
      expect(useInspectStore.getState().backing).toBe(true);
      useDocumentStore.setState({ activeDocumentId: next });
      expect(useInspectStore.getState().backing).toBe(false);
    }
  });
});
