import { describe, expect, it, vi } from 'vitest';
import { REGISTRY_KEY, createRegistryReader } from './registry.js';

describe('createRegistryReader', () => {
  it('reads the orrery/modules hash', async () => {
    const hGetAll = vi.fn().mockResolvedValue({ tasks: 'https://t.example.com/x' });
    const read = createRegistryReader({ hGetAll });
    expect(await read()).toEqual({ tasks: 'https://t.example.com/x' });
    expect(hGetAll).toHaveBeenCalledWith('orrery/modules');
    expect(REGISTRY_KEY).toBe('orrery/modules');
  });
});
