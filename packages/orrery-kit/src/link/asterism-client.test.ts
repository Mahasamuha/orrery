import { describe, expect, it, vi } from 'vitest';
import { createAsterismClient, metadataUrl } from './asterism-client.js';

const ISSUER = 'https://auth.example.com';
const META = {
  issuer: ISSUER,
  authorization_endpoint: 'https://auth.example.com/authorize',
  token_endpoint: 'https://auth.example.com/token',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const exchangeParams = {
  clientId: 'orrery',
  redirectUri: 'https://t.example.com/link/callback/identity',
  resource: 'https://t.example.com/mcp',
  code: 'the-code',
  codeVerifier: 'the-verifier',
};

describe('metadataUrl', () => {
  it('handles bare and path issuers', () => {
    expect(metadataUrl('https://a.example')).toBe(
      'https://a.example/.well-known/oauth-authorization-server',
    );
    expect(metadataUrl('https://a.example/tenant/x/')).toBe(
      'https://a.example/.well-known/oauth-authorization-server/tenant/x',
    );
  });
});

describe('createAsterismClient', () => {
  it('discovers once and builds the authorize URL without scope', async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(META)));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    const a = new URL(
      await client.authorizeUrl({
        clientId: 'orrery',
        redirectUri: 'https://t.example.com/link/callback/identity',
        resource: 'https://t.example.com/mcp',
        state: 's1',
        codeChallenge: 'ch',
      }),
    );
    await client.authorizeUrl({
      clientId: 'orrery',
      redirectUri: 'x',
      resource: 'y',
      state: 's',
      codeChallenge: 'c',
    });
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0]?.[0]).toBe(
      'https://auth.example.com/.well-known/oauth-authorization-server',
    );
    expect(a.origin + a.pathname).toBe('https://auth.example.com/authorize');
    expect(Object.fromEntries(a.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'orrery',
      redirect_uri: 'https://t.example.com/link/callback/identity',
      resource: 'https://t.example.com/mcp',
      state: 's1',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
    expect(a.searchParams.has('scope')).toBe(false);
  });

  it('rejects an issuer mismatch', async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json({ ...META, issuer: 'https://evil' })));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await expect(
      client.authorizeUrl({
        clientId: 'a',
        redirectUri: 'b',
        resource: 'c',
        state: 'd',
        codeChallenge: 'e',
      }),
    ).rejects.toThrow(/issuer mismatch/);
  });

  it('rejects non-https endpoints but allows loopback http', async () => {
    const bad = createAsterismClient({
      issuer: ISSUER,
      fetch: () =>
        Promise.resolve(json({ ...META, token_endpoint: 'http://auth.example.com/token' })),
    });
    await expect(bad.exchangeCode(exchangeParams)).rejects.toThrow(/https/);

    const local = createAsterismClient({
      issuer: 'http://localhost:9000',
      fetch: () =>
        Promise.resolve(
          json({
            issuer: 'http://localhost:9000',
            authorization_endpoint: 'http://localhost:9000/authorize',
            token_endpoint: 'http://localhost:9000/token',
          }),
        ),
    });
    await expect(
      local.authorizeUrl({
        clientId: 'a',
        redirectUri: 'b',
        resource: 'c',
        state: 'd',
        codeChallenge: 'e',
      }),
    ).resolves.toContain('http://localhost:9000/authorize');
  });

  it('does not cache a failed discovery', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({}, 500))
      .mockResolvedValueOnce(json(META));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    const p = { clientId: 'a', redirectUri: 'b', resource: 'c', state: 'd', codeChallenge: 'e' };
    await expect(client.authorizeUrl(p)).rejects.toThrow(/status 500/);
    await expect(client.authorizeUrl(p)).resolves.toContain('/authorize');
  });

  it('exchanges a code as a public client and returns the access token', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(json({ access_token: 'tok', token_type: 'Bearer' }));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await expect(client.exchangeCode(exchangeParams)).resolves.toBe('tok');
    const [url, init] = f.mock.calls[1] ?? [];
    expect(url).toBe('https://auth.example.com/token');
    expect(init?.method).toBe('POST');
    const body = new URLSearchParams(init?.body as string);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: 'orrery',
      code: 'the-code',
      redirect_uri: 'https://t.example.com/link/callback/identity',
      code_verifier: 'the-verifier',
      resource: 'https://t.example.com/mcp',
    });
    expect(body.has('client_secret')).toBe(false);
  });

  it('puts status and OAuth error code, not the description, in token errors', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(
        json({ error: 'invalid_grant', error_description: 'secret detail' }, 400),
      );
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    const err = await client.exchangeCode(exchangeParams).then(
      () => new Error('did not throw'),
      (e: unknown) => e as Error,
    );
    expect(err.message).toContain('400');
    expect(err.message).toContain('invalid_grant');
    expect(err.message).not.toContain('secret detail');
  });

  it('rejects a response without access_token', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(json({ token_type: 'Bearer' }));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await expect(client.exchangeCode(exchangeParams)).rejects.toThrow(/no access_token/);
  });

  it('times out when the server hangs', async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    const client = createAsterismClient({ issuer: ISSUER, fetch: hang, timeoutMs: 20 });
    await expect(client.exchangeCode(exchangeParams)).rejects.toThrow();
  });

  it('times out the token POST separately from discovery', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason as Error);
            });
          }),
      );
    const client = createAsterismClient({ issuer: ISSUER, fetch: f, timeoutMs: 50 });
    const started = Date.now();
    const err = await client.exchangeCode(exchangeParams).then(
      () => new Error('did not throw'),
      (e: unknown) => e as Error,
    );
    expect(err.name).toMatch(/Timeout|Abort/);
    expect(Date.now() - started).toBeLessThan(500);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('rejects a non-JSON token response', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(new Response('<html>oops</html>', { status: 200 }));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await expect(client.exchangeCode(exchangeParams)).rejects.toThrow(/not JSON/);
  });

  it('rejects an empty access_token', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(json({ access_token: '' }));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await expect(client.exchangeCode(exchangeParams)).rejects.toThrow(/no access_token/);
  });

  it.each([
    ['missing', undefined, /missing/],
    ['non-https', 'http://auth.example.com/authorize', /https/],
  ])('rejects a %s authorization_endpoint', async (_name, value, pattern) => {
    const meta: Record<string, unknown> = { ...META };
    if (value === undefined) delete meta['authorization_endpoint'];
    else meta['authorization_endpoint'] = value;
    const client = createAsterismClient({
      issuer: ISSUER,
      fetch: () => Promise.resolve(json(meta)),
    });
    await expect(
      client.authorizeUrl({
        clientId: 'a',
        redirectUri: 'b',
        resource: 'c',
        state: 'd',
        codeChallenge: 'e',
      }),
    ).rejects.toThrow(pattern);
  });

  it('shares one discovery fetch between concurrent first calls', async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(META)));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    const p = { clientId: 'a', redirectUri: 'b', resource: 'c', state: 'd', codeChallenge: 'e' };
    await Promise.all([client.authorizeUrl(p), client.authorizeUrl(p), client.authorizeUrl(p)]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('never follows redirects', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(META))
      .mockResolvedValueOnce(json({ access_token: 'tok' }));
    const client = createAsterismClient({ issuer: ISSUER, fetch: f });
    await client.exchangeCode(exchangeParams);
    expect(f.mock.calls.map((c) => c[1]?.redirect)).toEqual(['error', 'error']);
  });
});
