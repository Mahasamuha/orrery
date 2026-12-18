/** Body HTML of the account page: one card per module. Every interpolated value is escaped. */
import { escapeHtml } from '@mahasamuha/orrery-kit';
import type { DirectoryEntry } from '../directory.js';
import type { CardState } from '../module-client.js';

export interface AccountCard {
  readonly entry: DirectoryEntry;
  readonly state: CardState | undefined;
}

function formatDate(iso: string): string | undefined {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(0, 10);
}

function p(text: string): string {
  return `<p class="status">${escapeHtml(text)}</p>`;
}

function stateHtml(name: string, state: CardState, csrfToken: string): string {
  switch (state.kind) {
    case 'linked': {
      const parts = [`<p class="status">${escapeHtml(state.label)}</p>`];
      const date = state.expiresAt === undefined ? undefined : formatDate(state.expiresAt);
      if (date !== undefined) parts.push(p(`Expires ${date}`));
      if (!state.backendRevocable) {
        parts.push(
          p(
            'Unlinking here stops Orrery using it. To cut access immediately, also delete the token at the service.',
          ),
        );
      }
      if (!state.readable) parts.push(p("The stored link can't be read; unlinking removes it."));
      parts.push(
        `<div class="actions"><form method="post" action="/modules/${encodeURIComponent(name)}/unlink">` +
          `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">` +
          `<button type="submit" class="maha-focus maha-button">Unlink</button></form></div>`,
      );
      return parts.join('\n');
    }
    case 'not_linked':
      return p('Not linked.') + p('Linking happens from your assistant, not here.');
    case 'consent_required':
      return (
        p('Grant the console access to this module.') +
        '<div class="actions"><a class="maha-focus maha-button" href="/login?return=/">Grant access</a></div>'
      );
    case 'reauth':
      return (
        p('Your session needs to be renewed.') +
        '<div class="actions"><a class="maha-focus maha-button" href="/login?return=/">Sign in again</a></div>'
      );
    case 'not_set_up':
      return p('Not set up for the console yet (an operator needs to add an exchange policy).');
    case 'misconfigured':
      return p("This module doesn't accept the console (check ORRERY_CONSOLE_URL on its workers).");
    case 'no_account_api':
      return p("This module doesn't offer account management.");
    case 'unavailable':
      return p('Unavailable right now.');
  }
}

export function accountBody(opts: {
  cards: AccountCard[];
  csrfToken: string;
  flash: string | undefined;
}): string {
  const flash =
    opts.flash === undefined
      ? ''
      : `<p class="flash" role="status">${escapeHtml(opts.flash)}</p>\n`;
  if (opts.cards.length === 0) return `${flash}<p>No modules are registered.</p>`;
  const cards = opts.cards.map(({ entry, state }) => {
    if ('error' in entry) {
      return `<section class="card"><h2>${escapeHtml(entry.name)}</h2>${p('Unavailable right now.')}</section>`;
    }
    const inner =
      state === undefined
        ? p('Unavailable right now.')
        : stateHtml(entry.name, state, opts.csrfToken);
    return `<section class="card"><h2>${escapeHtml(entry.displayName)}</h2>\n${inner}</section>`;
  });
  return `${flash}<div class="cards">\n${cards.join('\n')}\n</div>`;
}
