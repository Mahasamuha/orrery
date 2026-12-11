import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import {
  isoDatetime,
  normaliseDatetime,
  notFoundMapper,
  projectTask,
  taskId,
  withNotFound,
} from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({
  project_id: taskId.describe('Numeric project id (see list_projects).'),
  title: z.string().trim().min(1).max(250),
  description: z.string().max(10000).optional().describe('Task description; Vikunja stores HTML.'),
  due_date: isoDatetime.optional().describe('ISO 8601 datetime with Z or offset.'),
  priority: z.number().int().min(0).max(5).optional().describe('0 (none) to 5 (highest).'),
});

export class CreateTaskTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'create_task';
  override readonly title = 'Create task';
  readonly description =
    'Creates a task in the project with the given numeric project_id. due_date is an ISO 8601 datetime; priority is 0-5; description is stored as HTML.';
  readonly input = input;
  override readonly annotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  } as const;
  readonly requiredScopes = ['tasks.write'] as const;

  async execute(args: z.output<typeof input>, ctx: TasksToolContext) {
    const client = await ctx.backend();
    const body = {
      title: args.title,
      ...(args.description !== undefined && { description: args.description }),
      ...(args.due_date !== undefined && { due_date: normaliseDatetime(args.due_date) }),
      ...(args.priority !== undefined && { priority: args.priority }),
    };
    const task = await withNotFound(`project ${String(args.project_id)}`, () =>
      client.createTask(args.project_id, body, ctx.signal),
    );
    return { task: projectTask(task) };
  }

  override mapError = notFoundMapper('project');
}
