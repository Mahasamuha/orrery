import { NotFoundError, type OrreryError, type ToolContext } from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import { VikunjaApiError, type VikunjaClient } from '../vikunja/client.js';
import type { VikunjaTask, VikunjaTaskWrite } from '../vikunja/types.js';

export type TasksToolContext = ToolContext<VikunjaClient>;

/** Vikunja's representation of an unset time (Go zero time). */
export const ZERO_TIME = '0001-01-01T00:00:00Z';

/** ISO 8601 datetime with `Z` or an explicit offset. Date-only and offset-less values are rejected. */
export const isoDatetime = z.iso.datetime({ offset: true });

export const taskId = z.number().int().positive();

/** Normalises any accepted ISO datetime to second-precision UTC (`YYYY-MM-DDTHH:mm:ssZ`). */
export function normaliseDatetime(value: string): string {
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function nullableTime(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (value.startsWith('0001-01-01')) return null;
  return value;
}

function nullableString(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : value;
}

export interface TaskProjection {
  id: number;
  identifier: string | null;
  title: string;
  description: string | null;
  done: boolean;
  done_at: string | null;
  due_date: string | null;
  priority: number;
  project_id: number;
  labels: string[];
  created: string | null;
  updated: string | null;
}

/** The model-facing shape of a task. Descriptions are passed through as Vikunja stores them (HTML). */
export function projectTask(task: VikunjaTask): TaskProjection {
  return {
    id: task.id,
    identifier: nullableString(task.identifier),
    title: task.title,
    description: nullableString(task.description),
    done: task.done === true,
    done_at: nullableTime(task.done_at),
    due_date: nullableTime(task.due_date),
    priority: task.priority ?? 0,
    project_id: task.project_id,
    labels: (task.labels ?? []).map((l) => l.title),
    created: nullableTime(task.created),
    updated: nullableTime(task.updated),
  };
}

export function isNotFound(err: unknown): err is VikunjaApiError {
  return err instanceof VikunjaApiError && err.status === 404;
}

/** Maps a Vikunja 404 to a NotFoundError naming `what`; other errors are untouched (returns undefined). */
export function notFoundMapper(what: string): (err: unknown) => OrreryError | undefined {
  return (err) => (isNotFound(err) ? new NotFoundError({ what, cause: err }) : undefined);
}

/** Runs `fn`, rethrowing a Vikunja 404 as a NotFoundError that names `what`. */
export async function withNotFound<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isNotFound(err)) throw new NotFoundError({ what, cause: err });
    throw err;
  }
}

/**
 * Vikunja's POST /tasks/{id} overwrites every field, so a partial update is a read followed by
 * a write of the whole object with only `changes` replaced. Unknown fields are sent back as read.
 */
export async function readMergeWrite(
  ctx: TasksToolContext,
  id: number,
  changes: VikunjaTaskWrite,
): Promise<{ task: TaskProjection }> {
  const client = await ctx.backend();
  return withNotFound(`task ${String(id)}`, async () => {
    const current = await client.getTask(id, ctx.signal);
    const merged: VikunjaTaskWrite = { ...current, ...changes };
    const updated = await client.updateTask(id, merged, ctx.signal);
    return { task: projectTask(updated) };
  });
}
