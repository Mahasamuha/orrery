/**
 * Identifier rules shared by manifests, config and the worker registry. Module names become
 * Valkey key segments and Traefik service names, so every layer must agree on them.
 */
export const MODULE_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;
export const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
