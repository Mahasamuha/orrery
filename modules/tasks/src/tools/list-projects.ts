import { OrreryTool } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import type { VikunjaClient } from '../vikunja/client.js';
import type { TasksToolContext } from './shared.js';

const input = z.object({
  include_archived: z.boolean().optional().describe('Also list archived projects. Default false.'),
});

export class ListProjectsTool extends OrreryTool<typeof input, VikunjaClient> {
  readonly name = 'list_projects';
  override readonly title = 'List projects';
  readonly description =
    'Lists the Vikunja projects the user can access, with their numeric ids. Use the id as project_id in other tools. Archived projects are excluded unless include_archived is true. At most 1000 projects are returned (the client stops after 20 pages of 50).';
  readonly input = input;
  override readonly annotations = { readOnlyHint: true, idempotentHint: true } as const;
  readonly requiredScopes = ['tasks.read'] as const;

  async execute(args: z.output<typeof input>, ctx: TasksToolContext) {
    const client = await ctx.backend();
    const projects = await client.listProjects(
      { includeArchived: args.include_archived === true },
      ctx.signal,
    );
    // Skip pseudo-projects (Favorites is -1, saved filters are <= -2): no other tool accepts them.
    return {
      projects: projects
        .filter((p) => p.id > 0)
        .map((p) => ({
          id: p.id,
          title: p.title,
          description: p.description === undefined || p.description === '' ? null : p.description,
          parent_project_id:
            p.parent_project_id === undefined || p.parent_project_id === 0
              ? null
              : p.parent_project_id,
          is_archived: p.is_archived === true,
        })),
    };
  }
}
