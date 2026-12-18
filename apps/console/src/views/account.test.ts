import { describe, expect, it } from 'vitest';
import type { ModuleEntry } from '../directory.js';
import type { CardState } from '../module-client.js';
import { accountBody } from './account.js';

const entry = (name = 'tasks', displayName = 'Tasks'): ModuleEntry => ({
  name,
  displayName,
  resource: `https://${name}.example.com/mcp`,
  accountEndpoint: `https://${name}.example.com/account/link`,
});

const render = (state: CardState | undefined, e: ModuleEntry = entry(), flash?: string): string =>
  accountBody({ cards: [{ entry: e, state }], csrfToken: 'csrf-1', flash });

describe('accountBody', () => {
  it('renders linked with an unlink form carrying the csrf token', () => {
    const html = render({
      kind: 'linked',
      label: 'Acct',
      expiresAt: '2027-03-01T10:00:00.000Z',
      backendRevocable: true,
      readable: true,
    });
    expect(html).toContain('<h2>Tasks</h2>');
    expect(html).toContain('Acct');
    expect(html).toContain('Expires 2027-03-01');
    expect(html).toContain('action="/modules/tasks/unlink"');
    expect(html).toContain('name="csrf" value="csrf-1"');
    expect(html).toContain('maha-button');
    expect(html).not.toContain('delete the token');
  });

  it('warns for forget-only and unreadable links', () => {
    const html = render({
      kind: 'linked',
      label: 'A',
      expiresAt: undefined,
      backendRevocable: false,
      readable: false,
    });
    expect(html).toContain('also delete the token at the service');
    expect(html).toContain('can&#39;t be read');
    expect(html).not.toContain('Expires');
  });

  it('escapes labels, names and flash', () => {
    const html = accountBody({
      cards: [
        {
          entry: entry('tasks', '<b>x</b>'),
          state: {
            kind: 'linked',
            label: '<script>alert(1)</script>',
            expiresAt: undefined,
            backendRevocable: true,
            readable: true,
          },
        },
      ],
      csrfToken: '"><x>',
      flash: '<img src=x>',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('"><x>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('class="flash"');
  });

  it.each([
    [{ kind: 'not_linked' }, 'Not linked.'],
    [{ kind: 'consent_required' }, 'href="/login?return=/"'],
    [{ kind: 'not_set_up' }, 'exchange policy'],
    [{ kind: 'misconfigured' }, 'ORRERY_CONSOLE_URL'],
    [{ kind: 'no_account_api' }, 'account management'],
    [{ kind: 'unavailable' }, 'Unavailable right now.'],
  ] as Array<[CardState, string]>)('renders %j', (state, text) => {
    expect(render(state)).toContain(text);
  });

  it('renders directory errors and missing state as unavailable', () => {
    expect(render(undefined, { name: 'x', error: 'unreachable' } as never)).toContain(
      'Unavailable right now.',
    );
    expect(render(undefined)).toContain('Unavailable right now.');
  });

  it('shows an empty message', () => {
    expect(accountBody({ cards: [], csrfToken: 'c', flash: undefined })).toContain(
      'No modules are registered.',
    );
  });
});
