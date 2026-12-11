import { describe, expect, it } from 'vitest';
import { escapeHtml, interstitialPage, messagePage, securityHeaders } from './pages.js';

describe('pages', () => {
  it('escapes html metacharacters', () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  });

  it('renders an accessible message page', () => {
    const html = messagePage('Oops', 'Try <again>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('<title>Oops</title>');
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toContain('Try &lt;again&gt;');
    expect(html).not.toContain('<script');
  });

  it('renders the interstitial with an escaped state id and escaped names', () => {
    const html = interstitialPage({
      backendName: 'Vik<unja>',
      displayName: 'Tasks',
      stateId: '"><script>x</script>',
    });
    expect(html).toContain('Link your Vik&lt;unja&gt; account to Orrery Tasks');
    expect(html).toContain('action="/link/start"');
    expect(html).toContain('method="post"');
    expect(html).toContain('name="s" value="&quot;&gt;&lt;script&gt;');
    expect(html).not.toContain('<script');
    expect(html).toContain('Continue');
  });

  it('builds the security headers', () => {
    const h = securityHeaders();
    expect(h['Cache-Control']).toBe('no-store');
    expect(h['Referrer-Policy']).toBe('no-referrer');
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Content-Security-Policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  });

  it('relaxes only Referrer-Policy and form-action for the interstitial', () => {
    const h = securityHeaders(true);
    expect(h['Referrer-Policy']).toBe('same-origin');
    expect(h['Content-Security-Policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(h['Content-Security-Policy']).not.toContain('form-action');
  });
});
