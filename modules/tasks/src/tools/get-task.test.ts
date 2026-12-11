import { NotFoundError } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { VikunjaApiError } from '../vikunja/client.js';
import { GetTaskTool } from './get-task.js';
import { makeCtx, rawTask } from './testing/util.js';

const tool = new GetTaskTool();
const notFound = new VikunjaApiError(404, 'nope');

describe('get_task', () => {
  it('validates input', () => {
    expect(tool.input.safeParse({ id: 5 }).success).toBe(true);
    expect(tool.input.safeParse({ id: 0 }).success).toBe(false);
    expect(tool.input.safeParse({ id: '5' }).success).toBe(false);
    expect(tool.input.safeParse({}).success).toBe(false);
  });

  it('fetches and projects, normalising zero dates and empty strings', async () => {
    const { ctx, backend, signal } = makeCtx({
      getTask: () => Promise.resolve(rawTask({ description: '', identifier: '' })),
    });
    const out = await tool.execute({ id: 7 }, ctx);
    expect(backend.calls).toEqual([{ method: 'getTask', args: [7, signal] }]);
    expect(out).toEqual({
      task: {
        id: 7,
        identifier: null,
        title: 'Write tests',
        description: null,
        done: false,
        done_at: null,
        due_date: null,
        priority: 2,
        project_id: 3,
        labels: ['home', 'urgent'],
        created: '2026-01-01T00:00:00Z',
        updated: '2026-01-02T00:00:00Z',
      },
    });
  });

  it('normalises output timestamps to UTC and nulls unparseable ones', async () => {
    const { ctx } = makeCtx({
      getTask: () =>
        Promise.resolve(
          rawTask({
            due_date: '2026-05-01T10:00:00+02:00',
            done_at: 'garbage',
            created: '2026-12-11T04:44:09.495912671Z',
            updated: '0001-01-01T00:00:00+01:00',
          }),
        ),
    });
    const { task } = await tool.execute({ id: 7 }, ctx);
    expect(task).toMatchObject({
      due_date: '2026-05-01T08:00:00Z',
      done_at: null,
      created: '2026-12-11T04:44:09Z',
      updated: null,
    });
  });

  it('keeps real dates and handles null labels', async () => {
    const { ctx } = makeCtx({
      getTask: () =>
        Promise.resolve(rawTask({ due_date: '2026-05-01T08:00:00Z', labels: null, done: true })),
    });
    const { task } = await tool.execute({ id: 7 }, ctx);
    expect(task).toMatchObject({ due_date: '2026-05-01T08:00:00Z', labels: [], done: true });
  });

  it('throws NotFoundError naming the id on 404, chaining cause', async () => {
    const { ctx } = makeCtx({ getTask: () => Promise.reject(notFound) });
    const err = await tool.execute({ id: 42 }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as NotFoundError).what).toBe('task 42');
    expect((err as NotFoundError).cause).toBe(notFound);
  });

  it('propagates non-404 errors unchanged', async () => {
    const boom = new VikunjaApiError(500, 'boom');
    const { ctx } = makeCtx({ getTask: () => Promise.reject(boom) });
    await expect(tool.execute({ id: 1 }, ctx)).rejects.toBe(boom);
  });
});
