import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { MiddlewareContext } from '@prefecthq/fastmcp-ts/server';
import { describe, expect, it } from 'vitest';
import { RenderedToolError } from '../errors/index.js';
import type { OrreryLogger } from '../types.js';
import { createSafetyNetMiddleware } from './safety-net.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';

interface LogEntry {
  readonly level: string;
  readonly obj: Record<string, unknown>;
  readonly msg: string;
}

function fakeLogger(entries: LogEntry[]): OrreryLogger {
  const log: OrreryLogger = {
    debug: (obj, msg) => entries.push({ level: 'debug', obj, msg }),
    info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
    warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
    error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    child: () => log,
  };
  return log;
}

const ctx = {
  method: 'tools/call',
  request: { name: 'create_task', arguments: {} },
  mcpContext: {
    http: { headers: new Headers({ traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` }) },
  },
} as unknown as MiddlewareContext;

function setup(): { mw: ReturnType<typeof createSafetyNetMiddleware>; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const mw = createSafetyNetMiddleware({ moduleDisplayName: 'Tasks', log: fakeLogger(entries) });
  return { mw, entries };
}

async function caught(
  mw: ReturnType<typeof createSafetyNetMiddleware>,
  thrown: Error,
): Promise<unknown> {
  try {
    await mw.onCallTool?.(ctx, () => Promise.reject(thrown));
  } catch (err) {
    return err;
  }
  throw new Error('expected throw');
}

describe('createSafetyNetMiddleware', () => {
  it('passes successful results through', async () => {
    const { mw, entries } = setup();
    await expect(mw.onCallTool?.(ctx, () => Promise.resolve({ ok: 1 }))).resolves.toEqual({
      ok: 1,
    });
    expect(entries).toHaveLength(0);
  });

  it('rethrows ProtocolError as the same instance', async () => {
    const { mw, entries } = setup();
    const err = new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad args');
    expect(await caught(mw, err)).toBe(err);
    expect(entries).toHaveLength(0);
  });

  it('rethrows RenderedToolError as the same instance', async () => {
    const { mw, entries } = setup();
    const err = new RenderedToolError('Tasks: rendered', { cause: new Error('x') });
    expect(await caught(mw, err)).toBe(err);
    expect(entries).toHaveLength(0);
  });

  it('renders unknown errors as InternalError without leaking, and logs the chain', async () => {
    const { mw, entries } = setup();
    const secret = new Error('Validation failed: password=hunter2');
    const err = await caught(mw, secret);

    expect(err).toBeInstanceOf(RenderedToolError);
    const rendered = err as RenderedToolError;
    expect(rendered.message).toBe(
      "Tasks: something went wrong inside this module. This isn't caused by the request. Not retryable. Tell the user and quote the reference. (ref 4bf92f35)",
    );
    expect(rendered.message).not.toContain('hunter2');
    expect(rendered.cause).toBeInstanceOf(Error);
    expect((rendered.cause as Error).cause).toBe(secret);

    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry).toMatchObject({
      level: 'error',
      msg: 'unrendered error reached the safety net',
      obj: { correlationId: '4bf92f35', tool: 'create_task', source: 'safety-net' },
    });
    const logged = JSON.stringify(entry?.obj);
    expect(logged).toContain('hunter2');
    expect(logged).toContain(secret.stack?.split('\n')[1]?.trim() ?? 'at ');
  });
});
