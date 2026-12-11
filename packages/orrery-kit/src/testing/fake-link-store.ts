import type { LinkFlow, LinkState, LinkStore } from '../types.js';

/** What Valkey does to a record: it only keeps what survives JSON. */
function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Map-backed LinkStore with the real single-use semantics, plus inspection helpers. Records are
 * JSON round-tripped on the way in, so non-JSON values (Dates, undefined) behave as in Valkey.
 */
export class FakeLinkStore implements LinkStore {
  private readonly states = new Map<string, LinkState>();
  private readonly flows = new Map<string, LinkFlow>();
  private counter = 0;
  private failure: Error | undefined;

  /** The next store call rejects with `err`; later calls behave normally. */
  failNextWith(err: Error): void {
    this.failure = err;
  }

  private enter(): void {
    if (this.failure !== undefined) {
      const err = this.failure;
      this.failure = undefined;
      throw err;
    }
  }

  private nextId(kind: string): string {
    this.counter += 1;
    return `${kind}-${String(this.counter)}`;
  }

  createLinkState(sub: string): Promise<string> {
    return Promise.resolve().then(() => {
      this.enter();
      const id = this.nextId('state');
      this.states.set(id, roundTrip({ sub, createdAt: Date.now() }));
      return id;
    });
  }

  peekLinkState(id: string): Promise<LinkState | undefined> {
    return Promise.resolve().then(() => {
      this.enter();
      return this.states.get(id);
    });
  }

  consumeLinkState(id: string): Promise<LinkState | undefined> {
    return Promise.resolve().then(() => {
      this.enter();
      const state = this.states.get(id);
      this.states.delete(id);
      return state;
    });
  }

  createFlow(flow: LinkFlow): Promise<string> {
    return Promise.resolve().then(() => {
      this.enter();
      const id = this.nextId('flow');
      this.flows.set(id, roundTrip(flow));
      return id;
    });
  }

  consumeFlow(id: string): Promise<LinkFlow | undefined> {
    return Promise.resolve().then(() => {
      this.enter();
      const flow = this.flows.get(id);
      this.flows.delete(id);
      return flow;
    });
  }

  // Inspection (none of these count as store calls).

  /** Number of live link states. */
  get stateCount(): number {
    return this.states.size;
  }

  /** Number of live flows. */
  get flowCount(): number {
    return this.flows.size;
  }

  /** Reads a flow without consuming it. */
  inspectFlow(id: string): LinkFlow | undefined {
    return this.flows.get(id);
  }

  /** Ids of live flows, oldest first. */
  flowIds(): string[] {
    return [...this.flows.keys()];
  }
}
