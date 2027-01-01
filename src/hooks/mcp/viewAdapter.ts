/** `view_set` on the live editor. It only changes the screen, so there is nothing to commit. */
import type { AgentCamera } from '../../services/mcp/agentCamera';
import { ToolError } from '../../services/mcp/mcpToolKit';
import type { ViewAdapter } from '../../services/mcp/tools/view';
import { useInspectStore } from '../../stores/useInspectStore';
import type { AdapterKit } from './adapterKit';

export function createViewAdapter(kit: AdapterKit, camera: { current: AgentCamera | null }): ViewAdapter {
  return {
    async set(docId, request) {
      kit.ensureActive(docId);
      if (!camera.current) throw new ToolError('The canvas is not on screen. The view did not move.');
      return camera.current.viewSet(request);
    },
    show(docId, { pixels, backing }) {
      kit.ensureActive(docId);
      const inspect = useInspectStore.getState();
      if (pixels) inspect.setPixels(pixels);
      if (backing) inspect.toggleGreenBacking(backing === 'green');
    },
  };
}
