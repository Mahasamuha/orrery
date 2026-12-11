import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import { notFoundMapper, readMergeWrite, taskId } from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({
  id: taskId.describe('Numeric Vikunja task id (not the #identifier).'),
  done: z.boolean().default(true).describe('true (default) completes the task; false reopens it.'),
});

export class CompleteTaskTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'complete_task';
  override readonly title = 'Complete task';
  readonly description =
    'Marks the task with the numeric id as done, or reopens it with done=false. Changes nothing else.';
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

  override mapError = notFoundMapper('task');
}
