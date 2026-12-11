import { NotFoundError } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { VikunjaApiError } from '../vikunja/client.js';
import { UpdateTaskTool } from './update-task.js';
import { makeCtx, rawTask } from './testing/util.js';

const tool = new UpdateTaskTool();

describe('update_task schema', () => {
  it('accepts valid partial input, including null due_date', () => {
    expect(tool.input.safeParse({ id: 1, title: 'x' }).success).toBe(true);
    expect(tool.input.safeParse({ id: 1, due_date: null }).success).toBe(true);
    expect(tool.input.safeParse({ id: 1, done: false }).success).toBe(true);
    expect(tool.input.safeParse({ id: 1, priority: 0 }).success).toBe(true);
  });

  it('rejects calls with no fields, with a message for the model', () => {
    const res = tool.input.safeParse({ id: 1 });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.message).toMatch(/at least one field/);
  });

  it.each([
    { id: 0, title: 'x' },
    { id: 1, title: '  ' },
    { id: 1, title: 'x'.repeat(251) },
    { id: 1, due_date: 'soon' },
    { id: 1, due_date: '2026-05-01' },
    { id: 1, priority: 6 },
    { id: 1, done: 'yes' },
  ])('rejects %j', (bad) => {
    expect(tool.input.safeParse(bad).success).toBe(false);
  });
});

describe('update_task execute', () => {
  it('reads, merges only provided fields, and writes the full object back', async () => {
    const current = rawTask();
    const { ctx, backend, signal } = makeCtx({
      getTask: () => Promise.resolve(current),
      updateTask: (_id: number, body: Record<string, unknown>) =>
        Promise.resolve(rawTask({ ...body, title: 'New' })),
    });
    const out = await tool.execute(tool.input.parse({ id: 7, title: 'New', priority: 4 }), ctx);

    expect(backend.calls.map((c) => c.method)).toEqual(['getTask', 'updateTask']);
    expect(backend.calls[0]?.args).toEqual([7, signal]);
    const [id, body, sig] = backend.calls[1]?.args as [
      number,
      Record<string, unknown>,
      AbortSignal,
    ];
    expect(id).toBe(7);
    expect(sig).toBe(signal);
    expect(body).toEqual({ ...current, title: 'New', priority: 4 });
    // Unspecified fields are preserved verbatim.
    expect(body['labels']).toEqual(current.labels);
    expect(body['repeat_after']).toBe(3600);
    expect(body['percent_done']).toBe(0.5);
    expect(body['custom_unknown_field']).toEqual({ nested: [1, 2] });
    expect(body['description']).toBe('<p>hi</p>');
    expect(out.task.priority).toBe(4);
  });

  it('does not mutate the object returned by getTask', async () => {
    const current = rawTask();
    const { ctx } = makeCtx({
      getTask: () => Promise.resolve(current),
      updateTask: () => Promise.resolve(rawTask()),
    });
    await tool.execute(tool.input.parse({ id: 7, title: 'New' }), ctx);
    expect(current.title).toBe('Write tests');
  });

  it('sets a normalised due date', async () => {
    const { ctx, backend } = makeCtx({
      getTask: () => Promise.resolve(rawTask()),
      updateTask: () => Promise.resolve(rawTask()),
    });
    await tool.execute(tool.input.parse({ id: 7, due_date: '2026-05-01T10:00:00+02:00' }), ctx);
    expect((backend.calls[1]?.args[1] as Record<string, unknown>)['due_date']).toBe(
      '2026-05-01T08:00:00Z',
    );
  });

  it('clears the due date with null by writing the zero time', async () => {
    const { ctx, backend } = makeCtx({
      getTask: () => Promise.resolve(rawTask({ due_date: '2026-05-01T08:00:00Z' })),
      updateTask: () => Promise.resolve(rawTask()),
    });
    const out = await tool.execute(tool.input.parse({ id: 7, due_date: null }), ctx);
    expect((backend.calls[1]?.args[1] as Record<string, unknown>)['due_date']).toBe(
      '0001-01-01T00:00:00Z',
    );
    expect(out.task.due_date).toBeNull();
  });

  it('applies falsy values (done=false, priority=0, empty description)', async () => {
    const { ctx, backend } = makeCtx({
      getTask: () => Promise.resolve(rawTask({ done: true })),
      updateTask: () => Promise.resolve(rawTask()),
    });
    await tool.execute(tool.input.parse({ id: 7, done: false, priority: 0, description: '' }), ctx);
    expect(backend.calls[1]?.args[1]).toMatchObject({ done: false, priority: 0, description: '' });
  });

  it('404 on read -> NotFoundError and no write', async () => {
    const cause = new VikunjaApiError(404, 'x');
    const { ctx, backend } = makeCtx({
      getTask: () => Promise.reject(cause),
      updateTask: () => Promise.resolve(rawTask()),
    });
    const err = await tool
      .execute(tool.input.parse({ id: 7, title: 'x' }), ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as NotFoundError).what).toBe('task 7');
    expect(backend.calls.map((c) => c.method)).toEqual(['getTask']);
  });

  it('mapError: 404 -> NotFoundError, others -> undefined', () => {
    expect(tool.mapError(new VikunjaApiError(404, 'x'))).toBeInstanceOf(NotFoundError);
    expect(tool.mapError(new Error('x'))).toBeUndefined();
  });
});
