/**
 * Test harness for modules: an in-memory client, an HTTP test server with real auth, fakes for
 * the credential store, link store and issuer, a fake token verifier and a capturing logger.
 * Never imported by production code.
 *
 * @packageDocumentation
 * @module @mahasamuha/orrery-kit/testing
 */
export { createFakeVerifier } from './fake-verifier.js';
export { FAKE_LINK_COOKIE } from './fake-verifier.js';
export type {
  ConfirmLinkOptions,
  FakeVerifier,
  FakeVerifierOptions,
  IssueOptions,
} from './fake-verifier.js';
export { FakeCredentialStore } from './fake-credential-store.js';
export type { CredentialStoreCall } from './fake-credential-store.js';
export { FakeLinkStore } from './fake-link-store.js';
export { FakeLinkIssuer } from './fake-link-issuer.js';
export { createCapturingLogger } from './capturing-logger.js';
export type { CapturingLogger, LogEntry } from './capturing-logger.js';
export { fakeBackend } from './fake-backend.js';
export type { FakeBackendCall } from './fake-backend.js';
export { createTestClient } from './test-client.js';
export type { TestClient, TestClientOptions, TestUser, ToolOutcome } from './test-client.js';
export { createHttpTestServer } from './http-test-server.js';
export type {
  HttpCallOptions,
  HttpRequestOptions,
  HttpResponse,
  HttpTestServer,
  HttpTestServerOptions,
  HttpToolResponse,
} from './http-test-server.js';
