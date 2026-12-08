import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';

export const PROTOCOL_VERSION = '2026-07-28';

export type ToolOutcome =
  | { kind: 'result'; isError: boolean; text: string; structuredContent: unknown; raw: unknown }
  | { kind: 'protocol-error'; code: number; message: string; raw: unknown };

export interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Headers every stateless MCP request carries. */
export function mcpHeaders(
  method: string,
  params: Record<string, unknown>,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL_VERSION,
    'mcp-method': method,
    ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
  };
}

export function rpcBody(id: number, method: string, params: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
        [CLIENT_CAPABILITIES_META_KEY]: {},
        [CLIENT_INFO_META_KEY]: { name: 'orrery-test-client', version: '0.0.0' },
      },
    },
  });
}

export function toOutcome(res: RpcResponse): ToolOutcome {
  if (res.error !== undefined) {
    return { kind: 'protocol-error', code: res.error.code, message: res.error.message, raw: res };
  }
  const result = res.result ?? {};
  const content = Array.isArray(result['content'])
    ? (result['content'] as { type?: unknown; text?: unknown }[])
    : [];
  return {
    kind: 'result',
    isError: result['isError'] === true,
    text: content
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string)
      .join(''),
    structuredContent: result['structuredContent'],
    raw: res,
  };
}
