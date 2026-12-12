/**
 * Identifier rules shared by manifests, config and the worker registry. Module names become
 * Valkey key segments and Traefik service names, so every layer must agree on them.
 */
/**
 * 1-63 characters of lowercase letters, digits and single `-` between them: no `--` and no
 * trailing `-`. That keeps the environment prefix free of `__`, which separates a module's
 * name from its keys (see `envPrefix`).
 */
export const MODULE_NAME_RE = /^(?=.{1,63}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
