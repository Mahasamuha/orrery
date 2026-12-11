import { NotFoundError } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { VikunjaApiError } from '../vikunja/client.js';
import { CompleteTaskTool } from './complete-task.js';
import { makeCtx, rawTask } from './testing/util.js';

const tool = new CompleteTaskTool();

describe('complete_task', () => {
  it('defaults done to true and validates ids', () => {
    expect(tool.input.parse({ id: 1 })).toEqual({ id: 1, done: true });
    expect(tool.input.parse({ id: 1, done: false }).done).toBe(false);
    expect(tool.input.safeParse({ id: 0 }).success).toBe(false);
    expect(tool.input.safeParse({ id: 1, done: 'x' }).success).toBe(false);
  });

  it('changes only done and preserves everything else', async () => {
    const current = rawTask({ due_date: '2026-05-01T08:00:00Z' });
    const { ctx, backend, signal } = makeCtx({
      getTask: () => Promise.resolve(current),
      updateTask: (_id: number, body: Record<string, unknown>) => Promise.resolve(rawTask(body)),
    });
    const out = await tool.execute(tool.input.parse({ id: 7 }), ctx);
    expect(backend.calls).toEqual([
      { method: 'getTask', args: [7, signal] },
      { method: 'updateTask', args: [7, { ...current, done: true }, signal] },
    ]);
    expect(out.task.done).toBe(true);
    expect(out.task.labels).toEqual(['home', 'urgent']);
  });

  it('reopens with done=false', async () => {
    const { ctx, backend } = makeCtx({
      getTask: () => Promise.resolve(rawTask({ done: true })),
      updateTask: () => Promise.resolve(rawTask()),
    });
    await tool.execute(tool.input.parse({ id: 7, done: false }), ctx);
    expect((backend.calls[1]?.args[1] as Record<string, unknown>)['done']).toBe(false);
  });

  it('404 -> NotFoundError; mapError behaves', async () => {
    const { ctx } = makeCtx({ getTask: () => Promise.reject(new VikunjaApiError(404, 'x')) });
    await expect(tool.execute({ id: 3, done: true }, ctx)).rejects.toBeInstanceOf(NotFoundError);
    expect(tool.mapError(new VikunjaApiError(404, 'x'))).toBeInstanceOf(NotFoundError);
    expect(tool.mapError(new VikunjaApiError(503, 'x'))).toBeUndefined();
  });
});
