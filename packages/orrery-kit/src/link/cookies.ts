import { MODULE_NAME_RE } from '../names.js';

const FLOW_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Cookie name for a module's flow. Per module so concurrent flows of different modules on
 * one host (or a shared test origin) never overwrite or read each other's cookie.
 */
export function flowCookieName(moduleName: string): string {
  if (!MODULE_NAME_RE.test(moduleName)) throw new Error('module name is not cookie-safe');
  return `__Host-orrery-link-${moduleName}`;
}

/** Set-Cookie value carrying the flow id. `__Host-` requires Secure, Path=/ and no Domain. */
export function flowCookie(moduleName: string, flowId: string, maxAgeSeconds: number): string {
  if (!FLOW_ID.test(flowId)) throw new Error('flow id is not cookie-safe');
  return `${flowCookieName(moduleName)}=${flowId}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${String(Math.max(0, Math.floor(maxAgeSeconds)))}`;
}

export function clearFlowCookie(moduleName: string): string {
  return `${flowCookieName(moduleName)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** The flow id from a Cookie header, or undefined when absent, repeated or malformed. */
export function readFlowCookie(moduleName: string, header: string | null): string | undefined {
  if (header === null) return undefined;
  const name = flowCookieName(moduleName);
  const found: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) found.push(part.slice(eq + 1).trim());
  }
  const [value] = found;
  if (found.length !== 1 || value === undefined || !FLOW_ID.test(value)) return undefined;
  return value;
}
