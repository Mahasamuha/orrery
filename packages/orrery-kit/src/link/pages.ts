/** Plain HTML pages for /link. Every interpolated value is escaped. No scripts. */

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STYLE =
  'body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}' +
  'button{font:inherit;padding:.5rem 1.25rem}';

function document(title: string, bodyHtml: string): string {
  const t = escapeHtml(title);
  return (
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${t}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n<main>\n` +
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
    `<button type="submit">Continue</button>\n</form>`;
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
