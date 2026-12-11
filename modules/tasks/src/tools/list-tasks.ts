import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import { isoDatetime, normaliseDatetime, projectTask, taskId } from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({
  project_id: taskId.optional().describe('Numeric project id; omit to search all projects.'),
  done: z.boolean().optional().describe('true for completed tasks only, false for open only.'),
  search: z.string().min(1).max(200).optional().describe('Text to search for in tasks.'),
  due_before: isoDatetime.optional().describe('ISO 8601 datetime; tasks due before this instant.'),
  due_after: isoDatetime.optional().describe('ISO 8601 datetime; tasks due after this instant.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(50)
    .describe('Maximum tasks to return (1-50). Default 50.'),
});

type Input = z.output<typeof input>;

/**
 * Builds a Vikunja filter from typed inputs only. Syntax: `field op value` joined with `&&`;
 * unquoted values are quoted by Vikunja's preprocessor (task_collection_filter.go:245-267).
 */
export function buildFilter(
  args: Pick<Input, 'done' | 'due_before' | 'due_after'>,
): string | undefined {
  const parts: string[] = [];
  if (args.done !== undefined) parts.push(`done = ${args.done ? 'true' : 'false'}`);
  if (args.due_before !== undefined) {
    parts.push(`due_date < ${normaliseDatetime(args.due_before)}`);
  }
  if (args.due_after !== undefined) parts.push(`due_date > ${normaliseDatetime(args.due_after)}`);
  return parts.length === 0 ? undefined : parts.join(' && ');
}

export class ListTasksTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'list_tasks';
  override readonly title = 'List tasks';
  readonly description =
    'Lists tasks, sorted by due date then id, optionally filtered by project, done state, text search and due-date range (ISO 8601 datetimes). Tasks without a due date sort last. Returns at most `limit` tasks (default 50, max 50); `truncated` is true when more may exist. Task descriptions are HTML.';
  readonly input = input;
  override readonly annotations = { readOnlyHint: true, idempotentHint: true } as const;
  readonly requiredScopes = ['tasks.read'] as const;

  async execute(args: Input, ctx: TasksToolContext) {
    const client = await ctx.backend();
    const filter = buildFilter(args);
    const tasks = await client.listTasks(
      {
        ...(args.project_id !== undefined && { projectId: args.project_id }),
        ...(filter !== undefined && { filter }),
        ...(args.search !== undefined && { search: args.search }),
        page: 1,
        perPage: args.limit,
        sortBy: ['due_date', 'id'],
        orderBy: ['asc', 'asc'],
      },
      ctx.signal,
    );
    return { tasks: tasks.map(projectTask), truncated: tasks.length === args.limit };
  }
}
