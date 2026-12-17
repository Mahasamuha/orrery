import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, TokenValidationReason, Verifier } from '@mahasamuha/asterism-verify';
import { VerificationUnavailableError } from '@prefecthq/fastmcp-ts/server';
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import {
  asterismScopesMember,
  createAsterismAuth,
  createAsterismTokenVerifier,
  protectedResourceMetadataPath,
  toAccessToken,
  userFromAccessToken,
} from './asterism.js';

function makePrincipal(overrides: Partial<Principal> = {}): Principal {
  return {
    subject: 'user-1',
    clientId: 'claude-ai',
    scopes: ['tasks.read'],
    expiresAt: new Date(1_700_000_000_999),
    claims: { email: 'a@example.com' },
    ...overrides,
  };
}

function fakeVerifier(impl: () => Promise<Principal>): Verifier & { verifyMock: Mock } {
  const verifyMock = vi.fn(impl);
  return { verify: verifyMock, verifyMock } as unknown as Verifier & { verifyMock: Mock };
}

describe('toAccessToken', () => {
  it('maps fields, converts expiry to seconds and injects sub', () => {
    const principal = makePrincipal();
    const at = toAccessToken('tok', principal);
    expect(at).toEqual({
      token: 'tok',
      clientId: 'claude-ai',
      scopes: ['tasks.read'],
      expiresAt: 1_700_000_000,
      claims: { email: 'a@example.com', sub: 'user-1' },
    });
    expect(at.scopes).not.toBe(principal.scopes);
  });

  it('does not let a claim override sub', () => {
    const at = toAccessToken('tok', makePrincipal({ claims: { sub: 'evil' } }));
    expect(at.claims['sub']).toBe('user-1');
  });
});

describe('createAsterismTokenVerifier', () => {
  it('returns the mapped access token on success', async () => {
    const v = fakeVerifier(() => Promise.resolve(makePrincipal()));
    const at = await createAsterismTokenVerifier(v).verify('tok');
    expect(at.claims['sub']).toBe('user-1');
    expect(v.verifyMock).toHaveBeenCalledWith('tok');
  });

  const invalidReasons: TokenValidationReason[] = [
    'malformed',
    'unknown_kid',
    'invalid_signature',
    'invalid_token_type',
    'invalid_issuer',
    'array_audience',
    'invalid_audience',
    'expired',
    'not_yet_valid',
    'missing_claims',
  ];

  it.each(invalidReasons)('maps %s to a generic invalid_token error', async (reason) => {
    const original = new TokenValidationError(reason, 'secret internal detail');
    const v = fakeVerifier(() => Promise.reject(original));
    const err: unknown = await createAsterismTokenVerifier(v)
      .verify('tok')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VerificationUnavailableError);
    expect((err as Error).message).toBe('invalid_token');
    expect((err as Error).cause).toBe(original);
  });

  it('maps jwks_unavailable to VerificationUnavailableError', async () => {
    const original = new TokenValidationError('jwks_unavailable', 'down');
    const v = fakeVerifier(() => Promise.reject(original));
    const err: unknown = await createAsterismTokenVerifier(v)
      .verify('tok')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerificationUnavailableError);
    expect((err as Error).cause).toBe(original);
  });

  it('maps unexpected errors to VerificationUnavailableError', async () => {
    const original = new TypeError('boom');
    const v = fakeVerifier(() => Promise.reject(original));
    const err: unknown = await createAsterismTokenVerifier(v)
      .verify('tok')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerificationUnavailableError);
    expect((err as Error).cause).toBe(original);
  });
});

describe('createAsterismAuth', () => {
  const base = {
    issuer: 'https://auth.example.com',
    audience: 'https://tasks.example.com/mcp',
    publicUrl: 'https://tasks.example.com',
    scopes: [
      { name: 'tasks.read', description: 'Read tasks' },
      { name: 'tasks.write', description: 'Create and edit tasks' },
    ],
  };

  it('advertises protected resource metadata', () => {
    const auth = createAsterismAuth({
      ...base,
      resourceName: 'Tasks',
      verifier: fakeVerifier(() => Promise.resolve(makePrincipal())),
    });
    expect(auth.protectedResource.authorizationServers).toContain(base.issuer);
    expect(auth.protectedResource.baseUrl.origin).toBe('https://tasks.example.com');
    expect(auth.protectedResource.scopesSupported).toEqual([
      'tasks.read',
      'tasks.write',
      'offline_access',
    ]);
    expect(auth.protectedResource.resourceName).toBe('Tasks');
  });

  it('lists offline_access once, last, even if the caller supplies it', () => {
    const auth = createAsterismAuth({
      ...base,
      scopes: [
        { name: 'offline_access', description: 'Refresh' },
        { name: 'tasks.read', description: 'Read tasks' },
      ],
      verifier: fakeVerifier(() => Promise.resolve(makePrincipal())),
    });
    expect(auth.protectedResource.scopesSupported).toEqual(['tasks.read', 'offline_access']);
  });

  it('works without resourceName', () => {
    const auth = createAsterismAuth({
      ...base,
      verifier: fakeVerifier(() => Promise.resolve(makePrincipal())),
    });
    expect(auth.protectedResource.resourceName).toBeUndefined();
  });

  it('delegates verify to the injected verifier', async () => {
    const v = fakeVerifier(() => Promise.resolve(makePrincipal()));
    const auth = createAsterismAuth({ ...base, verifier: v });
    const at = await auth.verify('tok');
    expect(v.verifyMock).toHaveBeenCalledWith('tok');
    expect(at.claims['sub']).toBe('user-1');
  });
});

describe('userFromAccessToken', () => {
  it('builds the user without sub in claims', () => {
    const user = userFromAccessToken(toAccessToken('tok', makePrincipal()));
    expect(user).toEqual({
      sub: 'user-1',
      clientId: 'claude-ai',
      scopes: ['tasks.read'],
      claims: { email: 'a@example.com' },
    });
  });

  it.each([undefined, '', 42])('throws when sub is %j', (sub) => {
    expect(() => userFromAccessToken({ token: 't', scopes: [], claims: { sub } })).toThrow(
      'access token has no subject claim',
    );
  });

  it('throws when sub is absent', () => {
    expect(() => userFromAccessToken({ token: 't', scopes: [], claims: {} })).toThrow(
      'access token has no subject claim',
    );
  });
});

describe('asterismScopesMember', () => {
  it('appends the account scope only on request', () => {
    const scopes = [{ name: 'tasks.read', description: 'Read tasks' }];
    expect(asterismScopesMember(scopes).asterism_scopes.map((s) => s.name)).toEqual(['tasks.read']);
    expect(
      asterismScopesMember(scopes, { includeAccountScope: true }).asterism_scopes.map(
        (s) => s.name,
      ),
    ).toEqual(['tasks.read', 'account']);
  });

  it('lists names and descriptions, leaving out offline_access', () => {
    expect(
      asterismScopesMember([
        { name: 'tasks.read', description: 'Read tasks' },
        { name: 'offline_access', description: 'Refresh' },
        { name: 'tasks.write', description: 'Create and edit tasks' },
      ]),
    ).toEqual({
      asterism_scopes: [
        { name: 'tasks.read', description: 'Read tasks' },
        { name: 'tasks.write', description: 'Create and edit tasks' },
      ],
    });
  });
});

describe('protectedResourceMetadataPath', () => {
  it('puts the MCP path after the well-known prefix', () => {
    expect(protectedResourceMetadataPath('https://orrery.test', '/mcp')).toBe(
      '/.well-known/oauth-protected-resource/mcp',
    );
    expect(protectedResourceMetadataPath('https://orrery.test', '/a/b')).toBe(
      '/.well-known/oauth-protected-resource/a/b',
    );
  });

  it('ignores a trailing slash on the public URL', () => {
    expect(protectedResourceMetadataPath('https://orrery.test/', '/mcp')).toBe(
      '/.well-known/oauth-protected-resource/mcp',
    );
  });
});
