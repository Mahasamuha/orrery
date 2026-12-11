import { createTestClient } from '@mahasamuha/orrery-kit/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { tasksModule } from './index.js';

const settings = { VIKUNJA_URL: 'https://vk.example.com', VIKUNJA_OIDC_PROVIDER: 'authentik' };

describe('tasksModule manifest', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('loads and lists all six tools for a user with both scopes', async () => {
    const client = createTestClient(tasksModule, { settings });
    close = () => client.close();
    const names = (await client.listTools()).map((t) => t.name).sort();
    expect(names).toEqual([
      'complete_task',
      'create_task',
      'get_task',
      'list_projects',
      'list_tasks',
      'update_task',
    ]);
  });

  it('hides write tools from a read-only caller', async () => {
    const client = createTestClient(tasksModule, {
      settings,
      user: { sub: 'u1', scopes: ['tasks.read'] },
    });
    close = () => client.close();
    const names = (await client.listTools()).map((t) => t.name).sort();
    expect(names).toEqual(['get_task', 'list_projects', 'list_tasks']);
  });

  it('asks an unlinked caller to link', async () => {
    const client = createTestClient(tasksModule, { settings });
    close = () => client.close();
    const out = await client.callTool('list_projects', {});
    expect(out).toMatchObject({ kind: 'result', isError: true });
    expect('text' in out ? out.text : '').toMatch(/isn't linked.*\/link\?state=/);
  });
});
