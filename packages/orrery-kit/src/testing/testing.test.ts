import { TokenValidationError } from '@mahasamuha/asterism-verify';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError } from '../config.js';
import { defineModule } from '../manifest.js';
import { OrreryModule } from '../module.js';
import { OrreryTool } from '../tool.js';
import type {
  BackendCredential,
  LinkStep,
  ModuleSettings,
  ScopeDefinition,
  ToolContext,
} from '../types.js';
import {
  FakeCredentialStore,
  FakeLinkIssuer,
  createCapturingLogger,
  createFakeVerifier,
  createHttpTestServer,
  createTestClient,
  fakeBackend,
} from './index.js';

interface NotesBackend {
  list(): string[];
  add(text: string, color: string): void;
  remove(id: string): void;
}

const stub = fakeBackend<NotesBackend>({
  list: () => ['a', 'b'],
  add: () => undefined,
});

class NotesModule extends OrreryModule<NotesBackend> {
  readonly name = 'notes';
  readonly displayName = 'Notes';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'notes.read', description: 'read notes' },
    { name: 'notes.write', description: 'write notes' },
  ];

  createBackendClient(): NotesBackend {
    return stub;
  }

  override startLink(): Promise<LinkStep> {
    return Promise.resolve({ redirect: 'https://backend.test/authorize' });
  }

  override completeLink(): Promise<BackendCredential> {
    return Promise.resolve({ secret: 'linked' });
  }
}

type Ctx = ToolContext<NotesBackend>;

class ListNotes extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
  readonly name = 'list_notes';
  readonly description = 'list notes';
  readonly input = z.object({});
  readonly requiredScopes = ['notes.read'];

  async execute(_input: unknown, ctx: Ctx): Promise<unknown> {
    return (await ctx.backend()).list().join(',');
  }
}

class AddNote extends OrreryTool<
  z.ZodObject<{ text: z.ZodString; color: z.ZodEnum<{ red: 'red'; blue: 'blue' }> }>,
  NotesBackend
> {
  readonly name = 'add_note';
  readonly description = 'add a note';
  readonly input = z.object({ text: z.string(), color: z.enum(['red', 'blue']) });
  readonly requiredScopes = ['notes.write'];

  async execute(input: { text: string; color: string }, ctx: Ctx): Promise<unknown> {
    (await ctx.backend()).add(input.text, input.color);
    return 'added';
  }
}

class Remove extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
  readonly name = 'remove_note';
  readonly description = 'calls an unstubbed backend method';
  readonly input = z.object({});
  readonly requiredScopes = ['notes.write'];

  async execute(_input: unknown, ctx: Ctx): Promise<unknown> {
    (await ctx.backend()).remove('x');
    return 'removed';
  }
}

class Whoami extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
  readonly name = 'whoami';
  readonly description = 'returns the caller';
  readonly input = z.object({});
  readonly requiredScopes = ['notes.read'];
  override readonly needsCredential = false;

  execute(_input: unknown, ctx: Ctx): Promise<unknown> {
    const { sub, clientId, claims } = ctx.user;
    return Promise.resolve(JSON.stringify({ sub, clientId, claims }));
  }
}

const manifest = defineModule({
  module: NotesModule,
  tools: [ListNotes, AddNote, Remove, Whoami],
});

const credential = { secret: 's3cret' };

describe('createTestClient', () => {
  it('calls a tool through a seeded credential store and a fake backend', async () => {
    const credentials = new FakeCredentialStore();
    credentials.seed('test-user', credential);
    const client = createTestClient(manifest, { credentials });
    const before = stub.calls.length;

    const out = await client.callTool('list_notes');
    expect(out).toMatchObject({ kind: 'result', isError: false, text: 'a,b' });
    expect(credentials.calls).toEqual([{ op: 'get', sub: 'test-user' }]);
    expect(stub.calls.slice(before)).toEqual([{ method: 'list', args: [] }]);
    await client.close();
  });

  it('renders LinkRequired with the fake issuer URL for an unlinked user', async () => {
    const client = createTestClient(manifest);
    const out = await client.callTool('list_notes');
    expect(out.kind).toBe('result');
    if (out.kind !== 'result') return;
    expect(out.isError).toBe(true);
    expect(out.text).toContain('https://link.test/link?state=fake-test-user');
    expect(client.linkIssuer).toBeInstanceOf(FakeLinkIssuer);
    await client.close();
  });

  it('returns a protocol error with the rewritten message for invalid args', async () => {
    const client = createTestClient(manifest);
    const out = await client.callTool('add_note', { text: 'x', color: 'green' });
    expect(out.kind).toBe('protocol-error');
    if (out.kind !== 'protocol-error') return;
    expect(out.message).toContain('Invalid arguments for tool "add_note":');
    expect(out.message).toContain('- color:');
    await client.close();
  });

  it('hides and refuses tools outside the user scopes via asUser', async () => {
    const client = createTestClient(manifest);
    const reader = client.asUser({ sub: 'reader', scopes: ['notes.read'] });

    const names = (await reader.listTools()).map((t) => t.name);
    expect(names).toContain('list_notes');
    expect(names).not.toContain('add_note');
    expect((await client.listTools()).map((t) => t.name)).toContain('add_note');

    const before = stub.calls.length;
    const out = await reader.callTool('add_note', { text: 'x', color: 'red' });
    expect(out.kind).toBe('protocol-error');
    if (out.kind !== 'protocol-error') return;
    expect(out.code).toBe(ProtocolErrorCode.InvalidRequest);
    expect(out.message).toBe('Missing required scope: "notes.write"');
    // The refused tool never reached the backend (add_note's only side effect).
    expect(stub.calls.slice(before)).toEqual([]);
    await client.close();
  });

  it('whoami reflects the asUser sub, claims and client id', async () => {
    const client = createTestClient(manifest);
    const me = await client.callTool('whoami');
    expect(me).toMatchObject({ kind: 'result', isError: false });
    expect(me.kind === 'result' && JSON.parse(me.text)).toEqual({
      sub: 'test-user',
      clientId: 'test-client',
      claims: {},
    });
    const other = client.asUser({
      sub: 'someone-else',
      clientId: 'other-client',
      claims: { email: 'a@b.c' },
    });
    const out = await other.callTool('whoami');
    expect(out.kind === 'result' && JSON.parse(out.text)).toEqual({
      sub: 'someone-else',
      clientId: 'other-client',
      claims: { email: 'a@b.c' },
    });
    await client.close();
  });

  it('keeps the unstubbed-method message in logs, not in the rendered text', async () => {
    const credentials = new FakeCredentialStore();
    credentials.seed('test-user', credential);
    const client = createTestClient(manifest, { credentials });
    const out = await client.callTool('remove_note');
    expect(out.kind).toBe('result');
    if (out.kind !== 'result') return;
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/Notes/);
    expect(out.text).not.toContain('not stubbed');
    expect(client.logs.dump()).toContain('fakeBackend: \\"remove\\" is not stubbed');
    await client.close();
  });

  it('renders credential store failures as InternalError', async () => {
    const credentials = new FakeCredentialStore();
    credentials.failNextWith(new Error('valkey exploded'));
    const client = createTestClient(manifest, { credentials });
    const out = await client.callTool('list_notes');
    expect(out.kind).toBe('result');
    if (out.kind !== 'result') return;
    expect(out.isError).toBe(true);
    expect(out.text).not.toContain('valkey exploded');
    expect(client.logs.dump()).toContain('valkey exploded');
    await client.close();
  });
});

describe('fakeBackend', () => {
  it('records stubbed calls and throws for unstubbed ones', () => {
    const b = fakeBackend<NotesBackend>({ list: () => ['x'] });
    expect(b.list()).toEqual(['x']);
    expect(b.calls).toEqual([{ method: 'list', args: [] }]);
    expect(() => {
      b.remove('1');
    }).toThrow('fakeBackend: "remove" is not stubbed');
  });
});

describe('createFakeVerifier', () => {
  it('verifies issued tokens into a Principal', async () => {
    const v = createFakeVerifier();
    const token = v.issue({ sub: 'u1', scopes: ['a'], clientId: 'c', claims: { email: 'e' } });
    const p = await v.verify(token);
    expect(p).toMatchObject({
      subject: 'u1',
      clientId: 'c',
      scopes: ['a'],
      claims: { email: 'e' },
    });
    expect(p.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(v.verifyCalls).toEqual([token]);
  });

  it('rejects unknown, revoked and expired tokens with the right reasons', async () => {
    const v = createFakeVerifier();
    await expect(v.verify('nope')).rejects.toMatchObject({ reason: 'invalid_signature' });
    const revoked = v.issue({ sub: 'u' });
    v.revoke(revoked);
    await expect(v.verify(revoked)).rejects.toBeInstanceOf(TokenValidationError);
    await expect(v.verify(revoked)).rejects.toMatchObject({ reason: 'invalid_signature' });
    const expired = v.issue({ sub: 'u', expiresInSeconds: -1 });
    await expect(v.verify(expired)).rejects.toMatchObject({ reason: 'expired' });
  });

  it('failWith affects only the next call', async () => {
    const v = createFakeVerifier();
    const token = v.issue({ sub: 'u' });
    v.failWith('jwks_unavailable');
    await expect(v.verify(token)).rejects.toMatchObject({ reason: 'jwks_unavailable' });
    await expect(v.verify(token)).resolves.toMatchObject({ subject: 'u' });
  });
});

describe('createFakeVerifier audience and issuer', () => {
  const expected = { audience: 'https://x.test/mcp', issuer: 'https://as.test' };

  it('accepts tokens for the expected audience and issuer by default', async () => {
    const v = createFakeVerifier(expected);
    await expect(v.verify(v.issue({ sub: 'u' }))).resolves.toMatchObject({ subject: 'u' });
  });

  it('rejects a different audience with invalid_audience', async () => {
    const v = createFakeVerifier(expected);
    const token = v.issue({ sub: 'u', audience: 'https://other.test/mcp' });
    await expect(v.verify(token)).rejects.toMatchObject({ reason: 'invalid_audience' });
  });

  it('rejects a different issuer with invalid_issuer', async () => {
    const v = createFakeVerifier(expected);
    const token = v.issue({ sub: 'u', issuer: 'https://evil.test' });
    await expect(v.verify(token)).rejects.toMatchObject({ reason: 'invalid_issuer' });
  });

  it('does not check audience or issuer when none is expected', async () => {
    const v = createFakeVerifier();
    await expect(v.verify(v.issue({ sub: 'u', audience: 'anything' }))).resolves.toBeDefined();
  });
});

describe('createFakeVerifier actors', () => {
  it('exposes the actor on a delegated token when allowed', async () => {
    const v = createFakeVerifier({ allowedActors: ['console'] });
    const principal = await v.verify(v.issue({ sub: 'u', actor: 'console' }));
    expect(principal.actor).toEqual({ sub: 'console' });
    expect((await v.verify(v.issue({ sub: 'u' }))).actor).toBeUndefined();
  });

  it('rejects an actor outside allowedActors, or any actor when none are allowed', async () => {
    const allowed = createFakeVerifier({ allowedActors: ['console'] });
    await expect(allowed.verify(allowed.issue({ sub: 'u', actor: 'other' }))).rejects.toMatchObject(
      {
        reason: 'actor_not_allowed',
      },
    );
    const none = createFakeVerifier();
    await expect(none.verify(none.issue({ sub: 'u', actor: 'console' }))).rejects.toMatchObject({
      reason: 'actor_not_allowed',
    });
  });
});

describe('createFakeVerifier check order', () => {
  const expected = { audience: 'https://x.test/mcp', issuer: 'https://asterism.test' };

  it('reports expiry before a foreign actor', async () => {
    const v = createFakeVerifier(expected);
    const token = v.issue({ sub: 'u', actor: 'other', expiresInSeconds: -1 });
    await expect(v.verify(token)).rejects.toMatchObject({ reason: 'expired' });
  });

  it('reports a wrong audience before a foreign actor', async () => {
    const v = createFakeVerifier(expected);
    const token = v.issue({ sub: 'u', actor: 'other', audience: 'https://evil.test/mcp' });
    await expect(v.verify(token)).rejects.toMatchObject({ reason: 'invalid_audience' });
  });
});

describe('FakeVerifier.withAllowedActors', () => {
  it('accepts the actor only on the derived verifier', async () => {
    const parent = createFakeVerifier();
    const child = parent.withAllowedActors(['console']);
    const token = parent.issue({ sub: 'u', actor: 'console' });
    await expect(parent.verify(token)).rejects.toMatchObject({ reason: 'actor_not_allowed' });
    expect((await child.verify(token)).actor).toEqual({ sub: 'console' });
    const other = parent.issue({ sub: 'u', actor: 'other' });
    await expect(child.verify(other)).rejects.toMatchObject({ reason: 'actor_not_allowed' });
  });

  it('replaces, not extends, the parent allowedActors', async () => {
    const parent = createFakeVerifier({ allowedActors: ['a'] });
    const child = parent.withAllowedActors(['b']);
    await expect(child.verify(parent.issue({ sub: 'u', actor: 'a' }))).rejects.toMatchObject({
      reason: 'actor_not_allowed',
    });
    await expect(parent.verify(parent.issue({ sub: 'u', actor: 'a' }))).resolves.toBeDefined();
  });

  it('shares the registry, revocations, forced failures and call log with the parent', async () => {
    const parent = createFakeVerifier();
    const child = parent.withAllowedActors(['console']);
    const token = parent.issue({ sub: 'u', actor: 'console' });
    await child.verify(token);
    expect(parent.verifyCalls).toEqual([token]);
    parent.failWith('expired');
    await expect(child.verify(token)).rejects.toMatchObject({ reason: 'expired' });
    parent.revoke(token);
    await expect(child.verify(token)).rejects.toMatchObject({ reason: 'invalid_signature' });
  });
});

describe('FakeLinkIssuer', () => {
  it('encodes the sub and records issued URLs', async () => {
    const s = new FakeLinkIssuer('https://x.test/l');
    expect(await s.issueLinkUrl('a b')).toBe('https://x.test/l?state=fake-a%20b');
    expect(s.issued).toEqual(['https://x.test/l?state=fake-a%20b']);
  });
});

describe('createCapturingLogger', () => {
  it('merges child bindings into entry fields', () => {
    const capture = createCapturingLogger();
    const { logger, entries } = capture;
    logger.child({ module: 'm' }).child({ tool: 't' }).info({ extra: 1 }, 'hello');
    logger.warn({}, 'root');
    expect(entries).toEqual([
      { level: 'info', msg: 'hello', fields: { module: 'm', tool: 't', extra: 1 } },
      { level: 'warn', msg: 'root', fields: {} },
    ]);
    expect(capture.dump()).toContain('"msg":"hello"');
  });
});

describe('harness settings option', () => {
  function configurable(seen: string[]) {
    class Cfg extends OrreryModule<NotesBackend> {
      readonly name = 'my-notes';
      readonly displayName = 'Notes';
      readonly scopes: readonly ScopeDefinition[] = [{ name: 'notes.read', description: 'r' }];
      createBackendClient(): NotesBackend {
        return stub;
      }

      backendUrl = '';

      override configure(settings: ModuleSettings): void {
        this.backendUrl = settings.require('BACKEND_URL');
        seen.push(this.backendUrl);
      }
    }
    class Ping extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
      readonly name = 'ping';
      readonly description = 'ping';
      readonly input = z.object({});
      readonly requiredScopes = ['notes.read'];
      override readonly needsCredential = false;
      execute(): Promise<unknown> {
        return Promise.resolve('pong');
      }
    }
    return defineModule({ module: Cfg, tools: [Ping] });
  }

  it('exposes the configured module instance, typed as the module class', async () => {
    const client = createTestClient(configurable([]), { settings: { BACKEND_URL: 'http://b' } });
    // backendUrl exists only on the module class, so this also checks the type.
    expect(client.module.backendUrl).toBe('http://b');
    expect(client.asUser({ sub: 'other' }).module).toBe(client.module);
    await client.close();
  });

  it('createTestClient passes settings to configure', () => {
    const seen: string[] = [];
    void createTestClient(configurable(seen), { settings: { BACKEND_URL: 'http://b' } });
    expect(seen).toEqual(['http://b']);
  });

  it('createTestClient throws ConfigError for a missing required setting', () => {
    expect(() => createTestClient(configurable([]))).toThrow(ConfigError);
    expect(() => createTestClient(configurable([]))).toThrow(
      /ORRERY_MY_NOTES__BACKEND_URL is required/,
    );
  });

  it('createHttpTestServer passes settings and rejects when one is missing', async () => {
    const seen: string[] = [];
    const server = await createHttpTestServer(configurable(seen), {
      settings: { BACKEND_URL: 'http://b' },
    });
    await server.close();
    expect(seen).toEqual(['http://b']);
    await expect(createHttpTestServer(configurable([]))).rejects.toBeInstanceOf(ConfigError);
  });

  it('createTestClient validates a settings spec and reports every problem as ConfigError', () => {
    const schema = { BACKEND_URL: z.string(), RETRIES: z.coerce.number().default(2) };
    const seen: unknown[] = [];
    class Typed extends OrreryModule<NotesBackend, typeof schema> {
      readonly name = 'my-notes';
      readonly displayName = 'Notes';
      readonly scopes: readonly ScopeDefinition[] = [{ name: 'notes.read', description: 'r' }];
      override readonly settings = schema;
      createBackendClient(): NotesBackend {
        return stub;
      }

      override configure(settings: ModuleSettings<typeof schema>): void {
        seen.push(settings.values);
      }
    }
    class Ping extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
      readonly name = 'ping';
      readonly description = 'ping';
      readonly input = z.object({});
      readonly requiredScopes = ['notes.read'];
      override readonly needsCredential = false;
      execute(): Promise<unknown> {
        return Promise.resolve('pong');
      }
    }
    const manifest = defineModule({ module: Typed, tools: [Ping] });
    void createTestClient(manifest, { settings: { BACKEND_URL: 'http://b' } });
    expect(seen).toEqual([{ BACKEND_URL: 'http://b', RETRIES: 2 }]);
    expect(() => createTestClient(manifest)).toThrow(ConfigError);
    expect(() => createTestClient(manifest)).toThrow(/ORRERY_MY_NOTES__BACKEND_URL is required/);
  });

  it('createTestClient logs unknown-variable warnings to the capturing logger', () => {
    const schema = { BACKEND_URL: z.string() };
    class Typed extends OrreryModule<NotesBackend, typeof schema> {
      readonly name = 'my-notes';
      readonly displayName = 'Notes';
      readonly scopes: readonly ScopeDefinition[] = [{ name: 'notes.read', description: 'r' }];
      override readonly settings = schema;
      createBackendClient(): NotesBackend {
        return stub;
      }
    }
    class Ping extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
      readonly name = 'ping';
      readonly description = 'ping';
      readonly input = z.object({});
      readonly requiredScopes = ['notes.read'];
      override readonly needsCredential = false;
      execute(): Promise<unknown> {
        return Promise.resolve('pong');
      }
    }
    const client = createTestClient(defineModule({ module: Typed, tools: [Ping] }), {
      settings: { BACKEND_URL: 'http://b', BACKEND_URK: 'http://b' },
    });
    expect(client.logs.entries).toEqual([
      {
        level: 'warn',
        msg: 'ORRERY_MY_NOTES__BACKEND_URK is set but module my-notes does not declare it (did you mean ORRERY_MY_NOTES__BACKEND_URL?)',
        fields: { module: 'my-notes' },
      },
    ]);
  });

  describe('unknown-variable warnings', () => {
    const schema = { BACKEND_URL: z.string() };
    class Typed extends OrreryModule<NotesBackend, typeof schema> {
      readonly name = 'my-notes';
      readonly displayName = 'Notes';
      readonly scopes: readonly ScopeDefinition[] = [{ name: 'notes.read', description: 'r' }];
      override readonly settings = schema;
      createBackendClient(): NotesBackend {
        return stub;
      }
    }
    class Ping extends OrreryTool<z.ZodObject<Record<string, never>>, NotesBackend> {
      readonly name = 'ping';
      readonly description = 'ping';
      readonly input = z.object({});
      readonly requiredScopes = ['notes.read'];
      override readonly needsCredential = false;
      execute(): Promise<unknown> {
        return Promise.resolve('pong');
      }
    }
    const manifest = defineModule({ module: Typed, tools: [Ping] });
    const settings = { BACKEND_URL: 'http://b', BACKEND_URK: 'http://b' };
    const warning = {
      level: 'warn',
      msg: 'ORRERY_MY_NOTES__BACKEND_URK is set but module my-notes does not declare it (did you mean ORRERY_MY_NOTES__BACKEND_URL?)',
      fields: { module: 'my-notes' },
    };

    it('createHttpTestServer logs them to the server logs', async () => {
      const server = await createHttpTestServer(manifest, { settings });
      try {
        expect(server.logs.entries).toEqual([warning]);
      } finally {
        await server.close();
      }
    });

    it('createTestClient sends them to opts.logger when given', async () => {
      const custom = createCapturingLogger();
      const client = createTestClient(manifest, { settings, logger: custom.logger });
      try {
        expect(custom.entries).toEqual([warning]);
        expect(client.logs.entries).toEqual([]);
      } finally {
        await client.close();
      }
    });
  });
});
