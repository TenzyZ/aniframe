/** `animation_play`: plays a range of the animation on the artist's screen, at any speed, without an export. */
import { startAgentPlay, stopAgentPlay, usePlaybackStore } from '../../../utils/animationPlayback';
import { frame, objectSchema } from '../mcpSchema';
import { ToolError, requireTimeline, textResult, type McpTool, type McpToolContext } from '../mcpToolKit';

function stop({ ctx, snapshot }: McpToolContext) {
  if (usePlaybackStore.getState().play?.docId !== ctx.docId) {
    return textResult(
      snapshot.timeline?.isPlaying
        ? 'The artist is playing the animation, so it was left running.'
        : 'Nothing was playing.',
      { playing: Boolean(snapshot.timeline?.isPlaying) }
    );
  }
  stopAgentPlay();
  return textResult('Stopped. The playhead is back where it was.', { playing: false });
}

export const animationPlayTools: McpTool[] = [
  {
    name: 'animation_play',
    title: 'Play the animation',
    description:
      "Play frames from..to on the artist's screen at speed (1 = normal, 0.25 = slow), once or looped, or stop. Your own review of timing is animation_preview mode timing.",
    schema: objectSchema(
      {
        action: { type: 'string', enum: ['play', 'stop'] },
        from: frame,
        to: frame,
        speed: { type: 'number', minimum: 0.1, maximum: 2 },
        loop: { type: 'boolean' },
      },
      ['action']
    ),
    kind: 'editor',
    async run(tool) {
      const { args, ctx, snapshot, options } = tool;
      if (args.action === 'stop') return stop(tool);

      const { fps, totalFrames, currentFrame } = requireTimeline(snapshot);
      const from = (args.from as number | undefined) ?? 0;
      const to = (args.to as number | undefined) ?? totalFrames - 1;
      if (from > to || to >= totalFrames) {
        throw new ToolError(`from and to must lie in 0..${totalFrames - 1}, from first. Nothing was played.`);
      }
      const speed = (args.speed as number | undefined) ?? 1;
      const loop = args.loop === true;
      if (usePlaybackStore.getState().host !== ctx.docId) {
        throw new ToolError('The animation timeline is not on screen, so nothing can play. Ask the artist to show it.');
      }
      if (options.isRevoked?.()) throw new ToolError('Agent access was turned off.');
      startAgentPlay({ docId: ctx.docId, from, to, speed, loop, back: currentFrame, isRevoked: options.isRevoked });

      const seconds = Math.round(((to - from + 1) / (fps * speed)) * 100) / 100;
      return textResult(
        `Playing frames ${from}..${to} at ${speed * 100}% speed, ${seconds} s${loop ? ' a loop, until stopped' : ', once'}. ` +
          `The playhead returns to frame ${currentFrame} afterwards. Edits wait while it plays. ` +
          'You cannot see it: judge timing with animation_preview mode timing.',
        { playing: true, from, to, speed, loop, seconds, fps }
      );
    },
  },
];
