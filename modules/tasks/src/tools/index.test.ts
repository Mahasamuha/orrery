import { describe, expect, it } from 'vitest';
import { tools } from './index.js';

describe('tools', () => {
  it('has unique snake_case names and valid scopes', () => {
    const instances = tools.map((T) => new T());
    const names = instances.map((t) => t.name);
    expect(new Set(names).size).toBe(6);
    for (const t of instances) {
      expect(t.name).toMatch(/^[a-z]+(_[a-z]+)*$/);
      expect(t.requiredScopes).toHaveLength(1);
      expect(['tasks.read', 'tasks.write']).toContain(t.requiredScopes[0]);
      expect(t.annotations.readOnlyHint).toBe(t.requiredScopes[0] === 'tasks.read');
    }
  });
});
