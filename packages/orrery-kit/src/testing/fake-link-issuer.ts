import type { LinkIssuer } from '../types.js';

/** Deterministic LinkIssuer: `${baseUrl}?state=fake-${encodeURIComponent(sub)}`. */
export class FakeLinkIssuer implements LinkIssuer {
  private readonly urls: string[] = [];

  /**
   * Creates a fake issuer whose URLs start with `baseUrl` (default `https://link.test/link`).
   */
  constructor(private readonly baseUrl = 'https://link.test/link') {}

  /** Every URL issued, in order. */
  get issued(): readonly string[] {
    return this.urls;
  }

  /** Returns the deterministic URL for `sub` and records it in `issued`. */
  issueLinkUrl(sub: string): Promise<string> {
    const url = `${this.baseUrl}?state=fake-${encodeURIComponent(sub)}`;
    this.urls.push(url);
    return Promise.resolve(url);
  }
}
