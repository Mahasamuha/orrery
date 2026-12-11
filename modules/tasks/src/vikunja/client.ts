import { BackendHttpError } from '@mahasamuha/orrery-kit';
import type {
  VikunjaInfo,
  VikunjaProject,
  VikunjaTask,
  VikunjaTaskWrite,
  VikunjaUser,
} from './types.js';

const API_PREFIX = '/api/v1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 20;
const PAGE_SIZE = 50;

export interface VikunjaClientOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/** Non-2xx response from Vikunja. Never carries tokens, query strings or response bodies. */
export class VikunjaApiError extends BackendHttpError {
  readonly vikunjaCode?: number;
  readonly vikunjaMessage?: string;

  constructor(
    status: number,
    message: string,
    options: {
      vikunjaCode?: number;
      vikunjaMessage?: string;
      retryAfterSeconds?: number;
      url?: string;
      cause?: unknown;
    } = {},
  ) {
    super(status, message, {
      ...(options.cause !== undefined && { cause: options.cause }),
      ...(options.retryAfterSeconds !== undefined && {
        retryAfterSeconds: options.retryAfterSeconds,
      }),
      ...(options.url !== undefined && { url: options.url }),
    });
    this.name = 'VikunjaApiError';
    if (options.vikunjaCode !== undefined) this.vikunjaCode = options.vikunjaCode;
    if (options.vikunjaMessage !== undefined) this.vikunjaMessage = options.vikunjaMessage;
  }
}

type Query = Record<string, string | number | boolean | readonly string[] | undefined>;

interface RequestSpec {
  method: 'GET' | 'PUT' | 'POST' | 'DELETE';
  /** Path template for messages, e.g. `/tasks/{id}`. */
  template: string;
  /** Concrete path, e.g. `/tasks/5`. */
  path: string;
  query?: Query;
  body?: unknown;
  /** Bearer token, if any. */
  token?: string;
  /** Body is not expected or not JSON (DELETE/logout). */
  expectJson?: boolean;
}

interface RawResponse {
  data: unknown;
  headers: Headers;
}

function assertId(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function buildUrl(baseUrl: string, path: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (typeof value === 'object') {
      for (const v of value) params.append(key, v);
    } else {
      params.append(key, String(value));
    }
  }
  const qs = params.toString();
  return `${normalizeBase(baseUrl)}${API_PREFIX}${path}${qs ? `?${qs}` : ''}`;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

async function readCappedText(response: Response): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array> = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error(`Vikunja response body exceeded ${String(MAX_BODY_BYTES)} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseErrorBody(text: string): { code?: number; message?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const rec = parsed as Record<string, unknown>;
    return {
      ...(typeof rec['code'] === 'number' && { code: rec['code'] }),
      ...(typeof rec['message'] === 'string' && { message: rec['message'] }),
    };
  } catch {
    return {};
  }
}

async function send(
  baseUrl: string,
  fetchImpl: typeof fetch,
  spec: RequestSpec,
  signal: AbortSignal,
): Promise<RawResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (spec.token !== undefined) headers['Authorization'] = `Bearer ${spec.token}`;
  const init: RequestInit = { method: spec.method, headers, signal };
  if (spec.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(spec.body);
  }

  const response = await fetchImpl(buildUrl(baseUrl, spec.path, spec.query), init);
  const label = `${spec.method} ${spec.template}`;

  if (!response.ok) {
    const text = await readCappedText(response).catch(() => '');
    const parsed = parseErrorBody(text);
    const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));
    throw new VikunjaApiError(
      response.status,
      `Vikunja ${label} returned ${String(response.status)}`,
      {
        ...(parsed.code !== undefined && { vikunjaCode: parsed.code }),
        ...(parsed.message !== undefined && { vikunjaMessage: parsed.message }),
        ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
        url: spec.template,
      },
    );
  }

  const text = await readCappedText(response);
  if (spec.expectJson === false) return { data: undefined, headers: response.headers };
  try {
    return { data: JSON.parse(text) as unknown, headers: response.headers };
  } catch (cause) {
    throw new VikunjaApiError(
      response.status,
      `Vikunja ${label} returned a non-JSON success body`,
      { url: spec.template, cause },
    );
  }
}

function expectArray<T>(data: unknown, label: string): T[] {
  if (data === null) return [];
  if (!Array.isArray(data)) throw new Error(`Vikunja ${label} did not return a JSON array`);
  return data as T[];
}

// The cast is the point: callers state the expected response shape.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function expectObject<T extends object>(data: unknown, label: string): T {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error(`Vikunja ${label} did not return a JSON object`);
  }
  return data as T;
}

export class VikunjaClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(opts: VikunjaClientOptions) {
    this.#baseUrl = opts.baseUrl;
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? fetch;
  }

  #call(spec: Omit<RequestSpec, 'token'>, signal: AbortSignal): Promise<RawResponse> {
    return send(this.#baseUrl, this.#fetch, { ...spec, token: this.#token }, signal);
  }

  /** Collects every page of a paginated list endpoint, bounded by MAX_PAGES. */
  async #listAll<T>(
    template: string,
    path: string,
    query: Query,
    signal: AbortSignal,
  ): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await this.#call(
        { method: 'GET', template, path, query: { ...query, page, per_page: PAGE_SIZE } },
        signal,
      );
      all.push(...expectArray<T>(res.data, `GET ${template}`));
      const totalPages = Number(res.headers.get('x-pagination-total-pages'));
      if (!Number.isFinite(totalPages) || page >= totalPages) break;
    }
    return all;
  }

  async listProjects(
    q: { includeArchived?: boolean },
    signal: AbortSignal,
  ): Promise<VikunjaProject[]> {
    return this.#listAll<VikunjaProject>(
      '/projects',
      '/projects',
      { is_archived: q.includeArchived === true },
      signal,
    );
  }

  async listTasks(
    q: {
      projectId?: number;
      filter?: string;
      search?: string;
      page?: number;
      perPage?: number;
      sortBy?: string[];
      orderBy?: ('asc' | 'desc')[];
    },
    signal: AbortSignal,
  ): Promise<VikunjaTask[]> {
    const query: Query = {
      s: q.search,
      filter: q.filter,
      sort_by: q.sortBy,
      order_by: q.orderBy,
      page: q.page,
      per_page: q.perPage,
      filter_timezone: q.filter === undefined ? undefined : 'UTC',
    };
    const projectId = q.projectId;
    const res = await this.#call(
      {
        method: 'GET',
        template: projectId !== undefined ? '/projects/{id}/tasks' : '/tasks',
        path:
          projectId !== undefined
            ? `/projects/${String(assertId('projectId', projectId))}/tasks`
            : '/tasks',
        query,
      },
      signal,
    );
    return expectArray<VikunjaTask>(res.data, 'GET tasks');
  }

  async getTask(id: number, signal: AbortSignal): Promise<VikunjaTask> {
    const res = await this.#call(
      { method: 'GET', template: '/tasks/{id}', path: `/tasks/${String(assertId('id', id))}` },
      signal,
    );
    return expectObject<VikunjaTask>(res.data, 'GET /tasks/{id}');
  }

  async createTask(
    projectId: number,
    task: VikunjaTaskWrite,
    signal: AbortSignal,
  ): Promise<VikunjaTask> {
    const res = await this.#call(
      {
        method: 'PUT',
        template: '/projects/{id}/tasks',
        path: `/projects/${String(assertId('projectId', projectId))}/tasks`,
        body: task,
      },
      signal,
    );
    return expectObject<VikunjaTask>(res.data, 'PUT /projects/{id}/tasks');
  }

  /** Vikunja overwrites every field on update: callers must send a full task. */
  async updateTask(id: number, task: VikunjaTaskWrite, signal: AbortSignal): Promise<VikunjaTask> {
    const res = await this.#call(
      {
        method: 'POST',
        template: '/tasks/{id}',
        path: `/tasks/${String(assertId('id', id))}`,
        body: task,
      },
      signal,
    );
    return expectObject<VikunjaTask>(res.data, 'POST /tasks/{id}');
  }

  async getUser(signal: AbortSignal): Promise<VikunjaUser> {
    const res = await this.#call({ method: 'GET', template: '/user', path: '/user' }, signal);
    return expectObject<VikunjaUser>(res.data, 'GET /user');
  }

  async createToken(
    req: { title: string; permissions: Record<string, string[]>; expiresAt: Date },
    signal: AbortSignal,
  ): Promise<{ id: number; token: string }> {
    const res = await this.#call(
      {
        method: 'PUT',
        template: '/tokens',
        path: '/tokens',
        body: {
          title: req.title,
          permissions: req.permissions,
          expires_at: req.expiresAt.toISOString(),
        },
      },
      signal,
    );
    const data = expectObject<Record<string, unknown>>(res.data, 'PUT /tokens');
    const { id, token } = data;
    if (typeof id !== 'number' || typeof token !== 'string' || token === '') {
      throw new Error('Vikunja PUT /tokens response is missing id or token');
    }
    return { id, token };
  }

  async listTokens(signal: AbortSignal): Promise<{ id: number; title: string }[]> {
    const tokens = await this.#listAll<Record<string, unknown>>('/tokens', '/tokens', {}, signal);
    return tokens.flatMap((t) =>
      typeof t['id'] === 'number' && typeof t['title'] === 'string'
        ? [{ id: t['id'], title: t['title'] }]
        : [],
    );
  }

  async deleteToken(id: number, signal: AbortSignal): Promise<void> {
    await this.#call(
      {
        method: 'DELETE',
        template: '/tokens/{id}',
        path: `/tokens/${String(assertId('id', id))}`,
        expectJson: false,
      },
      signal,
    );
  }

  async logout(signal: AbortSignal): Promise<void> {
    await this.#call(
      { method: 'POST', template: '/user/logout', path: '/user/logout', expectJson: false },
      signal,
    );
  }
}

/** GET /info (public). */
export async function getVikunjaInfo(
  baseUrl: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<VikunjaInfo> {
  const res = await send(
    baseUrl,
    fetchImpl,
    { method: 'GET', template: '/info', path: '/info' },
    signal,
  );
  return expectObject<VikunjaInfo>(res.data, 'GET /info');
}

/** POST /auth/openid/{provider}/callback: Vikunja exchanges the code itself. Returns the session JWT. */
export async function exchangeOidcCode(
  baseUrl: string,
  provider: string,
  args: { code: string; redirectUrl: string },
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await send(
    baseUrl,
    fetchImpl,
    {
      method: 'POST',
      template: '/auth/openid/{provider}/callback',
      path: `/auth/openid/${encodeURIComponent(provider)}/callback`,
      body: { code: args.code, redirect_url: args.redirectUrl },
    },
    signal,
  );
  const data = expectObject<Record<string, unknown>>(
    res.data,
    'POST /auth/openid/{provider}/callback',
  );
  const token = data['token'];
  if (typeof token !== 'string' || token === '') {
    throw new Error('Vikunja OIDC callback response is missing token');
  }
  return token;
}
