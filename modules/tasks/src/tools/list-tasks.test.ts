import { describe, expect, it } from 'vitest';
import { ListTasksTool, buildFilter } from './list-tasks.js';
import { makeCtx, rawTask } from './testing/util.js';

const tool = new ListTasksTool();

describe('list_tasks schema', () => {
  it('applies default limit and accepts valid input', () => {
    const parsed = tool.input.parse({});
    expect(parsed.limit).toBe(50);
    expect(
      tool.input.safeParse({
        project_id: 3,
        done: false,
        search: 'milk',
        due_before: '2026-05-01T10:00:00+02:00',
        due_after: '2026-04-01T00:00:00Z',
        limit: 10,
      }).success,
    ).toBe(true);
  });

  it.each([
    { project_id: 0 },
    { project_id: 1.5 },
    { done: 'false' },
    { search: '' },
    { search: 'x'.repeat(201) },
    { due_before: '2026-05-01' },
    { due_before: '2026-05-01T10:00:00' },
    { due_after: 'tomorrow' },
    { limit: 0 },
    { limit: 51 },
    { limit: 2.5 },
  ])('rejects %j', (bad) => {
    expect(tool.input.safeParse(bad).success).toBe(false);
  });
});

describe('buildFilter', () => {
  it('returns undefined with no filters', () => {
    expect(buildFilter({})).toBeUndefined();
  });
  it('builds each combination', () => {
    expect(buildFilter({ done: false })).toBe('done = false');
    expect(buildFilter({ done: true })).toBe('done = true');
    expect(buildFilter({ due_before: '2026-05-01T10:00:00+02:00' })).toBe(
      'due_date < 2026-05-01T08:00:00Z',
    );
    expect(buildFilter({ due_after: '2026-04-01T00:00:00.123Z' })).toBe(
      'due_date > 2026-04-01T00:00:00Z',
    );
    expect(
      buildFilter({
        done: false,
        due_after: '2026-04-01T00:00:00Z',
        due_before: '2026-05-01T00:00:00Z',
      }),
    ).toBe('done = false && due_date < 2026-05-01T00:00:00Z && due_date > 2026-04-01T00:00:00Z');
  });
});

describe('list_tasks execute', () => {
  it('passes typed args, sorting and paging to the client', async () => {
    const { ctx, backend, signal } = makeCtx({ listTasks: () => Promise.resolve([rawTask()]) });
    const out = await tool.execute(
      tool.input.parse({ project_id: 3, done: false, search: 'milk', limit: 5 }),
      ctx,
    );
    expect(backend.calls).toEqual([
      {
        method: 'listTasks',
        args: [
          {
            projectId: 3,
            filter: 'done = false',
            search: 'milk',
            page: 1,
            perPage: 5,
            sortBy: ['due_date', 'id'],
            orderBy: ['asc', 'asc'],
          },
          signal,
        ],
      },
    ]);
    expect(out.truncated).toBe(false);
    expect(out.tasks[0]).toMatchObject({ id: 7, due_date: null, labels: ['home', 'urgent'] });
  });

  it('omits unset optional args', async () => {
    const { ctx, backend } = makeCtx({ listTasks: () => Promise.resolve([]) });
    await tool.execute(tool.input.parse({}), ctx);
    const q = backend.calls[0]?.args[0] as Record<string, unknown>;
    expect(q).not.toHaveProperty('filter');
    expect(q).not.toHaveProperty('projectId');
    expect(q).not.toHaveProperty('search');
    expect(q['perPage']).toBe(50);
  });

  it('flags truncation when the result length equals the limit', async () => {
    const { ctx } = makeCtx({ listTasks: () => Promise.resolve([rawTask(), rawTask({ id: 8 })]) });
    expect((await tool.execute(tool.input.parse({ limit: 2 }), ctx)).truncated).toBe(true);
  });

  it('never puts search text in the filter', async () => {
    const { ctx, backend } = makeCtx({ listTasks: () => Promise.resolve([]) });
    const evil = `x' || done = true && title like '%`;
    await tool.execute(tool.input.parse({ search: evil, done: false }), ctx);
    const q = backend.calls[0]?.args[0] as { filter: string; search: string };
    expect(q.search).toBe(evil);
    expect(q.filter).toBe('done = false');
  });
});
