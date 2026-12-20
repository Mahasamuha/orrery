import { describe, expect, it } from 'vitest';
import { escapeHtml, messagePage, renderPage } from './layout.js';

describe('renderPage', () => {
  it('escapes the title and wraps the body', () => {
    const html = renderPage({ title: '<b>x</b>', body: '<p>hi</p>' });
    expect(html).toContain('<title>&lt;b&gt;x&lt;/b&gt;</title>');
    expect(html).toContain('<p>hi</p>');
    expect(html).toContain('orrery console');
    expect(html).not.toContain('<script');
  });

  it('shows Sign out with an escaped csrf only when signed in', () => {
    expect(renderPage({ title: 't', body: '' })).not.toContain('/logout');
    const html = renderPage({ title: 't', body: '', signedIn: { csrfToken: 'a"b' } });
    expect(html).toContain('action="/logout"');
    expect(html).toContain('name="csrf" value="a&quot;b"');
  });

  it('includes the account page classes and the wide main', () => {
    const html = renderPage({ title: 't', body: '' });
    for (const cls of ['.cards', '.card h2', '.status', '.flash', '.actions form']) {
      expect(html).toContain(cls);
    }
    expect(html).toContain('max-width:44rem');
  });
});

describe('messagePage', () => {
  it('escapes the text', () => {
    expect(messagePage('T', '<img onerror=x>')).toContain('&lt;img onerror=x&gt;');
  });
  it('re-exports escapeHtml', () => {
    expect(escapeHtml('<')).toBe('&lt;');
  });
});
