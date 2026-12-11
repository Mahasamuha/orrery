import { BackendHttpError } from '@mahasamuha/orrery-kit';
import { describe, expect, it, vi } from 'vitest';
import { VikunjaApiError, VikunjaClient, exchangeOidcCode, getVikunjaInfo } from './client.js';

const BASE = 'https://vk.example.com/';
const TOKEN = 'tk_secret_token_value';
const signal = new AbortController().signal;

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input.toString();
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
    ...(init.status !== undefined && { status: init.status }),
  });
}

function setup(...responses: Response[]) {
  const queue = [...responses];
  const fetchMock = vi.fn<typeof fetch>(() => {
    const next = queue.shift();
    if (!next) throw new Error('no more responses');
    return Promise.resolve(next);
  });
  const client = new VikunjaClient({ baseUrl: BASE, token: TOKEN, fetch: fetchMock });
  const call = (i = 0) => {
    const [url, init] = fetchMock.mock.calls[i]!;
    return {
      url: urlOf(url),
      init: init!,
      headers: init!.headers as Record<string, string>,
    };
  };
  return { client, fetchMock, call };
}

describe('VikunjaClient requests', () => {
  it('getTask sends GET with bearer auth', async () => {
    const { client, call } = setup(json({ id: 5, title: 't', project_id: 1, extra: 'kept' }));
    const task = await client.getTask(5, signal);
    expect(task['extra']).toBe('kept');
    const c = call();
    expect(c.url).toBe('https://vk.example.com/api/v1/tasks/5');
    expect(c.init.method).toBe('GET');
    expect(c.headers['Authorization']).toBe(`Bearer ${TOKEN}`);
    expect(c.init.signal).toBe(signal);
  });

  it('listTasks builds the query for a project', async () => {
    const { client, call } = setup(json([]));
    await client.listTasks(
      {
        projectId: 3,
        filter: 'done = false',
        search: 'milk',
        page: 2,
        perPage: 10,
        sortBy: ['due_date', 'id'],
        orderBy: ['asc', 'desc'],
      },
      signal,
    );
    const url = new URL(call().url);
    expect(url.pathname).toBe('/api/v1/projects/3/tasks');
    expect(url.searchParams.get('s')).toBe('milk');
    expect(url.searchParams.get('filter')).toBe('done = false');
    expect(url.searchParams.get('filter_timezone')).toBe('UTC');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('per_page')).toBe('10');
    expect(url.searchParams.getAll('sort_by')).toEqual(['due_date', 'id']);
    expect(url.searchParams.getAll('order_by')).toEqual(['asc', 'desc']);
  });

  it('listTasks without a project hits /tasks and fetches a single page', async () => {
    const { client, fetchMock, call } = setup(
      json([{ id: 1 }], { headers: { 'x-pagination-total-pages': '5' } }),
    );
    const tasks = await client.listTasks({}, signal);
    expect(tasks).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(call().url).toBe('https://vk.example.com/api/v1/tasks');
  });

  it('listTasks treats a null body as empty', async () => {
    const { client } = setup(json(null));
    expect(await client.listTasks({}, signal)).toEqual([]);
  });

  it('createTask PUTs the body to the project', async () => {
    const { client, call } = setup(json({ id: 9, title: 'x', project_id: 2 }));
    await client.createTask(2, { title: 'x' }, signal);
    const c = call();
    expect(c.url).toBe('https://vk.example.com/api/v1/projects/2/tasks');
    expect(c.init.method).toBe('PUT');
    expect(c.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(c.init.body as string)).toEqual({ title: 'x' });
  });

  it('updateTask POSTs the full task', async () => {
    const { client, call } = setup(json({ id: 9, title: 'y', project_id: 2 }));
    await client.updateTask(9, { id: 9, title: 'y', unknown: 1 }, signal);
    const c = call();
    expect(c.url).toBe('https://vk.example.com/api/v1/tasks/9');
    expect(c.init.method).toBe('POST');
    expect(JSON.parse(c.init.body as string)).toEqual({ id: 9, title: 'y', unknown: 1 });
  });

  it('getUser, logout and deleteToken use the expected methods and paths', async () => {
    const { client, call } = setup(
      json({ id: 1, username: 'u', email: 'a@b.c' }),
      new Response('{}', { status: 200 }),
      new Response(null, { status: 200 }),
    );
    await client.getUser(signal);
    await client.logout(signal);
    await client.deleteToken(12, signal);
    expect([call(0).init.method, new URL(call(0).url).pathname]).toEqual(['GET', '/api/v1/user']);
    expect([call(1).init.method, new URL(call(1).url).pathname]).toEqual([
      'POST',
      '/api/v1/user/logout',
    ]);
    expect([call(2).init.method, new URL(call(2).url).pathname]).toEqual([
      'DELETE',
      '/api/v1/tokens/12',
    ]);
  });

  it('createToken sends snake_case body with ISO expiry and returns id and token', async () => {
    const { client, call } = setup(json({ id: 4, title: 'T', token: 'tk_new' }));
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    const res = await client.createToken(
      { title: 'T', permissions: { tasks: ['read_all'] }, expiresAt },
      signal,
    );
    expect(res).toEqual({ id: 4, token: 'tk_new' });
    const c = call();
    expect(c.init.method).toBe('PUT');
    expect(new URL(c.url).pathname).toBe('/api/v1/tokens');
    expect(JSON.parse(c.init.body as string)).toEqual({
      title: 'T',
      permissions: { tasks: ['read_all'] },
      expires_at: '2027-01-01T00:00:00.000Z',
    });
  });

  it('createToken rejects a response without a token', async () => {
    const { client } = setup(json({ id: 4 }));
    await expect(
      client.createToken({ title: 'T', permissions: {}, expiresAt: new Date() }, signal),
    ).rejects.toThrow(/missing id or token/);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    'rejects invalid id %s without calling fetch',
    async (id) => {
      const { client, fetchMock } = setup();
      await expect(client.getTask(id, signal)).rejects.toThrow(RangeError);
      await expect(client.listTasks({ projectId: id }, signal)).rejects.toThrow(RangeError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('pagination', () => {
  it('listProjects follows x-pagination-total-pages', async () => {
    const { client, fetchMock, call } = setup(
      json([{ id: 1 }], { headers: { 'x-pagination-total-pages': '2' } }),
      json([{ id: 2 }], { headers: { 'x-pagination-total-pages': '2' } }),
    );
    const projects = await client.listProjects({ includeArchived: true }, signal);
    expect(projects.map((p) => p.id)).toEqual([1, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(call(0).url).searchParams.get('page')).toBe('1');
    expect(new URL(call(1).url).searchParams.get('page')).toBe('2');
    expect(new URL(call(1).url).searchParams.get('is_archived')).toBe('true');
    expect(new URL(call(1).url).searchParams.get('per_page')).toBe('50');
  });

  it('listProjects defaults to is_archived=false and stops without the header', async () => {
    const { client, fetchMock, call } = setup(json([{ id: 1 }]));
    await client.listProjects({}, signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(call().url).searchParams.get('is_archived')).toBe('false');
  });

  it('is bounded to 20 pages', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json([{ id: 1, title: 'x' }], { headers: { 'x-pagination-total-pages': '999' } }),
      ),
    );
    const client = new VikunjaClient({ baseUrl: BASE, token: TOKEN, fetch: fetchMock });
    const tokens = await client.listTokens(signal);
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(tokens).toHaveLength(20);
  });

  it('listTokens keeps only id and title', async () => {
    const { client } = setup(json([{ id: 1, title: 'A', permissions: {} }, { nope: true }]));
    expect(await client.listTokens(signal)).toEqual([{ id: 1, title: 'A' }]);
  });
});

describe('errors', () => {
  it('parses Vikunja code and message and omits the query string', async () => {
    const { client } = setup(
      json({ code: 4002, message: 'The task does not exist.' }, { status: 404 }),
    );
    const err = await client.getTask(7, signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VikunjaApiError);
    expect(err).toBeInstanceOf(BackendHttpError);
    const e = err as VikunjaApiError;
    expect(e.status).toBe(404);
    expect(e.vikunjaCode).toBe(4002);
    expect(e.vikunjaMessage).toBe('The task does not exist.');
    expect(e.url).toBe('/tasks/{id}');
    expect(e.message).toBe('Vikunja GET /tasks/{id} returned 404');
  });

  it('handles a non-JSON error body', async () => {
    const { client } = setup(new Response('<html>bad gateway</html>', { status: 502 }));
    const e = (await client.getUser(signal).catch((x: unknown) => x)) as VikunjaApiError;
    expect(e.status).toBe(502);
    expect(e.vikunjaCode).toBeUndefined();
    expect(e.vikunjaMessage).toBeUndefined();
    expect(e.message).not.toContain('html');
  });

  it('reads Retry-After seconds', async () => {
    const { client } = setup(
      json({ code: 1, message: 'slow' }, { status: 429, headers: { 'retry-after': '17' } }),
    );
    const e = (await client.getUser(signal).catch((x: unknown) => x)) as VikunjaApiError;
    expect(e.retryAfterSeconds).toBe(17);
  });

  it('never leaks the token or query string in error messages', async () => {
    const { client } = setup(json({ code: 1, message: 'nope' }, { status: 401 }));
    const e = (await client
      .listTasks({ search: 'private-search', filter: 'secret-filter' }, signal)
      .catch((x: unknown) => x)) as VikunjaApiError;
    const dump = JSON.stringify({ m: e.message, u: e.url, s: e.stack });
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain('private-search');
    expect(dump).not.toContain('secret-filter');
    expect(e.message).toBe('Vikunja GET /tasks returned 401');
  });

  it('treats a non-JSON success body as an error with cause', async () => {
    const { client } = setup(new Response('hello', { status: 200 }));
    const e = (await client.getUser(signal).catch((x: unknown) => x)) as VikunjaApiError;
    expect(e).toBeInstanceOf(VikunjaApiError);
    expect(e.message).toMatch(/non-JSON/);
    expect(e.cause).toBeInstanceOf(SyntaxError);
  });

  it('rejects an oversized response body', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 1);
    const { client } = setup(new Response(big, { status: 200 }));
    await expect(client.getUser(signal)).rejects.toThrow(/exceeded/);
  });

  it('propagates network errors unchanged', async () => {
    const boom = new TypeError('fetch failed');
    const client = new VikunjaClient({
      baseUrl: BASE,
      token: TOKEN,
      fetch: () => Promise.reject(boom),
    });
    await expect(client.getUser(signal)).rejects.toBe(boom);
  });

  it('propagates aborts', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    });
    const client = new VikunjaClient({ baseUrl: BASE, token: TOKEN, fetch: fetchMock });
    const p = client.getUser(ac.signal);
    ac.abort(new DOMException('aborted', 'AbortError'));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('unauthenticated helpers', () => {
  it('getVikunjaInfo GETs /info without auth', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({ version: 'v2.8.0' })));
    const info = await getVikunjaInfo(BASE, signal, fetchMock);
    expect(info['version']).toBe('v2.8.0');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(urlOf(url)).toBe('https://vk.example.com/api/v1/info');
    expect((init!.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('exchangeOidcCode POSTs code and redirect_url and encodes the provider', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({ token: 'jwt.value' })));
    const jwt = await exchangeOidcCode(
      BASE,
      'my prov/x',
      { code: 'abc', redirectUrl: 'https://o.example/cb' },
      signal,
      fetchMock,
    );
    expect(jwt).toBe('jwt.value');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(urlOf(url)).toBe('https://vk.example.com/api/v1/auth/openid/my%20prov%2Fx/callback');
    expect(init!.method).toBe('POST');
    expect(JSON.parse(init!.body as string)).toEqual({
      code: 'abc',
      redirect_url: 'https://o.example/cb',
    });
  });

  it('exchangeOidcCode surfaces 412 with the Vikunja code and no code in the message', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(json({ code: 1017, message: 'totp' }, { status: 412 })),
    );
    const e = (await exchangeOidcCode(
      BASE,
      'p',
      { code: 'one-time-code', redirectUrl: 'https://o.example/cb' },
      signal,
      fetchMock,
    ).catch((x: unknown) => x)) as VikunjaApiError;
    expect(e.status).toBe(412);
    expect(e.vikunjaCode).toBe(1017);
    expect(e.message).not.toContain('one-time-code');
  });

  it('exchangeOidcCode rejects a response without token', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({})));
    await expect(
      exchangeOidcCode(BASE, 'p', { code: 'c', redirectUrl: 'r' }, signal, fetchMock),
    ).rejects.toThrow(/missing token/);
  });
});
