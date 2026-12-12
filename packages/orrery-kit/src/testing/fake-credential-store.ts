import type { BackendCredential, CredentialStore } from '../types.js';

/** One recorded call on a {@link FakeCredentialStore}. */
export interface CredentialStoreCall {
  /** Which store method was called. */
  op: 'get' | 'put' | 'delete';
  /** The user subject the call was made for. */
  sub: string;
}

/** Map-backed CredentialStore that records calls and can be told to fail. */
export class FakeCredentialStore implements CredentialStore {
  private readonly store = new Map<string, BackendCredential>();
  private readonly log: CredentialStoreCall[] = [];
  private failure: { err: Error } | undefined;

  /** Every get/put/delete, in order. `seed()` is not recorded. */
  get calls(): readonly CredentialStoreCall[] {
    return this.log;
  }

  /** Pre-links a user without recording a call. */
  seed(sub: string, credential: BackendCredential): void {
    this.store.set(sub, credential);
  }

  /** The next get/put/delete rejects with `err`; later ops behave normally. */
  failNextWith(err: Error): void {
    this.failure = { err };
  }

  private enter(op: CredentialStoreCall['op'], sub: string): void {
    this.log.push({ op, sub });
    if (this.failure !== undefined) {
      const { err } = this.failure;
      this.failure = undefined;
      throw err;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async get(sub: string): Promise<BackendCredential | undefined> {
    this.enter('get', sub);
    return this.store.get(sub);
  }

  /** Stores the credential for `sub`, replacing any existing one. */
  // eslint-disable-next-line @typescript-eslint/require-await
  async put(sub: string, credential: BackendCredential): Promise<void> {
    this.enter('put', sub);
    this.store.set(sub, credential);
  }

  /** Removes the credential for `sub`; a no-op if none is stored. */
  // eslint-disable-next-line @typescript-eslint/require-await
  async delete(sub: string): Promise<void> {
    this.enter('delete', sub);
    this.store.delete(sub);
  }
}
