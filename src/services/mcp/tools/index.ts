import type { McpTool } from '../mcpToolKit';
import { canvasSetupTools } from './canvasSetup';
import { storyboardTools } from './storyboard';
import { scene3dTools } from './scene3d';
import { layerEffectsTools } from './layerEffects';
import { layerShapesTools } from './layerShapes';
import { filesTools } from './files';
import { checkpointTools } from './checkpoints';
import { rasterTools } from './raster';
import { referenceOverlayTools } from './referenceOverlay';
import { referenceTools } from './references';
import { vectorTools } from './vector';
import { copyRegionTools } from './copyRegion';
import { lineTraceTools } from './lineTrace';
import { regionTools } from './regions';
import { trackTools } from './tracks';
import { inkOverTools } from './inkOver';
import { viewTools } from './view';
import { strokeLiveTools } from './strokeLive';
import { gapTools } from './gaps';
import { referencePinTools } from './referencePin';
import { videoTools } from './video';
import { motionPlanTools } from './motionPlan';
import { animationPlayTools } from './animationPlay';
import { compareGuideTools } from './compareGuide';
import { lightTableTools } from './lightTable';

// To add tools, export a `McpTool[]` from `./<feature>.ts` and spread it below.
export const MCP_TOOL_MODULES: readonly McpTool[] = [
  ...storyboardTools,
  ...canvasSetupTools,
  ...scene3dTools,
  ...layerEffectsTools,
  ...layerShapesTools,
  ...filesTools,
  ...checkpointTools,
  ...rasterTools,
  ...referenceOverlayTools,
  ...referenceTools,
  ...vectorTools,
  ...lineTraceTools,
  ...copyRegionTools,
  ...regionTools,
  ...trackTools,
  ...inkOverTools,
  ...viewTools,
  ...strokeLiveTools,
  ...gapTools,
  ...referencePinTools,
  ...videoTools,
  ...motionPlanTools,
  ...animationPlayTools,
  ...compareGuideTools,
  ...lightTableTools,
];
