import { NotFoundError } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { VikunjaApiError } from '../vikunja/client.js';
import { CreateTaskTool } from './create-task.js';
import { makeCtx, rawTask } from './testing/util.js';

const tool = new CreateTaskTool();

describe('create_task schema', () => {
  it('accepts valid input and trims title', () => {
    const parsed = tool.input.parse({
      project_id: 1,
      title: '  Buy milk  ',
      description: 'd',
      due_date: '2026-05-01T10:00:00+02:00',
      priority: 5,
    });
    expect(parsed.title).toBe('Buy milk');
  });

  it.each([
    { title: 'x' },
    { project_id: 0, title: 'x' },
    { project_id: 1, title: '   ' },
    { project_id: 1, title: '' },
    { project_id: 1, title: 'x'.repeat(251) },
    { project_id: 1, title: 'x', description: 'd'.repeat(10001) },
    { project_id: 1, title: 'x', due_date: '2026-05-01' },
    { project_id: 1, title: 'x', priority: 6 },
    { project_id: 1, title: 'x', priority: -1 },
    { project_id: 1, title: 'x', priority: 1.5 },
  ])('rejects %j', (bad) => {
    expect(tool.input.safeParse(bad).success).toBe(false);
  });
});

describe('create_task execute', () => {
  it('sends only provided fields, with normalised due_date', async () => {
    const { ctx, backend, signal } = makeCtx({ createTask: () => Promise.resolve(rawTask()) });
    const out = await tool.execute(
      tool.input.parse({ project_id: 3, title: 'T', due_date: '2026-05-01T10:00:00+02:00' }),
      ctx,
    );
    expect(backend.calls).toEqual([
      {
        method: 'createTask',
        args: [3, { title: 'T', due_date: '2026-05-01T08:00:00Z' }, signal],
      },
    ]);
    expect(out.task.id).toBe(7);
  });

  it('includes description and priority when given (including 0)', async () => {
    const { ctx, backend } = makeCtx({ createTask: () => Promise.resolve(rawTask()) });
    await tool.execute(
      tool.input.parse({ project_id: 3, title: 'T', description: 'd', priority: 0 }),
      ctx,
    );
    expect(backend.calls[0]?.args[1]).toEqual({ title: 'T', description: 'd', priority: 0 });
  });

  it('404 -> NotFoundError for the project', async () => {
    const cause = new VikunjaApiError(404, 'x');
    const { ctx } = makeCtx({ createTask: () => Promise.reject(cause) });
    const err = await tool
      .execute(tool.input.parse({ project_id: 9, title: 'T' }), ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as NotFoundError).what).toBe('project 9');
    expect((err as NotFoundError).cause).toBe(cause);
  });

  it('mapError: 404 -> NotFoundError, others -> undefined', () => {
    expect(tool.mapError(new VikunjaApiError(404, 'x'))).toBeInstanceOf(NotFoundError);
    expect(tool.mapError(new VikunjaApiError(400, 'x'))).toBeUndefined();
  });
});
