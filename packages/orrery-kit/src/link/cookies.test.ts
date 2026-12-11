import { describe, expect, it } from 'vitest';
import { clearFlowCookie, flowCookie, readFlowCookie } from './cookies.js';

describe('flow cookie', () => {
  it('sets every required attribute', () => {
    expect(flowCookie('abc_-123', 600)).toBe(
      '__Host-orrery-link=abc_-123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600',
    );
  });

  it('refuses ids that could break out of the header', () => {
    expect(() => flowCookie('a; Domain=x', 600)).toThrow();
  });

  it('clears with Max-Age=0', () => {
    expect(clearFlowCookie()).toContain('Max-Age=0');
    expect(clearFlowCookie()).toContain('__Host-orrery-link=;');
  });

  it('reads the cookie among others', () => {
    expect(readFlowCookie('a=b; __Host-orrery-link=xyz; c=d')).toBe('xyz');
  });

  it('rejects missing, repeated and malformed values', () => {
    expect(readFlowCookie(null)).toBeUndefined();
    expect(readFlowCookie('a=b')).toBeUndefined();
    expect(readFlowCookie('__Host-orrery-link=a; __Host-orrery-link=b')).toBeUndefined();
    expect(readFlowCookie('__Host-orrery-link=')).toBeUndefined();
    expect(readFlowCookie('__Host-orrery-link=a b')).toBeUndefined();
  });
});
