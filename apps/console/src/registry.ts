/** Reads the module registry: a Valkey hash of module name to RFC 9728 metadata URL. */

export const REGISTRY_KEY = 'orrery/modules';

/** Returns a reader for the registry hash. Empty when the hash doesn't exist. */
export function createRegistryReader(client: {
  hGetAll(key: string): Promise<Record<string, string>>;
}): () => Promise<Record<string, string>> {
  return async () => ({ ...(await client.hGetAll(REGISTRY_KEY)) });
}
