/* eslint-disable @typescript-eslint/require-await -- fakes mimic async APIs */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { Logger } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountRouter } from './account-routes.js';
import type { DirectoryEntry, ModuleDirectory } from './directory.js';
import { ReauthRequired } from './types.js';
import type { ConsoleContext, Session } from './types.js';

const mod = (name: string): DirectoryEntry => ({
  name,
  displayName: name === 'tasks' ? 'Tasks' : 'Notes',
  resource: `https://${name}.example.com/mcp`,
  accountEndpoint: `https://${name}.example.com/account/link`,
});

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

interface Opts {
  entries?: DirectoryEntry[];
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  fresh?: () => Promise<string>;
}

async function start(opts: Opts = {}) {
  const entries = opts.entries ?? [mod('tasks')];
  const session = {
    id: 's1',
    sub: 'u',
    csrfToken: 'csrf-token-1',
    createdAt: 0,
    lastSeenAt: 0,
    accessToken: 'a',
    accessExpiresAt: 0,
    refreshToken: undefined,
    flash: undefined,
  } as Session;
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
  const fetchFn = vi.fn(
    opts.fetchImpl ??
      (async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith('/revoke') ? { revoked: true, backend: 'revoked' } : { linked: false },
          ),
        )),
  );
  const ctx = {
    oauth: { exchangeToken: async () => ({ accessToken: 't', expiresIn: 300 }) },
    subjectTokens: { fresh: opts.fresh ?? (async () => 'subj') },
    log,
    fetch: fetchFn as unknown as typeof fetch,
    publicUrl: 'https://console.example.com',
  } as unknown as ConsoleContext;
  const directory: ModuleDirectory = {
    list: async () => entries,
    get: async (name) => entries.find((e) => e.name === name),
  };
  const app = express();
  app.use((_req, res, next) => {
    res.locals['session'] = session;
    next();
  });
  app.use(accountRouter(ctx, directory));
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => {
      r();
    });
  });
  const base = `http://127.0.0.1:${String((server?.address() as AddressInfo).port)}`;
  const post = (path: string, body: Record<string, string>) =>
    fetch(base + path, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  return { base, session, post, fetchFn };
}

describe('GET /', () => {
  it('renders cards and shows then clears the flash', async () => {
    const { base, session } = await start({ entries: [mod('tasks'), mod('notes')] });
    session.flash = 'Unlinked from <Tasks>.';
    const html = await (await fetch(base + '/')).text();
    expect(html).toContain('Tasks');
    expect(html).toContain('Notes');
    expect(html).toContain('Unlinked from &lt;Tasks&gt;.');
    expect(session.flash).toBeUndefined();
    expect(await (await fetch(base + '/')).text()).not.toContain('Unlinked from');
  });

  it('one failing module does not blank the page', async () => {
    const { base } = await start({
      entries: [mod('tasks'), mod('notes')],
      fetchImpl: async (url) => {
        if (url.includes('tasks')) throw new TypeError('down');
        return new Response(
          JSON.stringify({ linked: true, label: 'My notes', backendRevocable: true }),
        );
      },
    });
    const res = await fetch(base + '/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Unavailable right now.');
    expect(html).toContain('My notes');
  });

  it('redirects to login when any card needs reauth', async () => {
    const { base } = await start({
      fresh: async () => {
        throw new ReauthRequired();
      },
    });
    const res = await fetch(base + '/', { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?return=/');
  });

  it('renders directory errors', async () => {
    const { base } = await start({ entries: [{ name: 'dead', error: 'unreachable' }] });
    expect(await (await fetch(base + '/')).text()).toContain('dead');
  });
});

describe('POST /modules/:name/unlink', () => {
  it('rejects a wrong or missing csrf token with 403 and does not call the module', async () => {
    const { post, fetchFn } = await start();
    expect((await post('/modules/tasks/unlink', { csrf: 'nope' })).status).toBe(403);
    expect((await post('/modules/tasks/unlink', {})).status).toBe(403);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('404 for unknown modules, broken entries and modules without an account API', async () => {
    const { post } = await start({
      entries: [
        { name: 'dead', error: 'invalid_metadata' },
        { ...(mod('notes') as object), accountEndpoint: undefined } as DirectoryEntry,
      ],
    });
    for (const n of ['nope', 'dead', 'notes']) {
      expect((await post(`/modules/${n}/unlink`, { csrf: 'csrf-token-1' })).status).toBe(404);
    }
  });

  it('unlinks, sets the flash and redirects to /', async () => {
    const { post, session, fetchFn } = await start();
    const res = await post('/modules/tasks/unlink', { csrf: 'csrf-token-1' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/');
    expect(session.flash).toBe('Unlinked from Tasks.');
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://tasks.example.com/account/link/revoke');
  });

  it('flashes the backend failure, relinked and error cases', async () => {
    const bodies = [
      { revoked: true, backend: 'failed' },
      { revoked: false, backend: 'revoked', relinked: true },
    ];
    const { post, session } = await start({
      fetchImpl: async () => new Response(JSON.stringify(bodies.shift())),
    });
    await post('/modules/tasks/unlink', { csrf: 'csrf-token-1' });
    expect(session.flash).toContain('could not revoke');
    await post('/modules/tasks/unlink', { csrf: 'csrf-token-1' });
    expect(session.flash).toContain('the new link is kept');

    const failing = await start({ fetchImpl: async () => new Response('', { status: 500 }) });
    await failing.post('/modules/tasks/unlink', { csrf: 'csrf-token-1' });
    expect(failing.session.flash).toBe('Could not unlink from Tasks: it is unavailable right now.');
  });

  it('sends the user to login when consent or sign-in is needed', async () => {
    const { post, session } = await start({
      fresh: async () => {
        throw new ReauthRequired();
      },
    });
    const res = await post('/modules/tasks/unlink', { csrf: 'csrf-token-1' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?return=/');
    expect(session.flash).toBeUndefined();
  });
});
