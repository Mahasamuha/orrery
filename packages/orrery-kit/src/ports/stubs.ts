import type {
  BackendCredential,
  CredentialStore,
  LinkStateSigner,
  OrreryLogger,
  WorkerRegistration,
  WorkerRegistry,
} from '../types.js';

const CREDENTIAL_MESSAGE =
  'credential store not configured: set ORRERY_VALKEY_URL (and per-module Valkey settings) or pass credentialStoreFor';
const SIGNER_MESSAGE = 'link state signer not configured: linking is not built yet';

/** Throws rather than returning undefined, which would read as "user not linked". */
export class UnconfiguredCredentialStore implements CredentialStore {
  // eslint-disable-next-line @typescript-eslint/require-await
  async get(_sub: string): Promise<BackendCredential | undefined> {
    throw new Error(CREDENTIAL_MESSAGE);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async put(_sub: string, _credential: BackendCredential): Promise<void> {
    throw new Error(CREDENTIAL_MESSAGE);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async delete(_sub: string): Promise<void> {
    throw new Error(CREDENTIAL_MESSAGE);
  }
}

export class UnconfiguredLinkStateSigner implements LinkStateSigner {
  // eslint-disable-next-line @typescript-eslint/require-await
  async issueLinkUrl(_sub: string): Promise<string> {
    throw new Error(SIGNER_MESSAGE);
  }
}

export class LoggingWorkerRegistry implements WorkerRegistry {
  constructor(private readonly log: OrreryLogger) {}

  register(registration: WorkerRegistration): Promise<void> {
    this.log.info({ ...registration, stub: true }, 'worker register (stub)');
    return Promise.resolve();
  }

  deregister(registration: WorkerRegistration): Promise<void> {
    this.log.info({ ...registration, stub: true }, 'worker deregister (stub)');
    return Promise.resolve();
  }
}
