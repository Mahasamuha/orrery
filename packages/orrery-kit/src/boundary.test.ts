import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { McpContext } from '@prefecthq/fastmcp-ts/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { DEFAULT_TOOL_TIMEOUT_MS, createToolHandler } from './boundary.js';
import type { BoundaryDeps, BoundaryTool } from './boundary.js';
import {
  BackendHttpError,
  BackendUnavailableError,
  ConflictError,
  InternalError,
  NotFoundError,
  RenderedToolError,
  errorChain,
} from './errors/index.js';
import type { OrreryError } from './errors/index.js';
import type {
  BackendCredential,
  CredentialStore,
  ErrorMapper,
  LinkStateSigner,
  OrreryLogger,
  ToolContext,
} from './types.js';

interface LogEntry {
  level: string;
  obj: Record<string, unknown>;
  msg: string;
}

function capturingLogger(
  entries: LogEntry[] = [],
  bindings: Record<string, unknown> = {},
): OrreryLogger {
  const write =
    (level: string) =>
    (obj: Record<string, unknown>, msg: string): void => {
      entries.push({ level, obj: { ...bindings, ...obj }, msg });
    };
  return {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    child: (b) => capturingLogger(entries, { ...bindings, ...b }),
  };
}

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const CREDENTIAL: BackendCredential = { secret: 'cred-secret' };

function makeContext(withAuth = true): McpContext {
  return {
    ...(withAuth && {
      auth: { token: 't', clientId: 'c', scopes: [], claims: { sub: 'user-1' } },
    }),
    http: {
      headers: new Headers({ traceparent: TRACEPARENT }),
      redactedHeaderNames: [],
      method: 'POST',
      url: '/mcp',
    },
  } as unknown as McpContext;
}

type Backend = { id: number };

interface Setup {
  entries: LogEntry[];
  deps: BoundaryDeps<Backend>;
  credentialsGet: Mock<CredentialStore['get']>;
  issueLinkUrl: Mock<LinkStateSigner['issueLinkUrl']>;
  createBackend: ReturnType<typeof vi.fn>;
}

function setup(overrides: Partial<BoundaryDeps<Backend>> = {}, withAuth = true): Setup {
  const entries: LogEntry[] = [];
  const credentialsGet = vi.fn(() => Promise.resolve<BackendCredential | undefined>(CREDENTIAL));
  const issueLinkUrl = vi.fn(() => Promise.resolve('https://link.example/x'));
  let n = 0;
  const createBackend = vi.fn(() => ({ id: ++n }));
  const deps: BoundaryDeps<Backend> = {
    moduleName: 'tasks',
    moduleDisplayName: 'Tasks',
    log: capturingLogger(entries),
    credentials: { get: credentialsGet, put: vi.fn(), delete: vi.fn() },
    linkSigner: { issueLinkUrl },
    createBackend,
    moduleMapError: undefined,
    getContext: () => makeContext(withAuth),
    ...overrides,
  };
  return { entries, deps, credentialsGet, issueLinkUrl, createBackend };
}

function makeTool(
  execute: BoundaryTool<Backend>['execute'],
  overrides: Partial<BoundaryTool<Backend>> = {},
): BoundaryTool<Backend> {
  return {
    name: 'list_tasks',
    needsCredential: true,
    timeout: undefined,
    execute,
    mapError: undefined,
    ...overrides,
  };
}

async function catchError(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected rejection');
}

async function rendered(p: Promise<unknown>): Promise<RenderedToolError> {
  const err = await catchError(p);
  expect(err).toBeInstanceOf(RenderedToolError);
  return err as RenderedToolError;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createToolHandler: success and credentials', () => {
  it('passes the result through unchanged', async () => {
    const { deps } = setup();
    const result = { ok: true };
    const handler = createToolHandler(
      makeTool(() => Promise.resolve(result)),
      deps,
    );
    expect(await handler({})).toBe(result);
  });

  it('resolves the credential before execute and passes input and context', async () => {
    const { deps, credentialsGet } = setup();
    const order: string[] = [];
    credentialsGet.mockImplementation(() => {
      order.push('get');
      return Promise.resolve(CREDENTIAL);
    });
    let seen: ToolContext<Backend> | undefined;
    const handler = createToolHandler(
      makeTool((input, ctx) => {
        order.push('execute');
        seen = ctx;
        return Promise.resolve(input);
      }),
      deps,
    );
    expect(await handler({ a: 1 })).toEqual({ a: 1 });
    expect(order).toEqual(['get', 'execute']);
    expect(credentialsGet).toHaveBeenCalledWith('user-1');
    expect(seen?.user.sub).toBe('user-1');
    expect(seen?.correlationId).toBe('4bf92f35');
  });

  it('builds the backend once per call and shares it within the call', async () => {
    const { deps, createBackend } = setup();
    const handler = createToolHandler(
      makeTool(async (_input, ctx) => {
        const a = ctx.backend();
        const b = ctx.backend();
        expect(a).toBe(b);
        return [await a, await ctx.backend()];
      }),
      deps,
    );
    const result = (await handler({})) as Backend[];
    expect(result[0]).toBe(result[1]);
    expect(createBackend).toHaveBeenCalledTimes(1);
    expect(createBackend).toHaveBeenCalledWith(
      CREDENTIAL,
      expect.objectContaining({ sub: 'user-1' }),
    );
  });

  it('never touches the store when needsCredential is false; backend() is an internal error', async () => {
    const { deps, credentialsGet, entries } = setup();
    const ok = createToolHandler(
      makeTool(() => Promise.resolve('fine'), { needsCredential: false }),
      deps,
    );
    expect(await ok({})).toBe('fine');
    const bad = createToolHandler(
      makeTool((_i, ctx) => ctx.backend(), { needsCredential: false }),
      deps,
    );
    const err = await rendered(bad({}));
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(credentialsGet).not.toHaveBeenCalled();
    expect(JSON.stringify(entries)).toContain('needsCredential: false');
  });
});

describe('createToolHandler: backend and identity', () => {
  it('renders a rejecting createBackend as InternalError without leaking the message', async () => {
    const { deps, entries } = setup({
      createBackend: () => Promise.reject(new Error('dial tcp 10.0.0.5: secret-host refused')),
    });
    const handler = createToolHandler(
      makeTool((_i, ctx) => ctx.backend()),
      deps,
    );
    const err = await rendered(handler({}));
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(err.message).not.toContain('secret-host');
    expect(JSON.stringify(entries)).toContain('secret-host');
  });

  it('renders a synchronously throwing createBackend as InternalError', async () => {
    const { deps, entries } = setup({
      createBackend: () => {
        throw new Error('bad config secret-host');
      },
    });
    const handler = createToolHandler(
      makeTool((_i, ctx) => ctx.backend()),
      deps,
    );
    const err = await rendered(handler({}));
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(err.message).not.toContain('secret-host');
    expect(JSON.stringify(entries)).toContain('secret-host');
  });

  it('maps a createBackend failure through the module mapper', async () => {
    const { deps } = setup({
      createBackend: () => Promise.reject(new Error('upstream gone')),
      moduleMapError: (e) =>
        e instanceof Error && e.message === 'upstream gone'
          ? new BackendUnavailableError({ cause: e })
          : undefined,
    });
    const handler = createToolHandler(
      makeTool((_i, ctx) => ctx.backend()),
      deps,
    );
    const err = await rendered(handler({}));
    expect(err.message).not.toContain('something went wrong inside this module');
  });

  it('renders a token with an empty sub as InternalError and never runs the tool', async () => {
    const execute = vi.fn(() => Promise.resolve('ran'));
    const { deps, credentialsGet, entries } = setup({
      getContext: () =>
        ({
          auth: { token: 't', clientId: 'c', scopes: [], claims: { sub: '' } },
          http: {
            headers: new Headers({ traceparent: TRACEPARENT }),
            redactedHeaderNames: [],
            method: 'POST',
            url: '/mcp',
          },
        }) as unknown as McpContext,
    });
    const err = await rendered(createToolHandler(makeTool(execute), deps)({}));
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(err.message).not.toContain('subject');
    expect(execute).not.toHaveBeenCalled();
    expect(credentialsGet).not.toHaveBeenCalled();
    expect(JSON.stringify(entries)).toContain('access token has no subject claim');
  });

  it('gives concurrent calls from different users their own credential and backend', async () => {
    const subs = ['alice', 'bob'];
    let current = 0;
    const credentialsGet = vi.fn((sub: string) =>
      Promise.resolve<BackendCredential | undefined>({ secret: `cred-${sub}` }),
    );
    const createBackend = vi.fn((credential: BackendCredential, user: { sub: string }) => ({
      id: 0,
      owner: user.sub,
      secret: credential['secret'],
    }));
    const { deps } = setup({
      credentials: { get: credentialsGet, put: vi.fn(), delete: vi.fn() },
      createBackend: createBackend as unknown as BoundaryDeps<Backend>['createBackend'],
      getContext: () => {
        // One context per handler invocation, in call order (each handler reads it synchronously).
        const sub = subs[current++] ?? 'unknown';
        return {
          auth: { token: 't', clientId: 'c', scopes: [], claims: { sub } },
          http: {
            headers: new Headers({ traceparent: TRACEPARENT }),
            redactedHeaderNames: [],
            method: 'POST',
            url: '/mcp',
          },
        } as unknown as McpContext;
      },
    });
    const handler = createToolHandler(
      makeTool(async (_i, ctx) => {
        await new Promise((resolve) => setTimeout(resolve, ctx.user.sub === 'alice' ? 10 : 0));
        return { user: ctx.user.sub, backend: await ctx.backend() };
      }),
      deps,
    );
    const [a, b] = await Promise.all([handler({}), handler({})]);
    expect(a).toMatchObject({ user: 'alice', backend: { owner: 'alice', secret: 'cred-alice' } });
    expect(b).toMatchObject({ user: 'bob', backend: { owner: 'bob', secret: 'cred-bob' } });
    expect(credentialsGet).toHaveBeenCalledTimes(2);
    expect(credentialsGet).toHaveBeenCalledWith('alice');
    expect(credentialsGet).toHaveBeenCalledWith('bob');
    expect(createBackend).toHaveBeenCalledTimes(2);
  });
});

describe('createToolHandler: link required', () => {
  it('renders LinkRequired with the signer URL and ref', async () => {
    const { deps, issueLinkUrl, credentialsGet } = setup();
    credentialsGet.mockResolvedValue(undefined);
    const execute = vi.fn();
    const err = await rendered(createToolHandler(makeTool(execute), deps)({}));
    expect(execute).not.toHaveBeenCalled();
    expect(issueLinkUrl).toHaveBeenCalledWith('user-1');
    expect(err.message).toBe(
      "Tasks: your account for this service isn't linked to this connection yet. Not retryable. Ask the user to open https://link.example/x to link it, then retry. (ref 4bf92f35)",
    );
  });

  it('renders without a URL and warns when the signer fails', async () => {
    const { deps, issueLinkUrl, credentialsGet, entries } = setup();
    credentialsGet.mockResolvedValue(undefined);
    issueLinkUrl.mockRejectedValue(new Error('signer down'));
    const err = await rendered(createToolHandler(makeTool(vi.fn()), deps)({}));
    expect(err.message).not.toContain('https://');
    expect(err.message).toContain('Ask the user to reconnect this connector');
    expect(err.message).toContain('(ref 4bf92f35)');
    expect(entries.some((e) => e.level === 'warn')).toBe(true);
    expect(JSON.stringify(entries)).toContain('signer down');
  });
});

describe('createToolHandler: error resolution', () => {
  it('renders an OrreryError thrown by execute', async () => {
    const { deps } = setup();
    const thrown = new NotFoundError({ what: 'task 42' });
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(thrown)),
        deps,
      )({}),
    );
    expect(err.message).toContain('Tasks: task 42 was not found.');
    expect(err.cause).toBe(thrown);
  });

  const boom = new Error('boom');
  const failing = (): Promise<never> => Promise.reject(boom);
  const toolMapper: ErrorMapper = (e) => new NotFoundError({ what: 'from-tool', cause: e });
  const moduleMapper: ErrorMapper = (e) => new ConflictError({ message: 'from-module', cause: e });

  it('tool mapper wins over module and sdk', async () => {
    const { deps } = setup({ moduleMapError: moduleMapper });
    const err = await rendered(
      createToolHandler(makeTool(failing, { mapError: toolMapper }), deps)({}),
    );
    expect(err.message).toContain('from-tool was not found');
  });

  it('module mapper wins over sdk when the tool does not map', async () => {
    const { deps } = setup({ moduleMapError: moduleMapper });
    const http = new BackendHttpError(503, 'upstream 503');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(http)),
        deps,
      )({}),
    );
    expect(err.message).toContain('from-module');
  });

  it('sdk maps a 503 to BackendUnavailable when tool and module do not', async () => {
    const { deps } = setup({ moduleMapError: () => undefined });
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(new BackendHttpError(503, 'upstream 503')), {
          mapError: () => undefined,
        }),
        deps,
      )({}),
    );
    expect((err.cause as OrreryError).code).toBe('BACKEND_UNAVAILABLE');
  });

  it('a throwing mapper is logged and resolution continues', async () => {
    const { deps, entries } = setup({ moduleMapError: moduleMapper });
    const err = await rendered(
      createToolHandler(
        makeTool(failing, {
          mapError: () => {
            throw new Error('mapper bug');
          },
        }),
        deps,
      )({}),
    );
    expect(err.message).toContain('from-module');
    expect(
      entries.some(
        (e) => e.msg === 'error mapper threw' && JSON.stringify(e.obj).includes('mapper bug'),
      ),
    ).toBe(true);
  });

  it('all mappers throwing falls through to InternalError', async () => {
    const thrower: ErrorMapper = () => {
      throw new Error('bad mapper');
    };
    const { deps } = setup({ moduleMapError: thrower });
    const err = await rendered(
      createToolHandler(makeTool(failing, { mapError: thrower }), deps)({}),
    );
    expect(err.cause).toBeInstanceOf(InternalError);
  });

  it('logs the original chain when a mapper does not keep it as cause', async () => {
    const { deps, entries } = setup();
    const original = new Error('dropped by mapper');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(original), {
          mapError: () => new NotFoundError({ what: 'x' }),
        }),
        deps,
      )({}),
    );
    expect(err.message).toContain('x was not found');
    const dump = JSON.stringify(entries);
    expect(dump).toContain('did not keep original as cause');
    expect(dump).toContain('dropped by mapper');
    expect(dump).toContain(JSON.stringify(original.stack).slice(1, -1));
  });

  it('unknown errors render as InternalError with no secret; the log has message and stack', async () => {
    const { deps, entries } = setup();
    const original = new Error('connect failed password=hunter2');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(original)),
        deps,
      )({}),
    );
    expect(err.message).not.toContain('hunter2');
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(err.message).toContain('(ref 4bf92f35)');
    const logged = JSON.stringify(entries);
    expect(logged).toContain('password=hunter2');
    expect(logged).toContain(JSON.stringify(original.stack).slice(1, -1));
    const failure = entries.find((e) => e.msg === 'tool call failed');
    expect(failure?.level).toBe('error');
    expect(failure?.obj).toMatchObject({
      module: 'tasks',
      tool: 'list_tasks',
      correlationId: '4bf92f35',
      sub: 'user-1',
      code: 'INTERNAL',
    });
  });

  it('RenderedToolError cause is the resolved error whose chain reaches the original', async () => {
    const { deps } = setup();
    const original = new BackendHttpError(503, 'upstream 503');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(original)),
        deps,
      )({}),
    );
    expect(err.cause).toBeInstanceOf(BackendUnavailableError);
    expect(errorChain(err.cause)).toContain(original);
  });

  it('renders a tool-thrown ProtocolError as InternalError; the message only reaches the logs', async () => {
    const { deps, entries } = setup();
    const pe = new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad token=s3cr3t-value');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(pe)),
        deps,
      )({}),
    );
    expect(err.cause).toBeInstanceOf(InternalError);
    expect(errorChain(err.cause)).toContain(pe);
    expect(err.message).not.toContain('s3cr3t-value');
    expect(JSON.stringify(entries)).toContain('s3cr3t-value');
  });

  it('lets a mapper handle a tool-thrown ProtocolError', async () => {
    const { deps } = setup();
    const pe = new ProtocolError(ProtocolErrorCode.InvalidParams, 'x');
    const err = await rendered(
      createToolHandler(
        makeTool(() => Promise.reject(pe), {
          mapError: (e) => (e === pe ? new NotFoundError({ cause: e }) : undefined),
        }),
        deps,
      )({}),
    );
    expect(err.cause).toBeInstanceOf(NotFoundError);
  });

  it('missing auth renders InternalError', async () => {
    const { deps, credentialsGet, issueLinkUrl } = setup({}, false);
    const execute = vi.fn();
    const err = await rendered(createToolHandler(makeTool(execute), deps)({}));
    expect(err.cause).toBeInstanceOf(InternalError);
    expect(err.message).toContain('Tasks: something went wrong inside this module');
    expect(execute).not.toHaveBeenCalled();
    expect(credentialsGet).not.toHaveBeenCalled();
    expect(issueLinkUrl).not.toHaveBeenCalled();
  });
});

describe('createToolHandler: timeout', () => {
  it('times out a never-settling execute and aborts the signal', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    let signal: AbortSignal | undefined;
    const handler = createToolHandler(
      makeTool(
        (_i, ctx) => {
          signal = ctx.signal;
          return new Promise(() => undefined);
        },
        { timeout: 30_000 },
      ),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await pending;
    expect(err.message).toContain('Tasks: the operation timed out after 30 seconds.');
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('formats sub-second timeouts', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const handler = createToolHandler(
      makeTool(() => new Promise(() => undefined), { timeout: 500 }),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).message).toContain('timed out after 0.5 seconds');
  });

  it('a fast execute neither aborts nor leaks the timer', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    let signal: AbortSignal | undefined;
    const handler = createToolHandler(
      makeTool(
        (_i, ctx) => {
          signal = ctx.signal;
          return Promise.resolve('done');
        },
        { timeout: 30_000 },
      ),
      deps,
    );
    expect(await handler({})).toBe('done');
    expect(signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the timer when execute fails first', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const handler = createToolHandler(
      makeTool(() => Promise.reject(new Error('x')), { timeout: 30_000 }),
      deps,
    );
    await rendered(handler({}));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createToolHandler: default timeout, scope and shutdown', () => {
  it('applies DEFAULT_TOOL_TIMEOUT_MS when the tool declares none', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const handler = createToolHandler(
      makeTool(() => new Promise(() => undefined)),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(DEFAULT_TOOL_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).message).toContain('timed out after 30 seconds');
  });

  it('renders a timeout as retryable maybe, with the abort reason as cause', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const handler = createToolHandler(
      makeTool(() => new Promise(() => undefined), { timeout: 1000 }),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(1000);
    const err = await pending;
    expect(err.message).toContain('Retrying may help.');
    expect(err.message).not.toContain('Retryable.');
    const resolved = err.cause as BackendUnavailableError;
    expect(resolved).toBeInstanceOf(BackendUnavailableError);
    expect(resolved.code).toBe('BACKEND_UNAVAILABLE');
    expect(resolved.retryable).toBe('maybe');
    expect((resolved.cause as Error).name).toBe('TimeoutError');
  });

  it('renders a timeout before execute started as retryable yes', async () => {
    vi.useFakeTimers();
    const credentialsGet = vi.fn(() => new Promise<BackendCredential | undefined>(() => undefined));
    const { deps } = setup({ credentials: { get: credentialsGet, put: vi.fn(), delete: vi.fn() } });
    const pending = rendered(createToolHandler(makeTool(vi.fn(), { timeout: 1000 }), deps)({}));
    await vi.advanceTimersByTimeAsync(1000);
    const err = await pending;
    const resolved = err.cause as BackendUnavailableError;
    expect(resolved.retryable).toBe('yes');
    expect(resolved.action).not.toContain('may still have completed');
    expect(err.message).toContain('Retryable.');
  });

  it('renders a timeout after execute started as retryable maybe', async () => {
    vi.useFakeTimers();
    const { deps } = setup();
    const pending = rendered(
      createToolHandler(
        makeTool(() => new Promise(() => undefined), { timeout: 1000 }),
        deps,
      )({}),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const resolved = (await pending).cause as BackendUnavailableError;
    expect(resolved.retryable).toBe('maybe');
    expect(resolved.action).toContain('may still have completed');
  });

  it('counts the credential lookup against the timeout', async () => {
    vi.useFakeTimers();
    const credentialsGet = vi.fn(() => new Promise<BackendCredential | undefined>(() => undefined));
    const { deps } = setup({ credentials: { get: credentialsGet, put: vi.fn(), delete: vi.fn() } });
    const execute = vi.fn();
    const pending = rendered(createToolHandler(makeTool(execute, { timeout: 1000 }), deps)({}));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).message).toContain('timed out after 1 seconds');
    expect(execute).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts createBackend against the timeout', async () => {
    vi.useFakeTimers();
    const { deps } = setup({ createBackend: () => new Promise<Backend>(() => undefined) });
    const pending = rendered(
      createToolHandler(
        makeTool(async (_i, ctx) => ctx.backend(), { timeout: 1000 }),
        deps,
      )({}),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).message).toContain('timed out');
  });

  it('does not leave an unhandled rejection when execute fails after the timeout', async () => {
    vi.useFakeTimers();
    const { deps, entries } = setup();
    let fail: (e: Error) => void = () => undefined;
    const handler = createToolHandler(
      makeTool(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject as (e: Error) => void;
          }),
        { timeout: 1000 },
      ),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    fail(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(entries.some((e) => e.msg === 'tool failed after it had timed out')).toBe(true);
  });

  it('still propagates a timeout abort when a shutdown signal is present', async () => {
    vi.useFakeTimers();
    const shutdown = new AbortController();
    const { deps } = setup({ shutdownSignal: shutdown.signal });
    let signal: AbortSignal | undefined;
    const handler = createToolHandler(
      makeTool(
        (_i, ctx) => {
          signal = ctx.signal;
          return new Promise(() => undefined);
        },
        { timeout: 30_000 },
      ),
      deps,
    );
    const pending = rendered(handler({}));
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await pending;
    expect(err.message).toContain('timed out after 30 seconds');
    expect(signal?.aborted).toBe(true);
    expect(shutdown.signal.aborted).toBe(false);
    expect(((err.cause as BackendUnavailableError).cause as Error).name).toBe('TimeoutError');
  });

  it('renders a call cancelled by shutdown as retryable maybe BackendUnavailable', async () => {
    const shutdown = new AbortController();
    const { deps } = setup({ shutdownSignal: shutdown.signal });
    let started: () => void = () => undefined;
    const executing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const handler = createToolHandler(
      makeTool(
        (_i, ctx) =>
          new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              reject(new Error('aborted by shutdown'));
            });
            started();
          }),
      ),
      deps,
    );
    const pending = rendered(handler({}));
    await executing;
    shutdown.abort(new Error('shutting down'));
    const err = await pending;
    const resolved = err.cause as BackendUnavailableError;
    expect(resolved).toBeInstanceOf(BackendUnavailableError);
    expect(resolved.retryable).toBe('maybe');
    expect(err.message).toContain('restarting');
    expect(err.message).not.toContain('went wrong inside');
    expect((resolved.cause as Error).message).toBe('aborted by shutdown');
  });

  it('handles an already-aborted shutdown signal at call start', async () => {
    const shutdown = new AbortController();
    shutdown.abort(new Error('shutting down'));
    const { deps } = setup({ shutdownSignal: shutdown.signal });
    let seen: boolean | undefined;
    const handler = createToolHandler(
      makeTool((_i, ctx) => {
        seen = ctx.signal.aborted;
        ctx.signal.throwIfAborted();
        return Promise.resolve('ok');
      }),
      deps,
    );
    const err = await rendered(handler({}));
    expect(seen).toBe(true);
    expect((err.cause as BackendUnavailableError).retryable).toBe('maybe');
  });

  it('aborts ctx.signal when the shutdown signal aborts', async () => {
    const shutdown = new AbortController();
    const { deps } = setup({ shutdownSignal: shutdown.signal });
    let signal: AbortSignal | undefined;
    const handler = createToolHandler(
      makeTool((_i, ctx) => {
        signal = ctx.signal;
        return Promise.resolve('ok');
      }),
      deps,
    );
    await handler({});
    expect(signal?.aborted).toBe(false);
    shutdown.abort(new Error('shutting down'));
    expect(signal?.aborted).toBe(true);
  });
});
