/**
 * @mahasamuha/orrery-kit — module SDK for Orrery.
 * Design: Constellation notes share, orrery/plans/sdk.md. Test harness: `@mahasamuha/orrery-kit/testing`.
 *
 * @packageDocumentation
 * @module @mahasamuha/orrery-kit
 */
export * from './errors/index.js';
export { OrreryModule } from './module.js';
export { OrreryTool } from './tool.js';
export { defineModule, loadManifest, ManifestError } from './manifest.js';
export type { LoadedModule, ModuleManifest } from './manifest.js';
export {
  ACCOUNT_LINK_PATH,
  ACCOUNT_REVOKE_PATH,
  ACCOUNT_SCOPE,
  accountEndpointUrl,
  consoleClientId,
} from './account/routes.js';
export { escapeHtml } from './link/pages.js';
export { startOrrery } from './start.js';
export type { RunningModule, RunningOrrery, StartOptions } from './start.js';
export { buildModuleServer } from './server.js';
export type { AccountDeps, LinkDeps, ModuleServer, ModuleServerDeps } from './server.js';
export {
  createAsterismAuth,
  createAsterismTokenVerifier,
  userFromAccessToken,
} from './auth/asterism.js';
export type { AsterismAuthOptions } from './auth/asterism.js';
export { ConfigError, isLoopbackHostname, parseRuntimeConfig } from './config.js';
export type { Env } from './config.js';
export { createModuleSettings } from './settings.js';
export type { SettingsEnv } from './settings.js';
export type { ModuleSettingsResult } from './settings.js';
export { RequiredTogether, SettingsRule } from './settings-rules.js';
export type { SettingsRuleProblem } from './settings-rules.js';
export { createLogger } from './logging.js';
export type * from './types.js';
export type { KvClient, KvConnectionOptions, KvSetOptions } from './valkey/kv.js';
export { connectKv } from './valkey/node-redis-client.js';
export type {
  ConnectKvDeps,
  RedisLike,
  RedisLikeOptions,
  RedisLikeSetOptions,
} from './valkey/node-redis-client.js';
export { ValkeyWorkerRegistry, workerServerKey } from './valkey/worker-registry.js';
export { SealedCredentialStore, credentialKey } from './valkey/credential-store.js';
export type { SealedCredentialStoreOptions } from './valkey/credential-store.js';
export { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS } from './limits.js';
export { DEFAULT_TOOL_TIMEOUT_MS } from './boundary.js';
export { ValkeyLinkIssuer, ValkeyLinkStore } from './valkey/link-store.js';
export type { ValkeyLinkIssuerOptions, ValkeyLinkStoreOptions } from './valkey/link-store.js';
export { createAsterismClient } from './link/asterism-client.js';
export type {
  AsterismClient,
  AsterismClientOptions,
  AuthorizeParams,
  ExchangeParams,
} from './link/asterism-client.js';
export { openModulePorts } from './valkey/module-ports.js';
export type { ModulePorts, ModulePortsDeps } from './valkey/module-ports.js';
export { SealError, seal, unseal } from './crypto/seal.js';
export type { SealErrorReason } from './crypto/seal.js';
export {
  generateKeyPair,
  encodePrivateKey,
  loadKeyPairFromFile,
  publicKeyFingerprint,
} from './crypto/keys.js';
export type { SealKeyPair } from './crypto/types.js';
export type { LoadKeyOptions } from './crypto/keys.js';
export {
  AsterismOAuthError,
  createAsterismOAuthClient,
  loadPrivateKeyPem,
} from './auth/asterism-oauth.js';
export type {
  AsterismOAuthClient,
  AsterismOAuthClientOptions,
  LoadedSigningKey,
  PublicSigningJwk,
  OAuthAuthorizeParams,
  OAuthExchangeCodeParams,
  OAuthRefreshParams,
  OAuthTokenExchangeParams,
  TokenSet,
} from './auth/asterism-oauth.js';
