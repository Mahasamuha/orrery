import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import type { VikunjaTaskWrite } from '../vikunja/types.js';
import { ZERO_TIME, isoDatetime, normaliseDatetime, readMergeWrite, taskId } from './shared.js';
import type { TasksToolContext } from './shared.js';

const input = z
  .object({
    id: taskId.describe('Numeric Vikunja task id (not the #identifier).'),
    title: z.string().trim().min(1).max(250).optional(),
    description: z
      .string()
      .max(10000)
      .optional()
      .describe("Replaces the description. Sent as-is; Vikunja's editor renders HTML."),
    due_date: isoDatetime.nullable().optional().describe('ISO 8601 datetime, or null to clear.'),
    priority: z.number().int().min(0).max(5).optional(),
    done: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.description !== undefined ||
      v.due_date !== undefined ||
      v.priority !== undefined ||
      v.done !== undefined,
    {
      error:
        'Provide at least one field to change besides id: title, description, due_date, priority or done.',
    },
  );

export class UpdateTaskTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'update_task';
  override readonly title = 'Update task';
  readonly description =
    "Changes only the fields given on the task with the numeric id; all other fields stay as they are. The update is read-then-write, so an edit made elsewhere in between is overwritten. due_date is an ISO 8601 datetime with Z or an offset, or null to clear it; description is sent as-is (Vikunja's editor renders HTML).";
  readonly input = input;
  override readonly annotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  } as const;
  readonly requiredScopes = ['tasks.write'] as const;

  async execute(args: z.output<typeof input>, ctx: TasksToolContext) {
    const changes: VikunjaTaskWrite = {
      ...(args.title !== undefined && { title: args.title }),
      ...(args.description !== undefined && { description: args.description }),
      ...(args.due_date !== undefined && {
        due_date: args.due_date === null ? ZERO_TIME : normaliseDatetime(args.due_date),
      }),
      ...(args.priority !== undefined && { priority: args.priority }),
      ...(args.done !== undefined && { done: args.done }),
    };
    return readMergeWrite(ctx, args.id, changes);
  }
}
