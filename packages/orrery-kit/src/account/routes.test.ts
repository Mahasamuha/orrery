import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, TokenValidationReason, Verifier } from '@mahasamuha/asterism-verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrreryModule } from '../module.js';
import { createCapturingLogger } from '../testing/capturing-logger.js';
import { FakeCredentialStore } from '../testing/fake-credential-store.js';
import type { BackendCredential, OrreryLogger } from '../types.js';
import { CredentialUnreadableError } from '../valkey/credential-store.js';
import {
  ACCOUNT_LINK_PATH,
  ACCOUNT_REVOKE_PATH,
  accountEndpointUrl,
  consoleClientId,
  createAccountRoutes,
} from './routes.js';

const CONSOLE = 'https://console.example.com/client.json';
const SUB = 'user-1';
const SECRET = 'super-secret-value';

type Ctx = { signal: AbortSignal; log: OrreryLogger };

interface Opts {
  revoke?: (c: BackendCredential, ctx: Ctx) => Promise<void>;
  describe?: (c: BackendCredential, ctx: Ctx) => Promise<string> | string;
  hookTimeoutMs?: number;
}

interface PrincipalOverrides {
  actor?: { sub: string } | null;
  scopes?: string[];
}

function principal(overrides: PrincipalOverrides = {}): Principal {
  const { actor = { sub: CONSOLE }, scopes = ['account'] } = overrides;
  return {
    subject: SUB,
    clientId: CONSOLE,
    scopes,
    expiresAt: new Date(Date.now() + 60_000),
    claims: {},
    ...(actor !== null && { actor }),
  };
}

function setup(opts: Opts = {}) {
  class Mod extends OrreryModule {
    readonly name = 'tasks';
    readonly displayName = 'Tasks';
    readonly scopes = [];
    override readonly backendName = 'Vikunja';
    createBackendClient(): unknown {
      return {};
    }
  }
  const module = new Mod();
  if (opts.revoke !== undefined) module.revoke = opts.revoke;
  if (opts.describe !== undefined) module.describeLink = opts.describe;
  const credentials = new FakeCredentialStore();
  const logs = createCapturingLogger();
  const verify = vi.fn<Verifier['verify']>(() => Promise.resolve(principal()));
  const verifier = { verify } as unknown as Verifier;
  const routes = createAccountRoutes({
    module,
    credentials,
    verifier,
    consoleClientId: CONSOLE,
    log: logs.logger,
    ...(opts.hookTimeoutMs !== undefined && { hookTimeoutMs: opts.hookTimeoutMs }),
  });
  const call = (
    path: string,
    method = path === ACCOUNT_REVOKE_PATH ? 'POST' : 'GET',
    headers: Record<string, string> = { authorization: 'Bearer tok' },
  ): Promise<Response> => {
    const r = routes.find((x) => x.path === path);
    if (r === undefined) throw new Error('no route');
    return r.handler(new Request(`https://tasks.example.com${path}`, { method, headers }));
  };
  return { module, credentials, logs, verify, routes, call };
}

interface Body {
  error?: string;
  reference?: string;
  label?: string;
  revoked?: boolean;
}
const body = async (res: Response): Promise<Body> => (await res.json()) as Body;

afterEach(() => {
  vi.useRealTimers();
});

describe('helpers', () => {
  it('derives the endpoint and console client id from origins', () => {
    expect(accountEndpointUrl('https://tasks.example.com/x')).toBe(
      'https://tasks.example.com/account/link',
    );
    expect(consoleClientId('https://console.example.com/some/path')).toBe(CONSOLE);
  });
});

describe('route registration', () => {
  it('registers both paths for GET and POST', () => {
    const { routes } = setup();
    expect(routes.map((r) => r.path)).toEqual([ACCOUNT_LINK_PATH, ACCOUNT_REVOKE_PATH]);
    for (const r of routes) expect(r.methods).toEqual(['GET', 'POST']);
  });

  it('answers the wrong method with 405 and Allow, before authenticating', async () => {
    const { call, verify } = setup();
    const a = await call(ACCOUNT_LINK_PATH, 'POST');
    expect(a.status).toBe(405);
    expect(a.headers.get('allow')).toBe('GET');
    const b = await call(ACCOUNT_REVOKE_PATH, 'GET');
    expect(b.status).toBe(405);
    expect(b.headers.get('allow')).toBe('POST');
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('authentication', () => {
  it('sets the standard headers on responses', async () => {
    const { call } = setup();
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it.each([{}, { authorization: 'Basic abc' }, { authorization: 'Bearer' }])(
    'rejects a missing or malformed Authorization header: %j',
    async (headers) => {
      const { call, verify } = setup();
      const res = await call(ACCOUNT_LINK_PATH, 'GET', headers);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      expect(await body(res)).toEqual({ error: 'invalid_token' });
      expect(verify).not.toHaveBeenCalled();
    },
  );

  it('maps an invalid token to 401 invalid_token', async () => {
    const { call, verify } = setup();
    verify.mockRejectedValueOnce(new TokenValidationError('expired', 'expired'));
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(await body(res)).toEqual({ error: 'invalid_token' });
  });

  it('maps an actor_not_allowed rejection to the same 403 as the other refusals', async () => {
    const { call, verify } = setup();
    verify.mockRejectedValueOnce(new TokenValidationError('actor_not_allowed', 'nope'));
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(403);
    expect(await body(res)).toEqual({ error: 'insufficient_scope' });
  });

  it('maps jwks_unavailable to 503', async () => {
    const { call, verify } = setup();
    const reason: TokenValidationReason = 'jwks_unavailable';
    verify.mockRejectedValueOnce(new TokenValidationError(reason, 'down'));
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(503);
    expect(await body(res)).toEqual({ error: 'temporarily_unavailable' });
  });

  it('maps an unexpected verifier error to 500 with a reference and no internals', async () => {
    const { call, verify, logs } = setup();
    verify.mockRejectedValueOnce(new Error('kaboom internals'));
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(500);
    const b = await body(res);
    expect(b.error).toBe('server_error');
    expect(b.reference).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(b)).not.toContain('kaboom');
    expect(
      logs.entries.some((e) => e.level === 'error' && e.fields['reference'] === b.reference),
    ).toBe(true);
  });

  const forbidden = [
    ['a direct token with the account scope', { actor: null }],
    ['a token delegated to another actor', { actor: { sub: 'https://evil.example/client.json' } }],
    ['a delegated token without the account scope', { scopes: ['tasks:read'] }],
  ] satisfies [string, PrincipalOverrides][];

  it.each(forbidden)('refuses %s with 403', async (_name, overrides) => {
    const { call, verify, credentials } = setup();
    verify.mockResolvedValue(principal(overrides));
    for (const path of [ACCOUNT_LINK_PATH, ACCOUNT_REVOKE_PATH]) {
      const res = await call(path);
      expect(res.status).toBe(403);
      expect(res.headers.get('www-authenticate')).toBe(
        'Bearer error="insufficient_scope", scope="account"',
      );
      expect(await body(res)).toEqual({ error: 'insufficient_scope' });
    }
    expect(credentials.calls).toEqual([]);
  });
});

describe('GET /account/link', () => {
  it('reports not linked', async () => {
    const { call } = setup();
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ linked: false });
  });

  it('reports a linked credential with the default label and no secret', async () => {
    const { call, credentials, logs } = setup();
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(200);
    const b = await body(res);
    expect(b).toEqual({ linked: true, label: 'Vikunja', backendRevocable: false });
    expect(JSON.stringify(b)).not.toContain(SECRET);
    expect(logs.dump()).not.toContain(SECRET);
  });

  it('uses describeLink, includes expiresAt and backendRevocable', async () => {
    const describe = vi.fn((_c: BackendCredential, _ctx: Ctx) => 'Vikunja account jrybka');
    const { call, credentials } = setup({ describe, revoke: () => Promise.resolve() });
    credentials.seed(SUB, { secret: SECRET, expiresAt: new Date('2027-01-02T03:04:05.000Z') });
    const b = await body(await call(ACCOUNT_LINK_PATH));
    expect(b).toEqual({
      linked: true,
      label: 'Vikunja account jrybka',
      expiresAt: '2027-01-02T03:04:05.000Z',
      backendRevocable: true,
    });
    expect(describe.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  it('falls back to the default label when describeLink throws', async () => {
    const { call, credentials, logs } = setup({ describe: () => Promise.reject(new Error('bad')) });
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(200);
    expect((await body(res)).label).toBe('Vikunja');
    expect(logs.entries.some((e) => e.level === 'warn')).toBe(true);
  });

  it('falls back to the default label when describeLink times out', async () => {
    const { call, credentials } = setup({
      describe: () => new Promise<string>(() => undefined),
      hookTimeoutMs: 20,
    });
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(200);
    expect((await body(res)).label).toBe('Vikunja');
  });

  it('reports an unreadable credential and warns', async () => {
    const { call, credentials, logs } = setup({ revoke: () => Promise.resolve() });
    credentials.failNextWith(new CredentialUnreadableError());
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      linked: true,
      label: 'Vikunja',
      readable: false,
      backendRevocable: false,
    });
    expect(logs.entries.some((e) => e.level === 'warn' && e.fields['sub'] === SUB)).toBe(true);
  });

  it('returns 500 for other store errors', async () => {
    const { call, credentials } = setup();
    credentials.failNextWith(new Error('valkey down'));
    const res = await call(ACCOUNT_LINK_PATH);
    expect(res.status).toBe(500);
    expect((await body(res)).error).toBe('server_error');
  });
});

describe('POST /account/link/revoke', () => {
  it('is idempotent when nothing is linked', async () => {
    const { call, credentials } = setup();
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ revoked: false, backend: 'none' });
    expect(credentials.calls.some((c) => c.op === 'delete')).toBe(false);
  });

  it('calls the revoke hook, then deletes', async () => {
    const revoke = vi.fn((_c: BackendCredential, _ctx: Ctx) => Promise.resolve());
    const { call, credentials, logs } = setup({ revoke });
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(await body(res)).toEqual({ revoked: true, backend: 'revoked' });
    expect(revoke.mock.calls[0]?.[0].secret).toBe(SECRET);
    expect(await credentials.get(SUB)).toBeUndefined();
    const info = logs.entries.find((e) => e.level === 'info');
    expect(info?.fields).toMatchObject({
      module: 'tasks',
      sub: SUB,
      actor: CONSOLE,
      backend: 'revoked',
    });
    expect(logs.dump()).not.toContain(SECRET);
  });

  it('reports not_supported and deletes when there is no revoke hook', async () => {
    const { call, credentials } = setup();
    credentials.seed(SUB, { secret: SECRET });
    expect(await body(await call(ACCOUNT_REVOKE_PATH))).toEqual({
      revoked: true,
      backend: 'not_supported',
    });
    expect(await credentials.get(SUB)).toBeUndefined();
  });

  it('still deletes and reports failed when the hook throws', async () => {
    const { call, credentials, logs } = setup({ revoke: () => Promise.reject(new Error('nope')) });
    credentials.seed(SUB, { secret: SECRET });
    expect(await body(await call(ACCOUNT_REVOKE_PATH))).toEqual({
      revoked: true,
      backend: 'failed',
    });
    expect(await credentials.get(SUB)).toBeUndefined();
    expect(
      logs.entries.some((e) => e.level === 'warn' && e.fields['errorChain'] !== undefined),
    ).toBe(true);
  });

  it('still deletes and reports failed when the hook times out', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { call, credentials } = setup({
      revoke: (_c, ctx) => {
        signal = ctx.signal;
        return new Promise<void>(() => undefined);
      },
      hookTimeoutMs: 1000,
    });
    credentials.seed(SUB, { secret: SECRET });
    const pending = call(ACCOUNT_REVOKE_PATH);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await body(await pending)).toEqual({ revoked: true, backend: 'failed' });
    expect(signal?.aborted).toBe(true);
    expect(await credentials.get(SUB)).toBeUndefined();
  });

  it('keeps a credential linked again while the hook ran', async () => {
    const ref: { store?: FakeCredentialStore } = {};
    const { call, credentials, logs } = setup({
      revoke: async () => {
        await ref.store?.put(SUB, { secret: 'new-secret' });
      },
    });
    ref.store = credentials;
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ revoked: false, backend: 'revoked', relinked: true });
    expect((await credentials.get(SUB))?.secret).toBe('new-secret');
    expect(credentials.calls.some((c) => c.op === 'delete')).toBe(false);
    const info = logs.entries.find((e) => e.level === 'info');
    expect(info?.fields).toMatchObject({ sub: SUB, actor: CONSOLE, backend: 'revoked' });
    expect(logs.dump()).not.toContain(SECRET);
    expect(logs.dump()).not.toContain('new-secret');
  });

  it('still deletes when the hook re-puts the same secret', async () => {
    const ref: { store?: FakeCredentialStore } = {};
    const { call, credentials } = setup({
      revoke: async () => {
        await ref.store?.put(SUB, { secret: SECRET });
      },
    });
    ref.store = credentials;
    credentials.seed(SUB, { secret: SECRET });
    expect(await body(await call(ACCOUNT_REVOKE_PATH))).toEqual({
      revoked: true,
      backend: 'revoked',
    });
    expect(await credentials.get(SUB)).toBeUndefined();
  });

  it('still reports revoked when the hook deletes the credential itself', async () => {
    const ref: { store?: FakeCredentialStore } = {};
    const { call, credentials } = setup({
      revoke: async () => {
        await ref.store?.delete(SUB);
      },
    });
    ref.store = credentials;
    credentials.seed(SUB, { secret: SECRET });
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ revoked: true, backend: 'revoked' });
    expect(await credentials.get(SUB)).toBeUndefined();
  });

  it('deletes an unreadable credential without calling the hook', async () => {
    const revoke = vi.fn((_c: BackendCredential, _ctx: Ctx) => Promise.resolve());
    const { call, credentials } = setup({ revoke });
    credentials.failNextWith(new CredentialUnreadableError());
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(await body(res)).toEqual({ revoked: true, backend: 'skipped' });
    expect(revoke).not.toHaveBeenCalled();
    expect(credentials.calls.map((c) => c.op)).toEqual(['get', 'delete']);
  });

  it('a second revoke reports nothing to revoke', async () => {
    const { call, credentials } = setup({ revoke: () => Promise.resolve() });
    credentials.seed(SUB, { secret: SECRET });
    expect((await body(await call(ACCOUNT_REVOKE_PATH))).revoked).toBe(true);
    expect(await body(await call(ACCOUNT_REVOKE_PATH))).toEqual({
      revoked: false,
      backend: 'none',
    });
  });

  it('returns 500 when the delete fails', async () => {
    const { call, credentials } = setup();
    credentials.seed(SUB, { secret: SECRET });
    const original = credentials.delete.bind(credentials);
    credentials.delete = () => Promise.reject(new Error('valkey down'));
    const res = await call(ACCOUNT_REVOKE_PATH);
    expect(res.status).toBe(500);
    credentials.delete = original;
  });
});
