import {
  ConfigError,
  InvalidRequestError,
  defineModule,
  renderError,
} from '@mahasamuha/orrery-kit';
import { createCapturingLogger, createTestClient } from '@mahasamuha/orrery-kit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VikunjaIdentityMismatchError } from './link.js';
import { TasksModule } from './module.js';
import { tools } from './tools/index.js';
import { VikunjaApiError, VikunjaClient } from './vikunja/client.js';

const BASE = {
  VIKUNJA_URL: 'https://vk.example.com',
  VIKUNJA_OIDC_PROVIDER: 'authentik',
};

const manifest = defineModule({ module: TasksModule, tools });

/** Instance configured through the kit's real settings path, for link/client methods. */
function configured(env: Record<string, string> = {}): TasksModule {
  const client = createTestClient(manifest, { settings: { ...BASE, ...env } });
  void client.close();
  return client.module;
}

/** Runs the kit's real configure path (configureModule via createTestClient); returns its problems. */
async function configProblems(settings: Record<string, string>): Promise<readonly string[]> {
  try {
    await createTestClient(manifest, { settings }).close();
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input.toString();
}

const signal = new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TasksModule metadata', () => {
  it('declares name, display names and scopes', () => {
    const m = new TasksModule();
    expect(m.name).toBe('tasks');
    expect(m.displayName).toBe('Tasks');
    expect(m.backendName).toBe('Vikunja');
    expect(m.scopes.map((s) => s.name)).toEqual(['tasks.read', 'tasks.write']);
    expect(m.instructions).toBeTruthy();
    expect('revoke' in m).toBe(false);
  });
});

describe('configure', () => {
  it('accepts a minimal valid config', async () => {
    expect(await configProblems(BASE)).toEqual([]);
  });

  it('strips trailing slashes and keeps a path prefix', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({ id: 1 })));
    vi.stubGlobal('fetch', fetchMock);
    const m = configured({ VIKUNJA_URL: 'https://vk.example.com/vikunja//' });
    await m.createBackendClient({ secret: 's' }).getTask(1, signal);
    expect(urlOf(fetchMock.mock.calls[0]![0])).toBe(
      'https://vk.example.com/vikunja/api/v1/tasks/1',
    );
  });

  it('reports missing URL and provider together', async () => {
    expect(await configProblems({})).toEqual([
      'ORRERY_TASKS__VIKUNJA_URL is required by module tasks',
      'ORRERY_TASKS__VIKUNJA_OIDC_PROVIDER is required by module tasks',
    ]);
  });

  it.each([
    ['not a url', 'not a url', 'ORRERY_TASKS__VIKUNJA_URL: is not a valid URL'],
    [
      'non-http scheme',
      'ftp://vk.example.com',
      'ORRERY_TASKS__VIKUNJA_URL: must be an http: or https: URL',
    ],
    [
      'query string',
      'https://vk.example.com/?x=1',
      'ORRERY_TASKS__VIKUNJA_URL: must not contain a query string or fragment',
    ],
    [
      'empty query marker',
      'https://vk.example.com?',
      'ORRERY_TASKS__VIKUNJA_URL: must not contain a query string or fragment',
    ],
    [
      'fragment',
      'https://vk.example.com/#frag',
      'ORRERY_TASKS__VIKUNJA_URL: must not contain a query string or fragment',
    ],
  ])('rejects an invalid URL (%s) without echoing it', async (_label, url, message) => {
    expect(await configProblems({ ...BASE, VIKUNJA_URL: url })).toEqual([message]);
  });

  const HTTPS_REQUIRED =
    'ORRERY_TASKS__VIKUNJA_URL: must use https: (http: only for loopback hosts, or with VIKUNJA_ALLOW_HTTP=true)';

  it('requires https for non-loopback hosts', async () => {
    expect(await configProblems({ ...BASE, VIKUNJA_URL: 'http://vikunja:3456' })).toEqual([
      HTTPS_REQUIRED,
    ]);
  });

  it.each(['http://localhost:3456', 'http://127.0.0.1:3456', 'http://[::1]:3456'])(
    'allows http for loopback host %s',
    async (url) => {
      expect(await configProblems({ ...BASE, VIKUNJA_URL: url })).toEqual([]);
    },
  );

  it('allows http for other hosts with VIKUNJA_ALLOW_HTTP=true', async () => {
    expect(
      await configProblems({
        ...BASE,
        VIKUNJA_URL: 'http://vikunja:3456',
        VIKUNJA_ALLOW_HTTP: 'true',
      }),
    ).toEqual([]);
  });

  it.each(['1', 'TRUE', 'yes', 'false'])('rejects VIKUNJA_ALLOW_HTTP=%s', async (value) => {
    expect(await configProblems({ ...BASE, VIKUNJA_ALLOW_HTTP: value })).toEqual([
      'ORRERY_TASKS__VIKUNJA_ALLOW_HTTP: must be exactly "true" when set',
    ]);
  });

  it.each(['30', '1', '365'])('accepts TOKEN_TTL_DAYS=%s', async (ttl) => {
    expect(await configProblems({ ...BASE, TOKEN_TTL_DAYS: ttl })).toEqual([]);
  });

  it.each(['0', '366', '1.5', 'abc', '-1', '1e1', '+5'])(
    'rejects TOKEN_TTL_DAYS=%s',
    async (ttl) => {
      expect(await configProblems({ ...BASE, TOKEN_TTL_DAYS: ttl })).toEqual([
        'ORRERY_TASKS__TOKEN_TTL_DAYS: must be an integer from 1 to 365',
      ]);
    },
  );

  const IDENTITY_PAIR =
    'module tasks settings: IDENTITY_CLAIM and IDENTITY_LINK_KEY must be set together';

  it('rejects only one of the identity settings', async () => {
    for (const env of [{ IDENTITY_CLAIM: 'uid' }, { IDENTITY_LINK_KEY: 'orrery' }]) {
      expect(await configProblems({ ...BASE, ...env })).toEqual([IDENTITY_PAIR]);
    }
  });

  it('reports a missing provider together with a bad URL and TTL', async () => {
    expect(
      await configProblems({
        VIKUNJA_URL: 'ftp://x',
        TOKEN_TTL_DAYS: '0',
        IDENTITY_CLAIM: 'uid',
      }),
    ).toEqual([
      'ORRERY_TASKS__VIKUNJA_URL: must be an http: or https: URL',
      'ORRERY_TASKS__VIKUNJA_OIDC_PROVIDER is required by module tasks',
      'ORRERY_TASKS__TOKEN_TTL_DAYS: must be an integer from 1 to 365',
      IDENTITY_PAIR,
    ]);
  });

  it('warns about a mistyped variable with a suggestion', async () => {
    const client = createTestClient(manifest, {
      settings: { ...BASE, VIKUNJA_ALOW_HTTP: 'true' },
    });
    expect(client.logs.entries).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'ORRERY_TASKS__VIKUNJA_ALOW_HTTP is set but module tasks does not declare it (did you mean ORRERY_TASKS__VIKUNJA_ALLOW_HTTP?)',
      }),
    );
    await client.close();
  });

  it('accepts both identity settings', async () => {
    expect(
      await configProblems({ ...BASE, IDENTITY_CLAIM: 'uid', IDENTITY_LINK_KEY: 'orrery' }),
    ).toEqual([]);
  });

  it('reports every invalid setting as its own problem, without echoing values', async () => {
    const problems = await configProblems({
      VIKUNJA_URL: 'http://secret-host.example',
      VIKUNJA_OIDC_PROVIDER: 'authentik',
      TOKEN_TTL_DAYS: 'nope',
      IDENTITY_CLAIM: 'uid',
    });
    expect(problems).toEqual([
      'ORRERY_TASKS__TOKEN_TTL_DAYS: must be an integer from 1 to 365',
      HTTPS_REQUIRED,
      IDENTITY_PAIR,
    ]);
    expect(problems.join('')).not.toContain('secret-host');
    expect(problems.join('')).not.toContain('nope');
  });
});

describe('before configure', () => {
  it('throws from every settings-dependent method', async () => {
    const m = new TasksModule();
    expect(() => m.createBackendClient({ secret: 's' })).toThrow('used before configure');
    await expect(m.startLink({ callbackUrl: 'x', state: 's' } as never)).rejects.toThrow(
      'used before configure',
    );
    expect(() => m.completeLink({} as never)).toThrow('used before configure');
  });
});

describe('createBackendClient', () => {
  it('returns a client that sends the bearer token to <baseUrl>/api/v1', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({ id: 5, title: 't' })));
    vi.stubGlobal('fetch', fetchMock);
    const client = configured().createBackendClient({ secret: 'tk_secret' });
    expect(client).toBeInstanceOf(VikunjaClient);
    await client.getTask(5, signal);

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(urlOf(input)).toBe('https://vk.example.com/api/v1/tasks/5');
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    expect(headers.get('authorization')).toBe('Bearer tk_secret');
  });
});

describe('startLink', () => {
  it('redirects to the provider authorize URL', async () => {
    const fetchMock = vi.fn<typeof fetch>((input) => {
      expect(urlOf(input)).toBe('https://vk.example.com/api/v1/info');
      return Promise.resolve(
        json({
          auth: {
            openid_connect: {
              providers: [
                {
                  key: 'authentik',
                  auth_url: 'https://auth.example/application/o/authorize/',
                  client_id: 'cid',
                  scope: 'openid profile',
                },
              ],
            },
          },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const step = await configured().startLink({
      user: { sub: 'u1', clientId: undefined, scopes: [], claims: {} },
      callbackUrl: 'https://orrery.example/link/callback/backend',
      state: 'state-1',
      saveScratch: vi.fn(),
      signal,
    } as never);

    const out = new URL(step.redirect);
    expect(out.origin + out.pathname).toBe('https://auth.example/application/o/authorize/');
    expect(out.searchParams.get('client_id')).toBe('cid');
    expect(out.searchParams.get('redirect_uri')).toBe(
      'https://orrery.example/link/callback/backend',
    );
    expect(out.searchParams.get('state')).toBe('state-1');
    expect(out.searchParams.get('scope')).toBe('openid profile');
  });
});

describe('link signals', () => {
  /** A fetch that never answers and rejects when the signal it was given aborts. */
  function hangingFetch(): {
    fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
    seen: AbortSignal[];
  } {
    const seen: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>(
      (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (sig === undefined) throw new Error('fetch called without a signal');
          seen.push(sig);
          sig.addEventListener('abort', () => {
            reject(sig.reason as Error);
          });
        }),
    );
    return { fetchMock, seen };
  }

  const startCtx = (ctxSignal: AbortSignal) =>
    ({
      user: { sub: 'u1', clientId: undefined, scopes: [], claims: {} },
      callbackUrl: 'https://orrery.example/link/callback/backend',
      state: 's',
      saveScratch: vi.fn(),
      signal: ctxSignal,
    }) as never;

  it('startLink aborts the fetch after the 10 s timeout', async () => {
    // AbortSignal.timeout runs on Node internals, which vitest fake timers do not cover: stub it.
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const { fetchMock, seen } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const pending = configured().startLink(startCtx(new AbortController().signal));
    const assertion = expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    expect(seen[0]?.aborted).toBe(false);
    timeout.abort(new Error('timeout'));
    await assertion;
    expect(seen[0]?.aborted).toBe(true);
    timeoutSpy.mockRestore();
  });

  it('startLink aborts the fetch when ctx.signal aborts', async () => {
    const outer = new AbortController();
    const { fetchMock, seen } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const pending = configured().startLink(startCtx(outer.signal));
    const assertion = expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    expect(seen[0]?.aborted).toBe(false);
    outer.abort(new Error('shutdown'));
    await assertion;
    expect(seen[0]?.aborted).toBe(true);
  });

  it('completeLink propagates ctx.signal abort to the fetch', async () => {
    const outer = new AbortController();
    const { fetchMock, seen } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const pending = configured().completeLink({
      user: { sub: 'u1', clientId: undefined, scopes: [], claims: {} },
      callbackUrl: 'https://orrery.example/cb',
      params: new URLSearchParams({ code: 'c', state: 's' }),
      scratch: undefined,
      log: createCapturingLogger().logger,
      signal: outer.signal,
    });
    const assertion = expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => {
      expect(seen.length).toBeGreaterThan(0);
    });
    expect(seen[0]?.aborted).toBe(false);
    outer.abort(new Error('shutdown'));
    await assertion;
    expect(seen[0]?.aborted).toBe(true);
  });
});

describe('completeLink', () => {
  const UID = 'ak-uid-1234';
  const NEW_TOKEN = 'tk_brand_new_secret';

  function stubVikunja(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>((input, init) => {
        const url = new URL(urlOf(input));
        const key = `${init?.method ?? 'GET'} ${url.pathname.replace('/api/v1', '')}`;
        switch (key) {
          case 'POST /auth/openid/authentik/callback':
            return Promise.resolve(json({ token: 'session.jwt' }));
          case 'GET /user':
            return Promise.resolve(
              json({
                id: 7,
                username: 'p',
                settings: {
                  extra_settings_links: {
                    orrery: { text: 'Account', url: `https://auth.example/if/user/?uid=${UID}` },
                  },
                },
              }),
            );
          case 'PUT /tokens':
            return Promise.resolve(json({ id: 100, title: 'Orrery Tasks', token: NEW_TOKEN }));
          case 'GET /tokens':
            return Promise.resolve(json([{ id: 100, title: 'Orrery Tasks' }]));
          case 'POST /user/logout':
            return Promise.resolve(new Response('{}', { status: 200 }));
          default:
            throw new Error(`unexpected request ${key}`);
        }
      }),
    );
  }

  function ctx(claims: Record<string, unknown>) {
    return {
      user: { sub: 'u1', clientId: undefined, scopes: [], claims },
      callbackUrl: 'https://orrery.example/cb',
      params: new URLSearchParams({ code: 'one-time', state: 's' }),
      scratch: undefined,
      log: createCapturingLogger().logger,
      signal,
    };
  }

  const bound = { IDENTITY_CLAIM: 'mahasamuha_uid', IDENTITY_LINK_KEY: 'orrery' };

  it('returns the credential when the identity claim matches', async () => {
    stubVikunja();
    const cred = await configured(bound).completeLink(ctx({ mahasamuha_uid: UID }));
    expect(cred.secret).toBe(NEW_TOKEN);
    expect(cred.metadata).toEqual({ tokenId: 100, vikunjaUserId: 7, vikunjaUsername: 'p' });
  });

  it('rejects when the identity claim does not match', async () => {
    stubVikunja();
    await expect(
      configured(bound).completeLink(ctx({ mahasamuha_uid: 'someone-else' })),
    ).rejects.toBeInstanceOf(VikunjaIdentityMismatchError);
  });

  it('applies the configured token TTL (default 90 days)', async () => {
    stubVikunja();
    const before = Date.now();
    const cred = await configured().completeLink(ctx({}));
    const days = ((cred.expiresAt?.getTime() ?? 0) - before) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
  });

  it('honours TOKEN_TTL_DAYS', async () => {
    stubVikunja();
    const before = Date.now();
    const cred = await configured({ TOKEN_TTL_DAYS: '30' }).completeLink(ctx({}));
    const days = ((cred.expiresAt?.getTime() ?? 0) - before) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });
});

describe('describeLink', () => {
  const cred = (metadata?: Record<string, unknown>) => ({
    secret: 's',
    ...(metadata && { metadata }),
  });

  it('names the Vikunja username', () => {
    expect(configured().describeLink(cred({ tokenId: 1, vikunjaUsername: 'alice' }))).toBe(
      'Vikunja account alice',
    );
  });

  it.each([
    ['no metadata', undefined],
    ['no username (credential stored before it was recorded)', { tokenId: 1 }],
    ['an empty username', { vikunjaUsername: '' }],
    ['a non-string username', { vikunjaUsername: 42 }],
  ])('falls back to the generic label with %s', (_name, metadata) => {
    expect(configured().describeLink(cred(metadata))).toBe('Vikunja account');
  });
});

describe('mapError', () => {
  const m = new TasksModule();
  const apiError = (status: number) =>
    new VikunjaApiError(status, `Vikunja responded ${String(status)}`, {
      vikunjaCode: 4001,
      vikunjaMessage: 'internal-detail-xyz',
    });

  it('maps 400 to InvalidRequestError without leaking the Vikunja message', () => {
    const err = apiError(400);
    const mapped = m.mapError(err);
    expect(mapped).toBeInstanceOf(InvalidRequestError);
    expect(mapped?.cause).toBe(err);
    const text = renderError(mapped!, { moduleDisplayName: 'Tasks', correlationId: 'c1' });
    expect(text).toContain('Vikunja rejected the request as invalid');
    expect(text).not.toContain('internal-detail-xyz');
  });

  it.each([401, 403, 404, 500])('leaves %i to the default mapping', (status) => {
    expect(m.mapError(apiError(status))).toBeUndefined();
  });

  it('ignores non-Vikunja errors', () => {
    expect(m.mapError(new Error('boom'))).toBeUndefined();
    expect(m.mapError('string')).toBeUndefined();
  });
});
