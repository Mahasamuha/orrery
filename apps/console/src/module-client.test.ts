/* eslint-disable @typescript-eslint/require-await -- fakes mimic async APIs */
import { AsterismOAuthError } from '@mahasamuha/orrery-kit';
import type { AsterismOAuthClient } from '@mahasamuha/orrery-kit';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { ModuleEntry } from './directory.js';
import { createModuleClient } from './module-client.js';
import { ReauthRequired } from './types.js';
import type { ConsoleContext, Session } from './types.js';

const entry: ModuleEntry = {
  name: 'tasks',
  displayName: 'Tasks',
  resource: 'https://tasks.example.com/mcp',
  accountEndpoint: 'https://tasks.example.com/account/link',
};

const session = {
  id: 's1',
  sub: 'u',
  csrfToken: 'c',
  createdAt: 0,
  lastSeenAt: 0,
  accessToken: 'subject',
  accessExpiresAt: 0,
  refreshToken: undefined,
  flash: undefined,
} as Session;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function setup(responses: Array<Response | Error> = []) {
  let t = 1_000_000;
  let n = 0;
  const exchangeToken = vi.fn(async () => ({ accessToken: `tok${String(++n)}`, expiresIn: 300 }));
  const fresh = vi.fn(async () => 'subject-fresh');
  const queue = [...responses];
  const fetchFn = vi.fn(async () => {
    const r = queue.shift();
    if (r === undefined) throw new Error('unexpected fetch');
    if (r instanceof Error) throw r;
    return r;
  });
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const ctx: ConsoleContext = {
    oauth: { exchangeToken } as unknown as AsterismOAuthClient,
    subjectTokens: { fresh },
    log: log as unknown as Logger,
    fetch: fetchFn,
    publicUrl: 'https://console.example.com',
  };
  const client = createModuleClient(ctx, { now: () => t });
  return { client, exchangeToken, fresh, fetchFn, log, advance: (ms: number) => (t += ms) };
}

const linkedBody = {
  linked: true,
  label: 'Acct',
  expiresAt: '2027-01-01T00:00:00.000Z',
  backendRevocable: true,
};

describe('linkStatus', () => {
  it('exchanges with resource and account scope and calls GET with the bearer', async () => {
    const { client, exchangeToken, fetchFn } = setup([json(linkedBody)]);
    const state = await client.linkStatus(session, entry);
    expect(state).toEqual({
      kind: 'linked',
      label: 'Acct',
      expiresAt: '2027-01-01T00:00:00.000Z',
      backendRevocable: true,
      readable: true,
    });
    expect(exchangeToken).toHaveBeenCalledWith({
      subjectToken: 'subject-fresh',
      resource: 'https://tasks.example.com/mcp',
      scope: 'account',
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://tasks.example.com/account/link');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer tok1');
    expect(init.redirect).toBe('error');
  });

  it('maps unreadable and not linked', async () => {
    const { client } = setup([
      json({ linked: true, label: 'X', readable: false, backendRevocable: false }),
      json({ linked: false }),
    ]);
    expect(await client.linkStatus(session, entry)).toMatchObject({
      readable: false,
      backendRevocable: false,
    });
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'not_linked' });
  });

  it('caches the exchanged token until 30 s before expiry', async () => {
    const { client, exchangeToken, advance } = setup([
      json({ linked: false }),
      json({ linked: false }),
      json({ linked: false }),
    ]);
    await client.linkStatus(session, entry);
    advance(200_000);
    await client.linkStatus(session, entry);
    expect(exchangeToken).toHaveBeenCalledTimes(1);
    advance(71_000); // 271 s > 300 - 30
    await client.linkStatus(session, entry);
    expect(exchangeToken).toHaveBeenCalledTimes(2);
  });

  it('keys the cache per session and module', async () => {
    const { client, exchangeToken } = setup([
      json({ linked: false }),
      json({ linked: false }),
      json({ linked: false }),
    ]);
    await client.linkStatus(session, entry);
    await client.linkStatus({ ...session, id: 's2' }, entry);
    await client.linkStatus(session, { ...entry, name: 'notes' });
    expect(exchangeToken).toHaveBeenCalledTimes(3);
  });

  it('drops the cache on 401 and retries once with a fresh exchange', async () => {
    const { client, exchangeToken, fetchFn } = setup([
      json({ linked: false }),
      json({ error: 'invalid_token' }, 401),
      json(linkedBody),
    ]);
    await client.linkStatus(session, entry);
    const state = await client.linkStatus(session, entry);
    expect(state.kind).toBe('linked');
    expect(exchangeToken).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('gives up when a fresh token is rejected too', async () => {
    const { client, fetchFn } = setup([json({}, 401), json({}, 401)]);
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('retries only once after a cached 401', async () => {
    const { client, fetchFn } = setup([json({ linked: false }), json({}, 401), json({}, 401)]);
    await client.linkStatus(session, entry);
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('403 from the module is misconfigured', async () => {
    const { client } = setup([json({ error: 'insufficient_scope' }, 403)]);
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'misconfigured' });
  });

  it.each([[500], [503], [404]])('status %i is unavailable', async (status) => {
    const { client } = setup([json({}, status)]);
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
  });

  it('network failure and timeout are unavailable', async () => {
    const { client } = setup([
      new TypeError('fetch failed'),
      new DOMException('timed out', 'TimeoutError'),
    ]);
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
  });

  it('malformed bodies are unavailable', async () => {
    const { client } = setup([json([1]), json({ linked: true }), new Response('<html>')]);
    for (let i = 0; i < 3; i++) {
      expect(await client.linkStatus(session, entry)).toEqual({ kind: 'unavailable' });
    }
  });

  it('no account endpoint -> no_account_api without any call', async () => {
    const { client, exchangeToken } = setup();
    expect(await client.linkStatus(session, { ...entry, accountEndpoint: undefined })).toEqual({
      kind: 'no_account_api',
    });
    expect(exchangeToken).not.toHaveBeenCalled();
  });

  describe('exchange errors', () => {
    const cases: Array<[string, Error, string]> = [
      [
        'consent required',
        new AsterismOAuthError('invalid_grant', 'consent required for this resource', 400),
        'consent_required',
      ],
      [
        'near expiry',
        new AsterismOAuthError('invalid_grant', 'subject token near expiry', 400),
        'reauth',
      ],
      ['other invalid_grant', new AsterismOAuthError('invalid_grant', 'nope', 400), 'unavailable'],
      ['invalid_target', new AsterismOAuthError('invalid_target', undefined, 400), 'not_set_up'],
      ['rate limited', new AsterismOAuthError('slow_down', undefined, 429), 'unavailable'],
      ['network', new TypeError('fetch failed'), 'unavailable'],
    ];
    it.each(cases)('%s', async (_n, err, kind) => {
      const { client, exchangeToken, fetchFn } = setup();
      exchangeToken.mockRejectedValueOnce(err);
      expect(await client.linkStatus(session, entry)).toEqual({ kind });
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  it('ReauthRequired from the subject token store is reauth', async () => {
    const { client, fresh, exchangeToken } = setup();
    fresh.mockRejectedValueOnce(new ReauthRequired());
    expect(await client.linkStatus(session, entry)).toEqual({ kind: 'reauth' });
    expect(exchangeToken).not.toHaveBeenCalled();
  });

  it('never logs tokens', async () => {
    const { client, log } = setup([json({}, 500)]);
    await client.linkStatus(session, entry);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('tok1');
  });
});

describe('unlink', () => {
  it('POSTs to <endpoint>/revoke and maps outcomes', async () => {
    const { client, fetchFn } = setup([
      json({ revoked: true, backend: 'revoked' }),
      json({ revoked: true, backend: 'not_supported' }),
      json({ revoked: false, backend: 'none' }),
      json({ revoked: false, backend: 'revoked', relinked: true }),
    ]);
    expect(await client.unlink(session, entry)).toEqual({ kind: 'unlinked', backend: 'revoked' });
    expect(await client.unlink(session, entry)).toEqual({
      kind: 'unlinked',
      backend: 'not_supported',
    });
    expect(await client.unlink(session, entry)).toEqual({ kind: 'not_linked' });
    expect(await client.unlink(session, entry)).toEqual({ kind: 'relinked' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://tasks.example.com/account/link/revoke');
    expect(init.method).toBe('POST');
  });

  it('maps errors', async () => {
    const { client, exchangeToken } = setup([json({}, 403), json({}, 500), json({ revoked: 'x' })]);
    expect(await client.unlink(session, entry)).toEqual({ kind: 'misconfigured' });
    expect(await client.unlink(session, entry)).toEqual({ kind: 'unavailable' });
    expect(await client.unlink(session, entry)).toEqual({ kind: 'unavailable' });
    exchangeToken.mockRejectedValueOnce(
      new AsterismOAuthError('invalid_grant', 'consent required', 400),
    );
    const c2 = setup();
    c2.exchangeToken.mockRejectedValueOnce(
      new AsterismOAuthError('invalid_grant', 'consent required', 400),
    );
    expect(await c2.client.unlink(session, entry)).toEqual({ kind: 'consent_required' });
  });

  it('no account endpoint', async () => {
    const { client } = setup();
    expect(await client.unlink(session, { ...entry, accountEndpoint: undefined })).toEqual({
      kind: 'no_account_api',
    });
  });
});
