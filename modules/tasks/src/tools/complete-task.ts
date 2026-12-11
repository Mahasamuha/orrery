import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import { readMergeWrite, taskId } from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({
  id: taskId.describe('Numeric Vikunja task id (not the #identifier).'),
  done: z.boolean().default(true).describe('true (default) completes the task; false reopens it.'),
});

export class CompleteTaskTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'complete_task';
  override readonly title = 'Complete task';
  readonly description =
    'Marks the task with the numeric id as done, or reopens it with done=false. A repeating task is not left done: Vikunja moves its dates forward, keeps it open (done is false in the result) and resets its description checklist. The update is read-then-write, so an edit made elsewhere in between is overwritten.';
  readonly input = input;
  override readonly annotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  } as const;
  readonly requiredScopes = ['tasks.write'] as const;

  async execute(args: z.output<typeof input>, ctx: TasksToolContext) {
    return readMergeWrite(ctx, args.id, { done: args.done });
  }
}
