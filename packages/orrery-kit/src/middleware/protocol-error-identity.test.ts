/**
 * Guards the assumption that `ProtocolError` imported from `@modelcontextprotocol/server` is the
 * class FastMCP throws for input validation failures, so `instanceof` in our middleware works.
 *
 * Drives a real FastMCP through its public stateless `fetch()` entrypoint using a modern
 * (2026-07-28) JSON-RPC `tools/call`, which runs the full middleware chain.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { FastMCP } from '@prefecthq/fastmcp-ts/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const PROTOCOL_VERSION = '2026-07-28';

async function callTool(
  mcp: FastMCP,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await mcp.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
            [CLIENT_CAPABILITIES_META_KEY]: {},
            [CLIENT_INFO_META_KEY]: { name: 'identity-test', version: '0.0.0' },
          },
        },
      }),
    }),
  );
  return await response.json();
}

describe('ProtocolError identity', () => {
  it('FastMCP throws the same ProtocolError class we import, visible to middleware', async () => {
    const captured: unknown[] = [];
    const mcp = new FastMCP({
      name: 'identity-test',
      middleware: [
        {
          async onCallTool(_ctx, next) {
            try {
              return await next();
            } catch (err) {
              captured.push(err);
              throw err;
            }
          },
        },
      ],
    });
    mcp.tool(
      { name: 'greet', description: 'greet', input: z.object({ name: z.string() }) },
      () => 'hi',
    );

    const body = await callTool(mcp, 'greet', { name: 42 });

    expect(captured).toHaveLength(1);
    const err = captured[0];
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
    expect((err as ProtocolError).message).toMatch(/^Validation failed: /);
    // Sanity: the call really went over the wire as a JSON-RPC error.
    expect(body).toMatchObject({ error: { code: ProtocolErrorCode.InvalidParams } });
  });
});
