/** Assembles the console's Express app. */
import { randomBytes } from 'node:crypto';
import type { Verifier } from '@mahasamuha/asterism-verify';
import type { AsterismOAuthClient, PublicSigningJwk } from '@mahasamuha/orrery-kit';
import express from 'express';
import type { Logger } from 'pino';
import { accountRouter } from './account-routes.js';
import { authRouter, cookieNames, requireSession } from './auth-routes.js';
import type { ConsoleConfig } from './config.js';
import type { ModuleDirectory } from './directory.js';
import { checkOrigin, securityHeaders } from './security.js';
import type { SessionStore } from './sessions.js';
import type { SubjectTokens } from './types.js';
import { messagePage } from './views/layout.js';

export interface ConsoleAppDeps {
  readonly config: ConsoleConfig;
  readonly oauth: AsterismOAuthClient;
  readonly sessions: SessionStore;
  readonly subjectTokens: SubjectTokens;
  readonly verifier: Verifier;
  readonly publicJwk: PublicSigningJwk;
  readonly directory: ModuleDirectory;
  readonly fetch: typeof fetch;
  readonly log: Logger;
  readonly now?: () => number;
}

export function createConsoleApp(deps: ConsoleAppDeps): express.Express {
  const { config, log } = deps;
  const app = express();
  app.disable('x-powered-by');
  // Exactly one proxy hop (Nginx Proxy Manager) sits in front, so req.protocol and req.ip come
  // from its X-Forwarded-* headers and nothing further out can spoof them.
  app.set('trust proxy', 1);

  app.use(securityHeaders(config.publicUrl));
  app.use(checkOrigin(config.publicUrl));
  app.use(
    authRouter({
      config,
      oauth: deps.oauth,
      sessions: deps.sessions,
      verifier: deps.verifier,
      publicJwk: deps.publicJwk,
      log,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    }),
  );

  app.use(requireSession(deps.sessions, cookieNames(config.publicUrl).session));
  app.use(
    accountRouter(
      {
        oauth: deps.oauth,
        subjectTokens: deps.subjectTokens,
        log,
        fetch: deps.fetch,
        publicUrl: config.publicUrl,
      },
      deps.directory,
    ),
  );

  app.use((_req, res) => {
    res
      .status(404)
      .type('html')
      .send(messagePage('Not found', 'There is nothing at this address.'));
  });

  // Four parameters: Express recognises an error handler by arity.
  app.use(
    (err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const ref = randomBytes(4).toString('hex');
      log.error({ err, ref, path: req.path }, 'console request failed');
      res
        .status(500)
        .type('html')
        .send(
          messagePage('Something went wrong', `Something went wrong on our side. (ref ${ref})`),
        );
    },
  );

  return app;
}
