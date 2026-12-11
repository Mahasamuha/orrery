import { describe, expect, it } from 'vitest';
import { clearFlowCookie, flowCookie, flowCookieName, readFlowCookie } from './cookies.js';

describe('flow cookie', () => {
  it('names the cookie per module', () => {
    expect(flowCookieName('tasks')).toBe('__Host-orrery-link-tasks');
    expect(flowCookieName('cal-2')).toBe('__Host-orrery-link-cal-2');
    expect(() => flowCookieName('Bad;Name')).toThrow();
  });

  it('sets every required attribute', () => {
    expect(flowCookie('tasks', 'abc_-123', 600)).toBe(
      '__Host-orrery-link-tasks=abc_-123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600',
    );
  });

  it('refuses ids that could break out of the header', () => {
    expect(() => flowCookie('tasks', 'a; Domain=x', 600)).toThrow();
  });

  it('clears with Max-Age=0', () => {
    expect(clearFlowCookie('tasks')).toContain('Max-Age=0');
    expect(clearFlowCookie('tasks')).toContain('__Host-orrery-link-tasks=;');
  });

  it('reads the cookie among others', () => {
    expect(readFlowCookie('tasks', 'a=b; __Host-orrery-link-tasks=xyz; c=d')).toBe('xyz');
  });

  it('ignores another module cookie', () => {
    expect(readFlowCookie('tasks', '__Host-orrery-link-cal=xyz')).toBeUndefined();
    expect(readFlowCookie('tasks', '__Host-orrery-link=xyz')).toBeUndefined();
  });

  it('rejects missing, repeated and malformed values', () => {
    const n = '__Host-orrery-link-tasks';
    expect(readFlowCookie('tasks', null)).toBeUndefined();
    expect(readFlowCookie('tasks', 'a=b')).toBeUndefined();
    expect(readFlowCookie('tasks', `${n}=a; ${n}=b`)).toBeUndefined();
    expect(readFlowCookie('tasks', `${n}=`)).toBeUndefined();
    expect(readFlowCookie('tasks', `${n}=a b`)).toBeUndefined();
  });
});
