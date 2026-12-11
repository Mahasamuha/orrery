/**
 * Integration tests against a real Vikunja (token minting, least privilege, every tool).
 * Skipped unless ORRERY_IT_VIKUNJA_URL is set; run via infra/dev/run-integration.sh.
 */
import { randomBytes } from 'node:crypto';
import type { BackendCredential } from '@mahasamuha/orrery-kit';
import {
  FakeCredentialStore,
  createCapturingLogger,
  createTestClient,
} from '@mahasamuha/orrery-kit/testing';
import type { TestClient, ToolOutcome } from '@mahasamuha/orrery-kit/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOKEN_TITLE, VikunjaIdentityMismatchError, mintFromSession } from './link.js';
import type { VikunjaLinkSettings } from './link.js';
import { tasksModule } from './index.js';
import { VikunjaClient } from './vikunja/client.js';

// CI sets ORRERY_IT_REQUIRED so a misconfigured job fails instead of silently skipping.
if (process.env['ORRERY_IT_REQUIRED'] === '1' && !process.env['ORRERY_IT_VIKUNJA_URL']) {
  throw new Error('ORRERY_IT_REQUIRED is set but ORRERY_IT_VIKUNJA_URL is not');
}

const BASE_URL = (process.env['ORRERY_IT_VIKUNJA_URL'] ?? '').replace(/\/+$/, '');
const RUN = randomBytes(4).toString('hex');
const USERNAME = `it-${RUN}`;
const PASSWORD = randomBytes(16).toString('hex');
const TTL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUB = `it-${RUN}-sub`;
const TIMEOUT = 30_000;

const signal = (): AbortSignal => AbortSignal.timeout(TIMEOUT);

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${BASE_URL}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: signal(),
  });
}

async function register(): Promise<void> {
  const res = await post('/register', {
    username: USERNAME,
    password: PASSWORD,
    email: `${USERNAME}@example.test`,
  });
  if (!res.ok) throw new Error(`register failed with ${String(res.status)}`);
}

async function login(): Promise<string> {
  const res = await post('/login', { username: USERNAME, password: PASSWORD });
  if (!res.ok) throw new Error(`login failed with ${String(res.status)}`);
  return ((await res.json()) as { token: string }).token;
}

/** Raw GET with a bearer token; returns status and parsed body (if JSON). */
async function rawGet(
  path: string,
  token: string,
): Promise<{ status: number; body: Record<string, unknown> | unknown[] | null }> {
  const res = await fetch(`${BASE_URL}/api/v1${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: signal(),
  });
  const text = await res.text();
  let body: Record<string, unknown> | unknown[] | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown> | unknown[] | null;
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

/** Token titles currently on the user's account, read through a fresh session (then revoked). */
async function tokenTitles(): Promise<string[]> {
  const jwt = await login();
  const session = new VikunjaClient({ baseUrl: BASE_URL, token: jwt });
  try {
    return (await session.listTokens(signal())).map((t) => t.title);
  } finally {
    await session.logout(signal());
  }
}

function settingsFor(extra: Partial<VikunjaLinkSettings> = {}): VikunjaLinkSettings {
  return { baseUrl: BASE_URL, provider: 'unused', tokenTtlDays: TTL_DAYS, ...extra };
}

interface TaskView {
  id: number;
  title: string;
  description: string | null;
  done: boolean;
  done_at: string | null;
  due_date: string | null;
  priority: number;
  project_id: number;
}

// The cast is the point: callers state the expected result shape.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
function structured<T>(outcome: ToolOutcome): T {
  if (outcome.kind !== 'result' || outcome.isError) {
    throw new Error(`tool call failed: ${JSON.stringify(outcome)}`);
  }
  return outcome.structuredContent as T;
}

describe.skipIf(!process.env['ORRERY_IT_VIKUNJA_URL'])('Vikunja integration', () => {
  const logs = createCapturingLogger();
  /** Every secret that must never reach a log line. */
  const secrets: string[] = [];

  beforeAll(async () => {
    await register();
  }, TIMEOUT);

  describe('minting', () => {
    let credential: BackendCredential;
    let mintJwt: string;
    const before = Date.now();

    beforeAll(async () => {
      mintJwt = await login();
      secrets.push(mintJwt);
      const session = new VikunjaClient({ baseUrl: BASE_URL, token: mintJwt });
      const perms = { tasks: ['read_all'] };
      const expiresAt = new Date(Date.now() + DAY_MS);
      await session.createToken({ title: TOKEN_TITLE, permissions: perms, expiresAt }, signal());
      await session.createToken({ title: 'Other', permissions: perms, expiresAt }, signal());
      expect(await session.listTokens(signal())).toHaveLength(2);

      credential = await mintFromSession(settingsFor(), {
        jwt: mintJwt,
        claims: {},
        log: logs.logger,
        signal: signal(),
      });
      secrets.push(credential.secret);
    }, TIMEOUT);

    it('returns a working credential with the configured expiry', async () => {
      const res = await rawGet('/projects', credential.secret);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);

      const expected = before + TTL_DAYS * DAY_MS;
      const actual = credential.expiresAt?.getTime() ?? 0;
      expect(Math.abs(actual - expected)).toBeLessThan(60_000);
      expect(credential.metadata).toMatchObject({ tokenId: expect.any(Number) as number });
    });

    it('deletes stale Orrery tokens and keeps unrelated ones', async () => {
      const titles = await tokenTitles();
      expect(titles.filter((t) => t === TOKEN_TITLE)).toHaveLength(1);
      expect(titles).toContain('Other');
    });

    it('revokes the session JWT it minted from', async () => {
      const res = await rawGet('/user', mintJwt);
      expect(res.status).toBe(401);
    });

    it('mints a token that cannot call routes outside its permissions', async () => {
      for (const path of ['/tokens', '/labels']) {
        const res = await rawGet(path, credential.secret);
        expect(res.status, path).toBe(401);
        expect((res.body as Record<string, unknown>)['code'], path).toBe(11);
      }
    });
  });

  describe('identity binding', () => {
    it(
      'rejects an account without a link and mints nothing',
      async () => {
        const jwt = await login();
        secrets.push(jwt);
        const tokensBefore = await tokenTitles();

        const err: unknown = await mintFromSession(
          settingsFor({ identity: { claim: 'mahasamuha_uid', linkKey: 'orrery' } }),
          { jwt, claims: { mahasamuha_uid: 'x' }, log: logs.logger, signal: signal() },
        ).then(
          () => undefined,
          (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(VikunjaIdentityMismatchError);
        expect((err as VikunjaIdentityMismatchError).reason).toBe('link_missing');
        expect(await tokenTitles()).toEqual(tokensBefore);
        expect((await rawGet('/user', jwt)).status).toBe(401);
      },
      TIMEOUT,
    );
  });

  describe('tools end to end', () => {
    const credentials = new FakeCredentialStore();
    // Built in beforeAll: createTestClient runs configure, which fails without a URL, and
    // describe bodies run at collection even when the suite is skipped.
    let client: TestClient;
    let projectId: number;
    let dueIso: string;
    let dueTask: TaskView;
    let plainTask: TaskView;
    const word = `zq${RUN}`;

    async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      return structured<T>(await client.callTool(name, args));
    }

    beforeAll(async () => {
      client = createTestClient(tasksModule, {
        settings: { VIKUNJA_URL: BASE_URL, VIKUNJA_OIDC_PROVIDER: 'unused' },
        credentials,
        user: { sub: SUB },
        logger: logs.logger,
      });
      const jwt = await login();
      secrets.push(jwt);
      const credential = await mintFromSession(settingsFor(), {
        jwt,
        claims: {},
        log: logs.logger,
        signal: signal(),
      });
      secrets.push(credential.secret);
      credentials.seed(SUB, credential);
    }, TIMEOUT);

    afterAll(async () => {
      await client.close();
    });

    it('lists the default Inbox project', async () => {
      const { projects } = await call<{ projects: { id: number; title: string }[] }>(
        'list_projects',
      );
      const inbox = projects.find((p) => p.title === 'Inbox');
      expect(inbox).toBeDefined();
      projectId = inbox?.id ?? 0;
      expect(projectId).toBeGreaterThan(0);
    });

    it('creates tasks with and without a due date', async () => {
      dueIso = new Date(Math.floor((Date.now() + 2 * DAY_MS) / 1000) * 1000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      ({ task: dueTask } = await call<{ task: TaskView }>('create_task', {
        project_id: projectId,
        title: `due ${word}`,
        description: '<p>keep me</p>',
        due_date: dueIso,
        priority: 3,
      }));
      expect(dueTask).toMatchObject({
        title: `due ${word}`,
        priority: 3,
        project_id: projectId,
        done: false,
        due_date: dueIso,
      });

      ({ task: plainTask } = await call<{ task: TaskView }>('create_task', {
        project_id: projectId,
        title: `plain ${word}`,
      }));
      expect(plainTask.due_date).toBeNull();
    });

    it('gets a task', async () => {
      const { task } = await call<{ task: TaskView }>('get_task', { id: dueTask.id });
      expect(task).toMatchObject({ id: dueTask.id, title: `due ${word}`, priority: 3 });
      expect(task.description).toContain('keep me');
    });

    it('filters list_tasks by project_id, done and search', async () => {
      const byProject = await call<{ tasks: TaskView[] }>('list_tasks', { project_id: projectId });
      expect(byProject.tasks.map((t) => t.id)).toEqual(
        expect.arrayContaining([dueTask.id, plainTask.id]),
      );

      const open = await call<{ tasks: TaskView[] }>('list_tasks', { done: false });
      expect(open.tasks.map((t) => t.id)).toEqual(
        expect.arrayContaining([dueTask.id, plainTask.id]),
      );
      expect(open.tasks.every((t) => !t.done)).toBe(true);

      const found = await call<{ tasks: TaskView[] }>('list_tasks', { search: word });
      expect(found.tasks.map((t) => t.id).sort()).toEqual([dueTask.id, plainTask.id].sort());
      const none = await call<{ tasks: TaskView[] }>('list_tasks', { search: `nomatch${RUN}` });
      expect(none.tasks).toEqual([]);
    });

    it('filters list_tasks by due_before / due_after and excludes tasks with no due date', async () => {
      const due = new Date(dueIso).getTime();
      const before = new Date(due + DAY_MS).toISOString();
      const after = new Date(due - DAY_MS).toISOString();

      const bracket = await call<{ tasks: TaskView[] }>('list_tasks', {
        due_before: before,
        due_after: after,
      });
      const ids = bracket.tasks.map((t) => t.id);
      expect(ids).toContain(dueTask.id);
      expect(ids).not.toContain(plainTask.id);

      const earlier = await call<{ tasks: TaskView[] }>('list_tasks', {
        due_before: after,
      });
      expect(earlier.tasks.map((t) => t.id)).not.toContain(dueTask.id);
      expect(earlier.tasks.map((t) => t.id)).not.toContain(plainTask.id);

      const later = await call<{ tasks: TaskView[] }>('list_tasks', { due_after: before });
      expect(later.tasks.map((t) => t.id)).not.toContain(dueTask.id);
      expect(later.tasks.map((t) => t.id)).not.toContain(plainTask.id);
    });

    it('honours limit and reports truncation', async () => {
      const one = await call<{ tasks: TaskView[]; truncated: boolean }>('list_tasks', {
        search: word,
        limit: 1,
      });
      expect(one.tasks).toHaveLength(1);
      expect(one.truncated).toBe(true);

      const all = await call<{ tasks: TaskView[]; truncated: boolean }>('list_tasks', {
        search: word,
        limit: 10,
      });
      expect(all.tasks).toHaveLength(2);
      expect(all.truncated).toBe(false);
    });

    it('update_task changes only the given fields', async () => {
      const { task } = await call<{ task: TaskView }>('update_task', {
        id: dueTask.id,
        title: `renamed ${word}`,
      });
      expect(task.title).toBe(`renamed ${word}`);
      expect(task.priority).toBe(3);
      expect(task.due_date).toBe(dueIso);
      expect(task.description).toContain('keep me');

      const fetched = await call<{ task: TaskView }>('get_task', { id: dueTask.id });
      expect(fetched.task).toMatchObject({ priority: 3, due_date: dueIso });
      expect(fetched.task.description).toContain('keep me');
    });

    it('update_task with due_date null clears the due date', async () => {
      const { task } = await call<{ task: TaskView }>('update_task', {
        id: dueTask.id,
        due_date: null,
      });
      expect(task.due_date).toBeNull();
      const fetched = await call<{ task: TaskView }>('get_task', { id: dueTask.id });
      expect(fetched.task.due_date).toBeNull();
      expect(fetched.task.priority).toBe(3);
    });

    it('complete_task completes and reopens', async () => {
      const done = await call<{ task: TaskView }>('complete_task', { id: plainTask.id });
      expect(done.task.done).toBe(true);
      expect(done.task.done_at).not.toBeNull();
      expect((await call<{ task: TaskView }>('get_task', { id: plainTask.id })).task.done).toBe(
        true,
      );

      const reopened = await call<{ task: TaskView }>('complete_task', {
        id: plainTask.id,
        done: false,
      });
      expect(reopened.task.done).toBe(false);
      expect(reopened.task.done_at).toBeNull();
    });

    it('reports a missing task without leaking internals', async () => {
      const outcome = await client.callTool('get_task', { id: 999_999_999 });
      expect(outcome.kind).toBe('result');
      if (outcome.kind !== 'result') return;
      expect(outcome.isError).toBe(true);
      expect(outcome.text.toLowerCase()).toContain('not found');
      expect(outcome.text).not.toContain(BASE_URL);
      expect(outcome.text).not.toContain('/api/');
      expect(outcome.text).not.toContain('Vikunja code');
      expect(outcome.text).not.toMatch(/https?:\/\//);
    });
  });

  describe('logging', () => {
    it('never contains the minted token or a session JWT', () => {
      const dump = logs.dump();
      expect(secrets.length).toBeGreaterThan(0);
      for (const secret of secrets) {
        expect(secret.length).toBeGreaterThan(20);
        expect(dump).not.toContain(secret);
      }
    });
  });
});
