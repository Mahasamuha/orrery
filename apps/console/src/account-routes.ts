/** The account page: list modules with link status, and unlink. Mounted behind session middleware. */
import express from 'express';
import type { Request, Response } from 'express';
import { consumeFlash } from './auth-routes.js';
import { constantTimeEqual } from './compare.js';
import type { DirectoryEntry, ModuleDirectory, ModuleEntry } from './directory.js';
import { createModuleClient } from './module-client.js';
import type { CardState, UnlinkOutcome } from './module-client.js';
import type { ConsoleContext, Session } from './types.js';
import { accountBody } from './views/account.js';
import { renderPage } from './views/layout.js';

const LOGIN_REDIRECT = '/login?return=/';

function sessionOf(res: Response): Session {
  return res.locals['session'] as Session;
}

function isModule(entry: DirectoryEntry | undefined): entry is ModuleEntry {
  return entry !== undefined && !('error' in entry);
}

const REASONS: Record<string, string> = {
  not_set_up: 'it is not set up for the console yet',
  misconfigured: "it doesn't accept the console",
  no_account_api: "it doesn't offer account management",
  unavailable: 'it is unavailable right now',
};

function flashFor(name: string, outcome: UnlinkOutcome): string {
  switch (outcome.kind) {
    case 'unlinked':
      return outcome.backend === 'failed' || outcome.backend === 'skipped'
        ? `Unlinked from ${name}. The backend could not revoke the old access; delete the token at the service to cut it off.`
        : `Unlinked from ${name}.`;
    case 'relinked':
      return `You linked ${name} again while it was being removed; the new link is kept.`;
    case 'not_linked':
      return `${name} was not linked.`;
    case 'consent_required':
    case 'reauth':
      return '';
    default:
      return `Could not unlink from ${name}: ${REASONS[outcome.kind] ?? 'it is unavailable right now'}.`;
  }
}

export function accountRouter(ctx: ConsoleContext, directory: ModuleDirectory): express.Router {
  const router = express.Router();
  const client = createModuleClient(ctx);

  router.get('/', async (_req: Request, res: Response) => {
    const session = sessionOf(res);
    const entries = await directory.list();
    const settled = await Promise.allSettled(
      entries.map((entry): Promise<CardState | undefined> =>
        isModule(entry) ? client.linkStatus(session, entry) : Promise.resolve(undefined),
      ),
    );
    const cards = entries.map((entry, i) => {
      const r = settled[i];
      let state: CardState | undefined;
      if (r?.status === 'fulfilled') state = r.value;
      else if (isModule(entry)) {
        ctx.log.error({ module: entry.name, err: String(r?.reason) }, 'card failed');
        state = { kind: 'unavailable' };
      }
      return { entry, state };
    });
    if (cards.some((c) => c.state?.kind === 'reauth')) {
      res.redirect(303, LOGIN_REDIRECT);
      return;
    }
    const flash = consumeFlash(session);
    res.type('html').send(
      renderPage({
        title: 'Your linked accounts',
        body: accountBody({ cards, csrfToken: session.csrfToken, flash }),
        signedIn: { csrfToken: session.csrfToken },
      }),
    );
  });

  router.post(
    '/modules/:name/unlink',
    express.urlencoded({ extended: false, limit: '2kb' }),
    async (req: Request, res: Response) => {
      const session = sessionOf(res);
      const body = req.body as Record<string, unknown> | undefined;
      const csrf = body?.['csrf'];
      if (typeof csrf !== 'string' || !constantTimeEqual(csrf, session.csrfToken)) {
        res.status(403).type('text').send('Forbidden');
        return;
      }
      const entry = await directory.get(String(req.params['name']));
      if (!isModule(entry) || entry.accountEndpoint === undefined) {
        res.status(404).type('text').send('Not found');
        return;
      }
      const outcome = await client.unlink(session, entry);
      ctx.log.info({ module: entry.name, outcome: outcome.kind }, 'unlink');
      if (outcome.kind === 'consent_required' || outcome.kind === 'reauth') {
        res.redirect(303, LOGIN_REDIRECT);
        return;
      }
      session.flash = flashFor(entry.displayName, outcome);
      res.redirect(303, '/');
    },
  );

  return router;
}
