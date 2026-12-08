/**
 * Guards the assumption that `ProtocolError` imported from `@modelcontextprotocol/server` is the
 * class FastMCP throws for input validation failures, so `instanceof` in our middleware works.
 *
 * Drives a real FastMCP through its public stateless `fetch()` entrypoint using a modern
 * (2026-07-28) JSON-RPC `tools/call`, which runs the full middleware chain.
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { FastMCP } from '@prefecthq/fastmcp-ts/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { mcpHeaders, rpcBody } from '../testing/rpc.js';

async function callTool(
  mcp: FastMCP,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const params = { name, arguments: args };
  const response = await mcp.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: mcpHeaders('tools/call', params),
      body: rpcBody(1, 'tools/call', params),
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
