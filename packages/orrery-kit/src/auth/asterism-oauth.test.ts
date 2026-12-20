import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { calculateJwkThumbprint, importJWK, jwtVerify, type JWK } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  AsterismOAuthError,
  createAsterismOAuthClient,
  loadPrivateKeyPem,
} from './asterism-oauth.js';

const ISSUER = 'https://auth.example.com';
const TOKEN = 'https://auth.example.com/oauth/token';
const META = {
  issuer: ISSUER,
  authorization_endpoint: 'https://auth.example.com/oauth/authorize',
  token_endpoint: TOKEN,
};
const CLIENT_ID = 'https://console.example.com/client.json';
const KID = 'key-1';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

interface Seen {
  form: URLSearchParams;
  assertion: string;
}

/** Fake Asterism: serves metadata, verifies each client assertion, records the form. */
function fakeServer(reply: () => Response | Promise<Response> = () => json(OK)) {
  const seen: Seen[] = [];
  const f = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/.well-known/')) return json(META);
    expect(url).toBe(TOKEN);
    const form = new URLSearchParams(init?.body as string);
    const assertion = form.get('client_assertion') ?? '';
    const { payload, protectedHeader } = await jwtVerify(assertion, publicKey, {
      issuer: CLIENT_ID,
      subject: CLIENT_ID,
      audience: TOKEN,
      algorithms: ['ES256'],
    });
    expect(protectedHeader.kid).toBe(KID);
    expect(typeof payload.jti).toBe('string');
    expect(payload.exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(60);
    expect(form.get('client_id')).toBe(CLIENT_ID);
    expect(form.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    seen.push({ form, assertion });
    return reply();
  });
  return { f, seen };
}

const OK = {
  access_token: 'at',
  refresh_token: 'rt',
  expires_in: 300,
  scope: 'a b',
  token_type: 'Bearer',
};

function makeClient(f: typeof fetch, extra: { privateKey?: KeyObject; timeoutMs?: number } = {}) {
  return createAsterismOAuthClient({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    privateKey: extra.privateKey ?? privateKey,
    keyId: KID,
    fetch: f,
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
  });
}

describe('authorizeUrl', () => {
  it('sets the code-flow params, with scope when given', async () => {
    const { f } = fakeServer();
    const client = makeClient(f);
    const base = {
      redirectUri: 'https://console.example.com/cb',
      resource: 'https://m.example.com/mcp',
      state: 's',
      codeChallenge: 'ch',
    };
    const a = new URL(await client.authorizeUrl({ ...base, scope: 'x y' }));
    expect(a.origin + a.pathname).toBe(META.authorization_endpoint);
    expect(Object.fromEntries(a.searchParams)).toEqual({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: base.redirectUri,
      resource: base.resource,
      scope: 'x y',
      state: 's',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
    expect(new URL(await client.authorizeUrl(base)).searchParams.has('scope')).toBe(false);
  });

  it('rejects a metadata issuer mismatch', async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json({ ...META, issuer: 'https://evil' })));
    await expect(
      makeClient(f).authorizeUrl({
        redirectUri: 'r',
        resource: 'x',
        state: 's',
        codeChallenge: 'c',
      }),
    ).rejects.toThrow('issuer mismatch');
  });
});

describe('token requests', () => {
  it('exchangeCode sends the code grant and parses the token set', async () => {
    const { f, seen } = fakeServer();
    const tokens = await makeClient(f).exchangeCode({
      redirectUri: 'https://c/cb',
      resource: 'https://m/mcp',
      code: 'code1',
      codeVerifier: 'ver',
    });
    expect(tokens).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresIn: 300, scope: 'a b' });
    const form = seen[0]!.form;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('code1');
    expect(form.get('redirect_uri')).toBe('https://c/cb');
    expect(form.get('code_verifier')).toBe('ver');
    expect(form.get('resource')).toBe('https://m/mcp');
  });

  it('refresh sends the refresh grant', async () => {
    const { f, seen } = fakeServer();
    await makeClient(f).refresh({ refreshToken: 'old', resource: 'https://m/mcp' });
    const form = seen[0]!.form;
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('old');
    expect(form.get('resource')).toBe('https://m/mcp');
  });

  it('exchangeToken sends the RFC 8693 params; refresh token is optional', async () => {
    const { f, seen } = fakeServer(() => json({ access_token: 'x', expires_in: 60 }));
    const tokens = await makeClient(f).exchangeToken({
      subjectToken: 'subj',
      resource: 'https://up/mcp',
      scope: 's1',
    });
    expect(tokens).toEqual({ accessToken: 'x', expiresIn: 60 });
    const form = seen[0]!.form;
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange');
    expect(form.get('subject_token')).toBe('subj');
    expect(form.get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:access_token');
    expect(form.get('resource')).toBe('https://up/mcp');
    expect(form.get('scope')).toBe('s1');
  });

  it('uses a unique jti per request', async () => {
    const { f, seen } = fakeServer();
    const client = makeClient(f);
    await client.refresh({ refreshToken: 'a', resource: 'r' });
    await client.refresh({ refreshToken: 'a', resource: 'r' });
    const jtis = await Promise.all(
      seen.map(
        async (s) => (await jwtVerify(s.assertion, publicKey, { audience: TOKEN })).payload.jti,
      ),
    );
    expect(new Set(jtis).size).toBe(2);
  });
});

describe('errors', () => {
  const params = { subjectToken: 's', resource: 'r', scope: 'x' };

  it('maps OAuth error bodies to AsterismOAuthError', async () => {
    const { f } = fakeServer(() =>
      json({ error: 'invalid_grant', error_description: 'consent required' }, 400),
    );
    const err = await makeClient(f)
      .exchangeToken(params)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AsterismOAuthError);
    expect(err).toMatchObject({
      error: 'invalid_grant',
      description: 'consent required',
      status: 400,
    });

    const { f: f2 } = fakeServer(() => json({ error: 'invalid_target' }, 400));
    await expect(makeClient(f2).exchangeToken(params)).rejects.toMatchObject({
      error: 'invalid_target',
      description: undefined,
    });
  });

  it('throws a plain Error for a non-JSON error, never leaking the assertion', async () => {
    const { f, seen } = fakeServer(() => new Response('<html>bad gateway</html>', { status: 502 }));
    const err = await makeClient(f)
      .exchangeToken(params)
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(AsterismOAuthError);
    expect((err as Error).message).toBe('Asterism token request failed (status 502)');
    expect((err as Error).message).not.toContain(seen[0]!.assertion);
  });

  it('rejects a non-JSON success, missing access_token and a bad expires_in', async () => {
    const c1 = makeClient(fakeServer(() => new Response('nope', { status: 200 })).f);
    await expect(c1.exchangeToken(params)).rejects.toThrow('not JSON');
    const c2 = makeClient(fakeServer(() => json({ expires_in: 5 })).f);
    await expect(c2.exchangeToken(params)).rejects.toThrow('no access_token');
    for (const expires_in of [0, -1, '300', undefined]) {
      const c = makeClient(fakeServer(() => json({ access_token: 'a', expires_in })).f);
      await expect(c.exchangeToken(params)).rejects.toThrow('invalid expires_in');
    }
  });

  it('times out', async () => {
    const f = vi.fn<typeof fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/.well-known/')) return Promise.resolve(json(META));
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    });
    await expect(makeClient(f, { timeoutMs: 20 }).exchangeToken(params)).rejects.toThrow();
  });
});

describe('loadPrivateKeyPem', () => {
  it('derives a thumbprint kid and a public-only JWK', async () => {
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const { privateKey: loaded, publicJwk } = await loadPrivateKeyPem(pem);
    expect(loaded.type).toBe('private');
    expect(publicJwk).not.toHaveProperty('d');
    expect(publicJwk).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    const { kty, crv, x, y } = publicJwk;
    expect(publicJwk.kid).toBe(await calculateJwkThumbprint({ kty, crv, x, y } as JWK));
    await importJWK(publicJwk, 'ES256');
  });

  it('rejects garbage and non-P-256 keys', async () => {
    await expect(loadPrivateKeyPem('nope')).rejects.toThrow();
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
    await expect(
      loadPrivateKeyPem(p384.export({ format: 'pem', type: 'pkcs8' }).toString()),
    ).rejects.toThrow('P-256');
  });
});
