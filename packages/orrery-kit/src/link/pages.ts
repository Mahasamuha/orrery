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

/** Headers on every /link response. `formActionOrigin` is only for the page that holds the form. */
export function securityHeaders(formActionOrigin?: string): Record<string, string> {
  const formAction = formActionOrigin === undefined ? "'self'" : `'self' ${formActionOrigin}`;
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  };
}
