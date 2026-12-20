/**
 * Page shell for the console. Same approach as the kit's link pages: @mahasamuha/theme tokens and
 * component CSS inlined (the CSP allows inline styles and nothing else), no scripts, every
 * interpolated value escaped.
 */
import { escapeHtml } from '@mahasamuha/orrery-kit';
import { componentsCss, tokensCss } from '@mahasamuha/theme';

export { escapeHtml };

const BORDER = '1px solid light-dark(var(--maha-divider),var(--maha-divider-dark))';

const PAGE_STYLE =
  'body{margin:0;font-family:var(--maha-font);font-size:15px;line-height:1.5;' +
  'background:light-dark(var(--maha-paper),var(--maha-ink));' +
  'color:light-dark(var(--maha-text-body),rgba(255,255,255,0.7))}' +
  `.page-header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 24px;border-bottom:${BORDER}}` +
  '.page-header .maha-lockup{--maha-lockup-gap:12px}' +
  '.page-header .maha-mono-label{--maha-mono-color:light-dark(var(--maha-text-muted),var(--maha-text-muted-on-dark))}' +
  '.page-header form{margin:0}' +
  'main{max-width:44rem;margin:0 auto;padding:64px 24px 96px}' +
  'h1{margin:0 0 16px;font-size:24px;line-height:1.25;font-weight:500;overflow-wrap:anywhere;' +
  'color:light-dark(var(--maha-ink),var(--maha-paper))}' +
  'p{margin:0 0 12px}form{margin-top:24px}' +
  '.cards{display:grid;gap:16px;margin-top:24px}' +
  `.card{border:${BORDER};border-radius:8px;padding:16px 20px}` +
  '.card h2{margin:0 0 8px;font-size:18px;font-weight:500;' +
  'color:light-dark(var(--maha-ink),var(--maha-paper))}' +
  '.status{color:light-dark(var(--maha-text-muted),var(--maha-text-muted-on-dark))}' +
  `.flash{border:${BORDER};border-left-width:4px;border-radius:4px;padding:12px 16px;margin:0 0 24px}` +
  '.actions form{display:inline;margin:0}';

const STYLE = tokensCss + componentsCss + PAGE_STYLE;

export interface PageOptions {
  readonly title: string;
  /** Trusted HTML: callers escape everything they interpolate. */
  readonly body: string;
  /** Present when the viewer is signed in: shows the Sign out form. */
  readonly signedIn?: { readonly csrfToken: string };
}

export function renderPage(opts: PageOptions): string {
  const title = escapeHtml(opts.title);
  const signOut =
    opts.signedIn === undefined
      ? ''
      : `<form method="post" action="/logout">` +
        `<input type="hidden" name="csrf" value="${escapeHtml(opts.signedIn.csrfToken)}">` +
        `<button type="submit" class="maha-focus maha-button">Sign out</button></form>`;
  return (
    `<!doctype html>\n<html lang="en" data-color-scheme="auto">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="color-scheme" content="light dark">\n` +
    `<title>${title}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n` +
    `<header class="page-header"><div class="maha-lockup">` +
    `<span class="maha-wordmark">mahasamuha</span><span class="maha-mono-label">orrery console</span>` +
    `</div>${signOut}</header>\n<main>\n<h1>${title}</h1>\n${opts.body}\n</main>\n</body>\n</html>\n`
  );
}

/** A heading plus one short paragraph (text is escaped). */
export function messagePage(title: string, text: string, signedIn?: { csrfToken: string }): string {
  return renderPage({
    title,
    body: `<p>${escapeHtml(text)}</p>`,
    ...(signedIn === undefined ? {} : { signedIn }),
  });
}
