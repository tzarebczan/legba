import { z } from 'zod';
import { parse } from './job.mjs';

export const intentSchema = z.strictObject({
  output: z.enum(['text', 'html', 'links', 'screenshot', 'computed']).default('text'),
  turns: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(1)
    .describe('Expected client calls after combining fixed actions into one render.'),
  needsBranching: z.boolean().default(false),
  checkpoint: z.boolean().default(false),
  samePageAfterResume: z.boolean().default(false),
});

export function recommendBrowserMode(intent, capabilities) {
  const { output, turns, needsBranching, checkpoint, samePageAfterResume } = parse(intentSchema, intent);
  const { code = false, workflows = false, vmWorkflows = false } = capabilities;
  const available = ['raw', ...(code ? ['code'] : []), ...(workflows ? ['workflow'] : [])];
  function choose(mode, reason) {
    return { mode, reason, available };
  }
  if (samePageAfterResume || checkpoint) {
    if (['screenshot', 'html', 'links'].includes(output)) {
      return choose(
        null,
        'Checkpoint programs return data and text. Split out the final document or image capture.',
      );
    }
    if (!workflows || (samePageAfterResume && !vmWorkflows)) {
      return choose(
        null,
        samePageAfterResume
          ? 'A VM workflow is required to retain the page.'
          : 'Durable workflow storage is unavailable.',
      );
    }
    return {
      ...choose('workflow', 'Use an explicit checkpoint to save progress between calls.'),
      ...(samePageAfterResume ? { isolation: 'vm' } : {}),
    };
  }
  if (['screenshot', 'html', 'links'].includes(output))
    return choose('raw', 'Render can return this artifact directly.');
  if (code && (needsBranching || output === 'computed' || turns > 1)) {
    return choose('code', 'Run dependent actions and calculations together and return only the result.');
  }
  return choose(
    'raw',
    code
      ? 'Batch a fixed sequence into one render without interpreter startup.'
      : 'Only direct browser operations are enabled. Compute in the client.',
  );
}
