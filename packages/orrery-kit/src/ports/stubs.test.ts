import { describe, expect, it, vi, type Mock } from 'vitest';
import type { OrreryLogger } from '../types.js';
import {
  LoggingWorkerRegistry,
  UnconfiguredCredentialStore,
  UnconfiguredLinkStateSigner,
} from './stubs.js';

function fakeLogger(info: Mock<OrreryLogger['info']>): OrreryLogger {
  const log: OrreryLogger = {
    debug: vi.fn(),
    info,
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  return log;
}

describe('UnconfiguredCredentialStore', () => {
  const store = new UnconfiguredCredentialStore();
  const re = /credential store not configured/;

  it('rejects get/put/delete', async () => {
    await expect(store.get('u')).rejects.toThrow(re);
    await expect(store.put('u', { secret: 's' })).rejects.toThrow(re);
    await expect(store.delete('u')).rejects.toThrow(re);
  });

  it('returns rejected promises rather than throwing synchronously', () => {
    let p: Promise<unknown> | undefined;
    expect(() => {
      p = store.get('u');
    }).not.toThrow();
    return expect(p).rejects.toBeInstanceOf(Error);
  });
});

describe('UnconfiguredLinkStateSigner', () => {
  it('rejects issueLinkUrl', async () => {
    await expect(new UnconfiguredLinkStateSigner().issueLinkUrl('u')).rejects.toThrow(
      /not configured/,
    );
  });
});

describe('LoggingWorkerRegistry', () => {
  const reg = { module: 'tasks', workerId: 'w1', url: 'http://10.0.0.5:4101' };

  it('logs register and deregister at info with stub: true', async () => {
    const info = vi.fn<OrreryLogger['info']>();
    const registry = new LoggingWorkerRegistry(fakeLogger(info));
    await registry.register(reg);
    await registry.deregister(reg);
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls[0]?.[0]).toEqual({ ...reg, stub: true });
    expect(info.mock.calls[1]?.[0]).toEqual({ ...reg, stub: true });
  });
});
