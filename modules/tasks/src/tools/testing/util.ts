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

/** A task as Vikunja v2.8.0 returns it (live PUT /projects/{id}/tasks sample), with a few non-default values. */
export function rawTask(over: Partial<VikunjaTask> = {}): VikunjaTask {
  return {
    assignees: [],
    attachments: null,
    bucket_id: 0,
    cover_image_attachment_id: 0,
    created: '2026-01-01T00:00:00.495912671Z',
    created_by: {
      created: '2026-01-01T00:00:00Z',
      id: 1,
      name: '',
      updated: '2026-01-01T00:00:00Z',
      username: 'it1',
    },
    description: '<p>hi</p>',
    done: false,
    done_at: '0001-01-01T00:00:00Z',
    due_date: '0001-01-01T00:00:00Z',
    end_date: '0001-01-01T00:00:00Z',
    hex_color: '',
    id: 7,
    identifier: '#7',
    index: 7,
    is_favorite: false,
    labels: [
      { id: 1, title: 'home', hex_color: 'ff0000' },
      { id: 2, title: 'urgent' },
    ],
    percent_done: 0.5,
    position: 0,
    priority: 2,
    project_id: 3,
    reactions: null,
    related_tasks: null,
    reminders: null,
    repeat_after: 3600,
    repeat_mode: 0,
    start_date: '0001-01-01T00:00:00Z',
    title: 'Write tests',
    updated: '2026-01-02T00:00:00.495914711Z',
    ...over,
  };
}
