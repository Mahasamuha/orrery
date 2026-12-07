#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import sodium from 'libsodium-wrappers';

import { encodePrivateKey, generateKeyPair, publicKeyFingerprint } from '../crypto/keys.js';

export interface KeygenIo {
  stdout(s: string): void;
  stderr(s: string): void;
}

const USAGE = `Usage: orrery-keygen [--help]

Generates an X25519 seal keypair.
  stdout: private key (base64) -- redirect to the secret file
  stderr: public key fingerprint and public key (base64)

Example: (umask 077; orrery-keygen > tasks.seal.key)
  The file holds the private key; the umask keeps it from ever being group/world readable.
`;

/** True when this module is the process entrypoint, including via a symlinked bin. */
export function isMain(metaUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined || argv1 === '') return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

export async function main(argv: readonly string[], io: KeygenIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(USAGE);
    return 0;
  }
  if (argv.length > 0) {
    io.stderr(`unknown argument: ${argv[0] ?? ''}\n${USAGE}`);
    return 2;
  }
  const keys = await generateKeyPair();
  io.stdout(`${encodePrivateKey(keys)}\n`);
  io.stderr(
    `fingerprint: ${publicKeyFingerprint(keys.publicKey)}\n` +
      `public key:  ${sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL)}\n`,
  );
  return 0;
}

if (isMain(import.meta.url, process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  });
}
