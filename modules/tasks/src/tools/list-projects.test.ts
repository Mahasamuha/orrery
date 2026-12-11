import { describe, expect, it } from 'vitest';
import { ListProjectsTool } from './list-projects.js';
import { makeCtx } from './testing/util.js';

const tool = new ListProjectsTool();

describe('list_projects', () => {
  it('declares read scope and annotations', () => {
    expect(tool.requiredScopes).toEqual(['tasks.read']);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
  });

  it('validates input', () => {
    expect(tool.input.safeParse({}).success).toBe(true);
    expect(tool.input.safeParse({ include_archived: true }).success).toBe(true);
    expect(tool.input.safeParse({ include_archived: 'yes' }).success).toBe(false);
  });

  it('calls the client and normalises output', async () => {
    const { ctx, backend, signal } = makeCtx({
      listProjects: () =>
        Promise.resolve([
          { id: 1, title: 'Inbox', description: '', parent_project_id: 0, is_archived: false },
          { id: 2, title: 'Sub', description: 'd', parent_project_id: 1, is_archived: true },
          { id: 3, title: 'Bare' },
        ]),
    });
    const out = await tool.execute({ include_archived: true }, ctx);
    expect(backend.calls).toEqual([
      { method: 'listProjects', args: [{ includeArchived: true }, signal] },
    ]);
    expect(out.projects).toEqual([
      { id: 1, title: 'Inbox', description: null, parent_project_id: null, is_archived: false },
      { id: 2, title: 'Sub', description: 'd', parent_project_id: 1, is_archived: true },
      { id: 3, title: 'Bare', description: null, parent_project_id: null, is_archived: false },
    ]);
  });

  it('drops pseudo-projects (Favorites -1, saved filters <= -2)', async () => {
    const { ctx } = makeCtx({
      listProjects: () =>
        Promise.resolve([
          { id: -1, title: 'Favorites' },
          { id: -2, title: 'Saved filter' },
          { id: 0, title: 'Zero' },
          { id: 4, title: 'Real' },
        ]),
    });
    const out = await tool.execute({}, ctx);
    expect(out.projects.map((p) => p.id)).toEqual([4]);
  });

  it('defaults includeArchived to false', async () => {
    const { ctx, backend } = makeCtx({ listProjects: () => Promise.resolve([]) });
    await tool.execute({}, ctx);
    expect(backend.calls[0]?.args[0]).toEqual({ includeArchived: false });
  });
});
