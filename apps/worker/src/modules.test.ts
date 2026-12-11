import { loadManifest } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { available } from './modules.js';

describe('worker modules', () => {
  it('offers the tasks module, and every manifest loads', () => {
    const names = available.map((m) => loadManifest(m).module.name);
    expect(names).toEqual(['tasks']);
  });
});
