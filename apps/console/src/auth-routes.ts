/**
 * Sign-in side of the console: its OAuth client documents, the authorization-code + PKCE round
 * trip with Asterism, sessions and sign-out. Browsers only ever hold an opaque session cookie;
 * tokens stay server-side.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Verifier } from '@mahasamuha/asterism-verify';
import {
  consoleClientId,
  type AsterismOAuthClient,
  type PublicSigningJwk,
} from '@mahasamuha/orrery-kit';
import express from 'express';
import type { Logger } from 'pino';
import { constantTimeEqual } from './compare.js';
import type { ConsoleConfig } from './config.js';
import type { SessionStore } from './sessions.js';
import type { Session } from './types.js';
import { messagePage, renderPage } from './views/layout.js';

/** The console's own sign-in scope, declared in its protected-resource metadata. */
export const CONSOLE_SCOPE = 'console';
const CONSOLE_SCOPE_DESCRIPTION =
  'Sign in to the Orrery console to see and remove your module links';

const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FLOWS = 1000;
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

export interface AuthRouterDeps {
  readonly config: Pick<ConsoleConfig, 'publicUrl' | 'issuer'>;
  readonly oauth: AsterismOAuthClient;
  readonly sessions: SessionStore;
  /** Verifies access tokens with audience = the console origin. */
  readonly verifier: Verifier;
  readonly publicJwk: PublicSigningJwk;
  readonly log: Logger;
  readonly now?: () => number;
}

interface PendingFlow {
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly createdAt: number;
}

/**
 * Cookie names. `__Host-` makes browsers insist on Secure, Path=/ and no Domain, so a sibling
 * subdomain cannot plant the cookie. Browsers treat http://localhost as a secure context for
 * cookies in some cases but not reliably, so local development over loopback http drops both the
 * prefix and the Secure attribute.
 */
export function cookieNames(publicUrl: string): { session: string; flow: string; secure: boolean } {
  const secure = new URL(publicUrl).protocol === 'https:';
  const prefix = secure ? '__Host-' : '';
  return {
    session: `${prefix}orrery-console`,
    flow: `${prefix}orrery-console-flow`,
    secure,
  };
}

/** The value of cookie `name`; undefined when absent or sent more than once. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  const found: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) found.push(part.slice(eq + 1).trim());
  }
  const [value] = found;
  return found.length === 1 && value !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ? value
    : undefined;
}

function setCookie(
  names: { secure: boolean },
  name: string,
  value: string,
  maxAgeSeconds?: number,
): string {
  return (
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax` +
    (names.secure ? '; Secure' : '') +
    (maxAgeSeconds === undefined ? '' : `; Max-Age=${String(maxAgeSeconds)}`)
  );
}

/** Only a same-site absolute path survives: no scheme, no `//`, no backslash, no control chars. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/';
  // eslint-disable-next-line no-control-regex
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) {
    return '/';
  }
  return value;
}

// PKCE helpers are not exported by the kit (link/pkce.ts is internal), so they live here.
const randomToken = (): string => randomBytes(32).toString('base64url');
const challengeFor = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

/** One-shot message for the next page view. */
export function consumeFlash(session: Session): string | undefined {
  const flash = session.flash;
  session.flash = undefined;
  return flash;
}

/**
 * Loads the session named by the cookie into `res.locals['session']`. No session: GET/HEAD go to
 * /login and come back; anything else gets a 401 page (a form POST from a dead session should not
 * silently start an OAuth round trip).
 */
export function requireSession(sessions: SessionStore, cookieName: string): express.RequestHandler {
  return (req, res, next) => {
    const id = readCookie(req.headers.cookie, cookieName);
    const session = id === undefined ? undefined : sessions.get(id);
    if (session !== undefined) {
      res.locals['session'] = session;
      next();
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.redirect(303, `/login?return=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    res
      .status(401)
      .type('html')
      .send(messagePage('Sign in required', 'Your session has ended. Sign in again.'));
  };
}

export function authRouter(deps: AuthRouterDeps): express.Router {
  const { config, oauth, sessions, verifier, log } = deps;
  const now = deps.now ?? Date.now;
  const origin = new URL(config.publicUrl).origin;
  const redirectUri = `${origin}/callback`;
  const names = cookieNames(origin);
  const flows = new Map<string, PendingFlow>();
  const router = express.Router();

  const fail = (res: express.Response, text: string): void => {
    res.append('Set-Cookie', setCookie(names, names.flow, '', 0));
    res.status(400).type('html').send(messagePage('Sign-in failed', text));
  };

  router.get('/health', (_req, res) => {
    res.type('text/plain').send('ok');
  });

  router.get('/client.json', (_req, res) => {
    res.json({
      client_id: consoleClientId(origin),
      client_name: 'Orrery console',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token', TOKEN_EXCHANGE_GRANT],
      response_types: ['code'],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: `${origin}/jwks.json`,
    });
  });

  router.get('/jwks.json', (_req, res) => {
    res.json({ keys: [deps.publicJwk] });
  });

  router.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: origin,
      authorization_servers: [config.issuer],
      // Asterism requires every resource to declare a scope, and offline_access doesn't count
      // (it is reserved), so the console declares its own sign-in scope.
      scopes_supported: [CONSOLE_SCOPE, 'offline_access'],
      asterism_scopes: [{ name: CONSOLE_SCOPE, description: CONSOLE_SCOPE_DESCRIPTION }],
      resource_name: 'Orrery console',
      bearer_methods_supported: ['header'],
    });
  });

  router.get('/login', async (req, res) => {
    const t = now();
    for (const [state, flow] of flows) if (t - flow.createdAt > FLOW_TTL_MS) flows.delete(state);
    while (flows.size >= MAX_PENDING_FLOWS) {
      const oldest = flows.keys().next().value;
      if (oldest === undefined) break;
      flows.delete(oldest);
    }
    const state = randomToken();
    const codeVerifier = randomToken();
    flows.set(state, { codeVerifier, returnTo: safeReturnTo(req.query['return']), createdAt: t });
    const url = await oauth.authorizeUrl({
      redirectUri,
      resource: origin,
      scope: `${CONSOLE_SCOPE} offline_access`,
      state,
      codeChallenge: challengeFor(codeVerifier),
    });
    res.append('Set-Cookie', setCookie(names, names.flow, state, FLOW_TTL_MS / 1000));
    res.redirect(303, url);
  });

  router.get('/callback', async (req, res) => {
    const stateParam = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const cookieState = readCookie(req.headers.cookie, names.flow);
    // Consume the flow whatever happens: a state is single-use.
    const flow = stateParam === undefined ? undefined : flows.get(stateParam);
    if (stateParam !== undefined) flows.delete(stateParam);
    if (
      flow === undefined ||
      stateParam === undefined ||
      cookieState === undefined ||
      !constantTimeEqual(cookieState, stateParam) ||
      now() - flow.createdAt > FLOW_TTL_MS
    ) {
      log.warn({ reason: 'flow_mismatch' }, 'console sign-in callback rejected');
      fail(res, 'This sign-in link is invalid or has expired. Start again.');
      return;
    }

    const errorParam = req.query['error'];
    if (typeof errorParam === 'string') {
      log.info({ errorCode: errorParam.slice(0, 64) }, 'console sign-in refused by Asterism');
      fail(res, `Sign-in was not completed (${errorParam.slice(0, 64)}).`);
      return;
    }
    const code = req.query['code'];
    if (typeof code !== 'string' || code === '') {
      fail(res, 'Sign-in did not return an authorization code. Start again.');
      return;
    }

    let tokens;
    let subject;
    try {
      tokens = await oauth.exchangeCode({
        redirectUri,
        resource: origin,
        code,
        codeVerifier: flow.codeVerifier,
      });
      subject = (await verifier.verify(tokens.accessToken)).subject;
    } catch (err) {
      log.warn(
        { reason: 'exchange_failed', errorName: err instanceof Error ? err.name : 'unknown' },
        'console sign-in could not be completed',
      );
      fail(res, 'Sign-in could not be completed. Start again.');
      return;
    }

    // A browser signing in again replaces its previous session rather than leaving it in memory.
    const previous = readCookie(req.headers.cookie, names.session);
    if (previous !== undefined) sessions.destroy(previous);
    const session = sessions.create({
      sub: subject,
      accessToken: tokens.accessToken,
      accessExpiresAt: now() + tokens.expiresIn * 1000,
      refreshToken: tokens.refreshToken,
    });
    log.info({ sessionSub: subject }, 'console sign-in complete');
    res.append('Set-Cookie', setCookie(names, names.flow, '', 0));
    // A session cookie (no Max-Age): the server enforces the idle and absolute limits itself, and
    // a browser that keeps the cookie past them only presents an id the store no longer knows.
    res.append('Set-Cookie', setCookie(names, names.session, session.id));
    res.redirect(303, flow.returnTo);
  });

  router.post('/logout', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const id = readCookie(req.headers.cookie, names.session);
    const session = id === undefined ? undefined : sessions.get(id);
    if (session === undefined) {
      res.redirect(303, '/signed-out');
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const csrf = body?.['csrf'];
    if (typeof csrf !== 'string' || !constantTimeEqual(csrf, session.csrfToken)) {
      res
        .status(403)
        .type('html')
        .send(
          messagePage(
            'Request refused',
            'The request could not be verified. Go back and try again.',
          ),
        );
      return;
    }
    sessions.destroy(session.id);
    res.append('Set-Cookie', setCookie(names, names.session, '', 0));
    res.redirect(303, '/signed-out');
  });

  router.get('/signed-out', (_req, res) => {
    res.type('html').send(
      renderPage({
        title: 'Signed out',
        body: '<p>You have been signed out.</p>\n<p><a href="/login">Sign in</a></p>',
      }),
    );
  });

  return router;
}
