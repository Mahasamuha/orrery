/**
 * Plain HTML pages for /link. Every interpolated value is escaped. No scripts.
 *
 * Styled with the Mahasamuha design system (@mahasamuha/theme): its tokens and component CSS
 * are inlined, because the CSP allows inline styles and nothing else (no fonts, no images).
 * Fonts fall back to system-ui. `data-color-scheme="auto"` makes the components follow the
 * OS dark mode; PAGE_STYLE covers the page itself.
 */
import { componentsCss, tokensCss } from '@mahasamuha/theme';

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Page-level layout and colours; the package styles components only.
const PAGE_STYLE =
  'body{margin:0;font-family:var(--maha-font);font-size:15px;line-height:1.5;' +
  'background:light-dark(var(--maha-paper),var(--maha-ink));' +
  'color:light-dark(var(--maha-text-body),rgba(255,255,255,0.7))}' +
  '.page-header{padding:20px 24px;border-bottom:1px solid light-dark(var(--maha-divider),var(--maha-divider-dark))}' +
  '.page-header .maha-lockup{--maha-lockup-gap:12px}' +
  '.page-header .maha-mono-label{--maha-mono-color:light-dark(var(--maha-text-muted),var(--maha-text-muted-on-dark))}' +
  'main{max-width:30rem;margin:0 auto;padding:64px 24px 96px}' +
  'h1{margin:0 0 16px;font-size:24px;line-height:1.25;font-weight:500;overflow-wrap:anywhere;' +
  'color:light-dark(var(--maha-ink),var(--maha-paper))}' +
  'p{margin:0 0 12px}form{margin-top:24px}';

const STYLE = tokensCss + componentsCss + PAGE_STYLE;

function document(title: string, bodyHtml: string): string {
  const t = escapeHtml(title);
  return (
    `<!doctype html>\n<html lang="en" data-color-scheme="auto">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="color-scheme" content="light dark">\n` +
    `<title>${t}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n` +
    `<header class="page-header"><div class="maha-lockup">` +
    `<span class="maha-wordmark">mahasamuha</span><span class="maha-mono-label">orrery</span>` +
    `</div></header>\n<main>\n` +
    `<h1>${t}</h1>\n${bodyHtml}\n</main>\n</body>\n</html>\n`
  );
}

/** A heading plus one short paragraph. */
export function messagePage(heading: string, text: string): string {
  return document(heading, `<p>${escapeHtml(text)}</p>`);
}

/** The Continue page: POSTs the link state id to /link/start. */
export function interstitialPage(opts: {
  backendName: string;
  displayName: string;
  stateId: string;
}): string {
  const heading = `Link your ${opts.backendName} account to Orrery ${opts.displayName}`;
  const form =
    `<form method="post" action="/link/start">\n` +
    `<input type="hidden" name="s" value="${escapeHtml(opts.stateId)}">\n` +
    `<button type="submit" class="maha-focus maha-button">Continue</button>\n</form>`;
  return document(heading, `<p>You will be asked to sign in, then to approve access.</p>\n${form}`);
}

/**
 * Headers on every /link response.
 *
 * `interstitial` is the Continue page only. It differs in two ways, both because the POST it
 * makes is followed by redirects to Asterism and on to the login provider:
 * - Referrer-Policy is `same-origin`, not `no-referrer`: `no-referrer` makes browsers send
 *   `Origin: null` on a form POST (Fetch spec), which the Origin check at /link/start must
 *   reject. Same-origin keeps the real Origin for our own POST and sends nothing cross-origin.
 * - No `form-action`: Chrome applies it to every redirect after the POST, and the final
 *   destinations (Asterism, then its upstream IdP) are origins we do not control or know.
 */
export function securityHeaders(interstitial = false): Record<string, string> {
  const directives = ["default-src 'none'", "style-src 'unsafe-inline'"];
  if (!interstitial) directives.push("form-action 'self'");
  directives.push("frame-ancestors 'none'", "base-uri 'none'");
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': interstitial ? 'same-origin' : 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': directives.join('; '),
  };
}
