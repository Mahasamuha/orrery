export const FLOW_COOKIE = '__Host-orrery-link';

const FLOW_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Set-Cookie value carrying the flow id. `__Host-` requires Secure, Path=/ and no Domain. */
export function flowCookie(flowId: string, maxAgeSeconds: number): string {
  if (!FLOW_ID.test(flowId)) throw new Error('flow id is not cookie-safe');
  return `${FLOW_COOKIE}=${flowId}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${String(Math.max(0, Math.floor(maxAgeSeconds)))}`;
}

export function clearFlowCookie(): string {
  return `${FLOW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** The flow id from a Cookie header, or undefined when absent, repeated or malformed. */
export function readFlowCookie(header: string | null): string | undefined {
  if (header === null) return undefined;
  const found: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === FLOW_COOKIE) found.push(part.slice(eq + 1).trim());
  }
  const [value] = found;
  if (found.length !== 1 || value === undefined || !FLOW_ID.test(value)) return undefined;
  return value;
}
