import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import { notFoundMapper, projectTask, taskId, withNotFound } from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({ id: taskId.describe('Numeric Vikunja task id (not the #identifier).') });

export class GetTaskTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'get_task';
  override readonly title = 'Get task';
  readonly description =
    'Fetches one task by its numeric Vikunja id (not the #identifier). The description is HTML.';
  readonly input = input;
  override readonly annotations = { readOnlyHint: true, idempotentHint: true } as const;
  readonly requiredScopes = ['tasks.read'] as const;

  async execute(args: z.output<typeof input>, ctx: TasksToolContext) {
    const client = await ctx.backend();
    const task = await withNotFound(`task ${String(args.id)}`, () =>
      client.getTask(args.id, ctx.signal),
    );
    return { task: projectTask(task) };
  }

  /** mapError cannot see the input, so the id-bearing 404 is raised in execute; this is the fallback. */
  override mapError = notFoundMapper('task');
}
