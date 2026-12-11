import { InvalidRequestError, createModuleSettings, renderError } from '@mahasamuha/orrery-kit';
import { createCapturingLogger } from '@mahasamuha/orrery-kit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VikunjaIdentityMismatchError } from './link.js';
import { TasksModule } from './module.js';
import { VikunjaApiError, VikunjaClient } from './vikunja/client.js';

const BASE = {
  VIKUNJA_URL: 'https://vk.example.com',
  VIKUNJA_OIDC_PROVIDER: 'authentik',
};

/** Mirrors what start.ts does: problems from `require`, plus one for a throw from `configure`. */
function configure(env: Record<string, string>, module = new TasksModule()) {
  const { settings, problems } = createModuleSettings('tasks', (v) =>
    v.startsWith('ORRERY_TASKS_') ? env[v.slice('ORRERY_TASKS_'.length)] : undefined,
  );
  try {
    module.configure(settings);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  return { module, problems };
}

function configured(env: Record<string, string> = {}): TasksModule {
  const { module, problems } = configure({ ...BASE, ...env });
  expect(problems).toEqual([]);
  return module;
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
  it('accepts a minimal valid config', () => {
    const { problems } = configure(BASE);
    expect(problems).toEqual([]);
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

  it('reports missing URL and provider together', () => {
    const { problems } = configure({});
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).toContain('ORRERY_TASKS_VIKUNJA_URL');
    expect(problems.join('\n')).toContain('ORRERY_TASKS_VIKUNJA_OIDC_PROVIDER');
  });

  it.each([
    ['not a url', 'not a url'],
    ['non-http scheme', 'ftp://vk.example.com'],
    ['query string', 'https://vk.example.com/?x=1'],
    ['empty query marker', 'https://vk.example.com?'],
    ['fragment', 'https://vk.example.com/#frag'],
  ])('rejects an invalid URL (%s) without echoing it', (_label, url) => {
    const { problems } = configure({ ...BASE, VIKUNJA_URL: url });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('ORRERY_TASKS_VIKUNJA_URL');
    expect(problems[0]).not.toContain(url);
  });

  it.each(['30', '1', '365'])('accepts TOKEN_TTL_DAYS=%s', (ttl) => {
    expect(configure({ ...BASE, TOKEN_TTL_DAYS: ttl }).problems).toEqual([]);
  });

  it.each(['0', '366', '1.5', 'abc', '-1', '1e1'])('rejects TOKEN_TTL_DAYS=%s', (ttl) => {
    const { problems } = configure({ ...BASE, TOKEN_TTL_DAYS: ttl });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('ORRERY_TASKS_TOKEN_TTL_DAYS');
  });

  it('rejects only one of the identity settings', () => {
    for (const env of [{ IDENTITY_CLAIM: 'uid' }, { IDENTITY_LINK_KEY: 'orrery' }]) {
      const { problems } = configure({ ...BASE, ...env });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('must be set together');
    }
  });

  it('accepts both identity settings', () => {
    const { problems } = configure({ ...BASE, IDENTITY_CLAIM: 'uid', IDENTITY_LINK_KEY: 'orrery' });
    expect(problems).toEqual([]);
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
    expect(cred.metadata).toEqual({ tokenId: 100, vikunjaUserId: 7 });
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
