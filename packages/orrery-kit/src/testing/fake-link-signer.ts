import type { LinkStateSigner } from '../types.js';

/** Deterministic LinkStateSigner: `${baseUrl}?state=fake-${encodeURIComponent(sub)}`. */
export class FakeLinkStateSigner implements LinkStateSigner {
  private readonly urls: string[] = [];

  constructor(private readonly baseUrl = 'https://link.test/link') {}

  /** Every URL issued, in order. */
  get issued(): readonly string[] {
    return this.urls;
  }

  issueLinkUrl(sub: string): Promise<string> {
    const url = `${this.baseUrl}?state=fake-${encodeURIComponent(sub)}`;
    this.urls.push(url);
    return Promise.resolve(url);
  }
}
