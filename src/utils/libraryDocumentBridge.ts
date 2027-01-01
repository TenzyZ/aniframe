import type { CanvasDimensions, LayerItem, ToneLayerSettings } from '../types/editor';

export interface LibraryDocumentBridge {
  getActiveDocumentId: () => string | null;
  getDimensions: () => CanvasDimensions;
  getLayers: () => LayerItem[];
  getActiveLayerId: () => string;
  getSelectedLayerIds: () => string[];
  commitLayers: (nextLayers: LayerItem[], nextActiveLayerId?: string) => void;
  updateLayerThumbnail: (layerId: string, force?: boolean) => void;
  setToneSettings: (layerId: string, patch: ToneLayerSettings) => void;
}

let activeBridge: LibraryDocumentBridge | null = null;

export function registerLibraryDocumentBridge(bridge: LibraryDocumentBridge | null): void {
  activeBridge = bridge;
}

export function getLibraryDocumentBridge(): LibraryDocumentBridge | null {
  return activeBridge;
}
