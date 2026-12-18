/** Response security headers and the Origin check for state-changing requests. */
import type { RequestHandler } from 'express';

/** Documents Asterism fetches; the only responses that may be cached (briefly). */
const PUBLIC_DOCUMENTS = new Set([
  '/client.json',
  '/jwks.json',
  '/.well-known/oauth-protected-resource',
]);

/**
 * Headers on every response. Same CSP as the kit's link pages: no scripts, inline styles only,
 * forms may only post back to us. Referrer-Policy is `same-origin`, not `no-referrer`:
 * `no-referrer` makes browsers send `Origin: null` on form POSTs, which checkOrigin must reject;
 * same-origin keeps our real Origin on our own POSTs and sends nothing cross-origin.
 */
export function securityHeaders(publicUrl: string): RequestHandler {
  const https = new URL(publicUrl).protocol === 'https:';
  return (req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': PUBLIC_DOCUMENTS.has(req.path) ? 'public, max-age=300' : 'no-store',
    });
    if (https) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  };
}

/**
 * Rejects (403) a state-changing request whose Origin header is present and is not our public
 * origin. An absent Origin is accepted: old or privacy-stripping clients omit it, and the
 * per-session CSRF token is the actual guard. Mirrors the kit's /link/start rule.
 */
export function checkOrigin(publicUrl: string): RequestHandler {
  const origin = new URL(publicUrl).origin;
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    const sent = req.headers.origin;
    if (sent !== undefined && sent !== origin) {
      res.status(403).type('text/plain').send('Forbidden');
      return;
    }
    next();
  };
}
