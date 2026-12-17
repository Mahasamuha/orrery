/**
 * Starts a module's FastMCP server behind the kit's front listener.
 */
import type { FastMCP } from '@prefecthq/fastmcp-ts/server';
import type { AddressInfo } from 'node:net';
import { asterismScopesMember, protectedResourceMetadataPath } from '../auth/asterism.js';
import type { OrreryLogger, ScopeDefinition } from '../types.js';
import { createFront } from './front.js';

/** Options for {@link listenModule}. */
export interface ListenModuleOptions {
  /** Public bind host. */
  host: string;
  /** Public bind port; 0 picks a free one (see {@link ListeningModule.port}). */
  port: number;
  /** Path FastMCP serves MCP on. */
  mcpPath: string;
  /** Public base URL clients use (no MCP path); locates the metadata document. */
  publicUrl: string;
  /** The module's scopes, published as `asterism_scopes`. */
  scopes: readonly ScopeDefinition[];
  log: OrreryLogger;
}

/** A module serving on its public port. */
export interface ListeningModule {
  /** The port the front is bound to. */
  readonly port: number;
  /** Stops the front, then FastMCP. */
  close(): Promise<void>;
}

/**
 * Serves a module: FastMCP listens on an ephemeral loopback port and the kit's front listener
 * takes the public `host:port`, proxying everything to it. The front's only intervention is adding
 * `asterism_scopes` to the RFC 9728 protected-resource metadata; auth, the 401 challenge,
 * `/health`, the `/link` routes and the Host guard all stay FastMCP's. Both `startOrrery` and the
 * HTTP test harness use this, so tests see exactly what production serves. If anything fails
 * (including FastMCP's own `run()` half-succeeding), FastMCP is closed before the error is rethrown.
 */
export async function listenModule(
  server: FastMCP,
  opts: ListenModuleOptions,
): Promise<ListeningModule> {
  try {
    await server.run({
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      path: opts.mcpPath,
      stateless: true,
      health: { path: '/health' },
    });
    const address = server.address;
    if (address === null) throw new Error('FastMCP did not report a bound address');
    const { server: front, agent } = createFront({
      upstream: { host: '127.0.0.1', port: address.port },
      log: opts.log,
      enrich: {
        path: protectedResourceMetadataPath(opts.publicUrl, opts.mcpPath),
        members: asterismScopesMember(opts.scopes),
      },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        front.once('error', reject);
        front.listen(opts.port, opts.host, () => {
          front.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      agent.destroy();
      throw err;
    }
    const port = (front.address() as AddressInfo).port;
    return {
      port,
      async close() {
        // Like FastMCP's own close, this waits for in-flight requests (a long-lived SSE stream
        // would hold it open); callers bound it with their own shutdown deadline.
        const closed = new Promise<void>((resolve, reject) => {
          front.close((err) => {
            if (err === undefined) resolve();
            else reject(err);
          });
        });
        front.closeIdleConnections();
        try {
          await closed;
        } finally {
          agent.destroy();
          await server.close();
        }
      },
    };
  } catch (err) {
    await server.close().catch(() => undefined);
    throw err;
  }
}
