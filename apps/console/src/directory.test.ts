/* eslint-disable @typescript-eslint/require-await -- fakes mimic async APIs */
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createModuleDirectory } from './directory.js';
import type { ModuleEntry } from './directory.js';

const log = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

const META = 'https://tasks.example.com/.well-known/oauth-protected-resource/mcp';
const goodDoc = {
  resource: 'https://tasks.example.com/mcp',
  resource_name: 'Tasks',
  orrery_account_endpoint: 'https://tasks.example.com/account/link',
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setup(registry: Record<string, string>, docs: Record<string, unknown> = {}) {
  let t = 1_000_000;
  const readRegistry = vi.fn(async () => registry);
  const fetchFn = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof URL ? input.href : (input as string);
    if (!(url in docs)) throw new TypeError('network down');
    const d = docs[url];
    return d instanceof Response ? d.clone() : jsonRes(d);
  });
  const dir = createModuleDirectory({
    readRegistry,
    fetch: fetchFn,
    log,
    now: () => t,
  });
  return { dir, readRegistry, fetchFn, advance: (ms: number) => (t += ms) };
}

describe('module directory', () => {
  it('resolves a valid module', async () => {
    const { dir, fetchFn } = setup({ tasks: META }, { [META]: goodDoc });
    const [e] = await dir.list();
    expect(e).toEqual({
      name: 'tasks',
      displayName: 'Tasks',
      resource: 'https://tasks.example.com/mcp',
      accountEndpoint: 'https://tasks.example.com/account/link',
    });
    const init = (fetchFn.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeDefined();
  });

  it('leaves accountEndpoint undefined when absent; falls back to name for bad resource_name', async () => {
    const { dir } = setup(
      { tasks: META },
      { [META]: { resource: goodDoc.resource, resource_name: 'x'.repeat(81) } },
    );
    const e = (await dir.get('tasks')) as ModuleEntry;
    expect(e.accountEndpoint).toBeUndefined();
    expect(e.displayName).toBe('tasks');
  });

  it('rejects control characters in resource_name', async () => {
    const { dir } = setup({ tasks: META }, { [META]: { ...goodDoc, resource_name: 'a\nb' } });
    expect(((await dir.get('tasks')) as ModuleEntry).displayName).toBe('tasks');
  });

  it('sorts by name and skips invalid names', async () => {
    const { dir } = setup(
      { zed: META, 'Bad Name': META, alpha: META, '-x': META },
      { [META]: goodDoc },
    );
    expect((await dir.list()).map((e) => e.name)).toEqual(['alpha', 'zed']);
    expect(log.warn).toHaveBeenCalled();
  });

  describe('validation', () => {
    const cases: Array<[string, string, unknown]> = [
      ['http non-loopback url', 'http://tasks.example.com/m', goodDoc],
      ['credentials in url', 'https://u:p@tasks.example.com/m', goodDoc],
      ['fragment in url', 'https://tasks.example.com/m#x', goodDoc],
      ['not a url', 'nope', goodDoc],
      ['non-object json', META, [1]],
      ['null json', META, null],
      ['resource missing', META, { resource_name: 'x' }],
      ['resource other origin', META, { ...goodDoc, resource: 'https://evil.example.com/mcp' }],
      ['resource http', META, { ...goodDoc, resource: 'http://tasks.example.com/mcp' }],
      [
        'endpoint other origin',
        META,
        { ...goodDoc, orrery_account_endpoint: 'https://evil.example.com/account/link' },
      ],
      [
        'endpoint other path',
        META,
        { ...goodDoc, orrery_account_endpoint: 'https://tasks.example.com/other' },
      ],
      ['endpoint not string', META, { ...goodDoc, orrery_account_endpoint: 5 }],
    ];
    it.each(cases)('%s -> invalid_metadata', async (_n, url, doc) => {
      const { dir } = setup({ tasks: url }, { [url]: doc });
      expect(await dir.list()).toEqual([{ name: 'tasks', error: 'invalid_metadata' }]);
    });

    it('allows http for loopback', async () => {
      const url = 'http://localhost:8080/.well-known/oauth-protected-resource/mcp';
      const doc = { resource: 'http://localhost:8080/mcp' };
      const { dir } = setup({ tasks: url }, { [url]: doc });
      expect(((await dir.get('tasks')) as ModuleEntry).resource).toBe('http://localhost:8080/mcp');
    });

    it('non-JSON body -> invalid_metadata, HTTP error / network -> unreachable', async () => {
      const a = 'https://a.example.com/m';
      const b = 'https://b.example.com/m';
      const c = 'https://c.example.com/m';
      const { dir } = setup(
        { a: a, b: b, c: c },
        { [a]: new Response('<html>', { status: 200 }), [b]: new Response('', { status: 500 }) },
      );
      expect(await dir.list()).toEqual([
        { name: 'a', error: 'invalid_metadata' },
        { name: 'b', error: 'unreachable' },
        { name: 'c', error: 'unreachable' },
      ]);
    });
  });

  it('isolates a bad module', async () => {
    const other = 'https://notes.example.com/m';
    const { dir } = setup(
      { tasks: META, notes: other },
      { [other]: { resource: 'https://notes.example.com/mcp' } },
    );
    const list = await dir.list();
    expect(list.map((e) => ('error' in e ? e.error : 'ok'))).toEqual(['ok', 'unreachable']);
  });

  describe('caching', () => {
    it('caches the registry 30 s and metadata 5 min', async () => {
      const { dir, readRegistry, fetchFn, advance } = setup({ tasks: META }, { [META]: goodDoc });
      await dir.list();
      advance(29_000);
      await dir.list();
      expect(readRegistry).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      advance(2_000);
      await dir.list();
      expect(readRegistry).toHaveBeenCalledTimes(2);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      advance(5 * 60_000);
      await dir.list();
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('caches failures for 30 s', async () => {
      const { dir, fetchFn, advance } = setup({ tasks: META }, {});
      await dir.list();
      await dir.list();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      advance(31_000);
      await dir.list();
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('get returns undefined for unknown names', async () => {
      const { dir } = setup({ tasks: META }, { [META]: goodDoc });
      expect(await dir.get('nope')).toBeUndefined();
      expect(await dir.get('__proto__')).toBeUndefined();
    });
  });
});
