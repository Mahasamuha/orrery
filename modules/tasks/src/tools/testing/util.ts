import { fakeBackend } from '@mahasamuha/orrery-kit/testing';
import type { VikunjaClient } from '../../vikunja/client.js';
import type { VikunjaTask } from '../../vikunja/types.js';
import type { TasksToolContext } from '../shared.js';

/** Test-only helpers shared by the tool tests. */
export function makeCtx(impl: Partial<VikunjaClient>): {
  ctx: TasksToolContext;
  backend: ReturnType<typeof fakeBackend<VikunjaClient>>;
  signal: AbortSignal;
} {
  const backend = fakeBackend<VikunjaClient>(impl);
  const signal = new AbortController().signal;
  const ctx = { backend: () => Promise.resolve(backend), signal } as unknown as TasksToolContext;
  return { ctx, backend, signal };
}

export function rawTask(over: Partial<VikunjaTask> = {}): VikunjaTask {
  return {
    id: 7,
    title: 'Write tests',
    description: '<p>hi</p>',
    done: false,
    done_at: '0001-01-01T00:00:00Z',
    due_date: '0001-01-01T00:00:00Z',
    priority: 2,
    project_id: 3,
    identifier: '#7',
    percent_done: 0.5,
    repeat_after: 3600,
    labels: [
      { id: 1, title: 'home', hex_color: 'ff0000' },
      { id: 2, title: 'urgent' },
    ],
    created: '2026-01-01T00:00:00Z',
    updated: '2026-01-02T00:00:00Z',
    custom_unknown_field: { nested: [1, 2] },
    ...over,
  };
}
