/**
 * Outermost middleware: anything that escapes the kit's boundary (output-schema validation,
 * FastMCP internals) would reach the model as raw `err.message`. Convert it to a rendered
 * InternalError instead; log the real chain.
 */
import { trace } from '@opentelemetry/api';
import { ProtocolError } from '@modelcontextprotocol/server';
import type { Middleware } from '@prefecthq/fastmcp-ts/server';
import {
  InternalError,
  RenderedToolError,
  logErrorChain,
  recordErrorChain,
  renderError,
} from '../errors/index.js';
import { correlationIdOf, resolveTrace } from '../trace.js';
import type { OrreryLogger } from '../types.js';

export interface SafetyNetDeps {
  readonly moduleDisplayName: string;
  readonly log: OrreryLogger;
}

export function createSafetyNetMiddleware(deps: SafetyNetDeps): Middleware {
  return {
    async onCallTool(ctx, next) {
      try {
        return await next();
      } catch (err) {
        if (err instanceof ProtocolError || err instanceof RenderedToolError) throw err;
        const correlationId = correlationIdOf(resolveTrace(ctx.mcpContext));
        const resolved = new InternalError({ cause: err });
        const request = ctx.request as { name?: unknown };
        logErrorChain(
          deps.log,
          resolved,
          { correlationId, tool: request.name, source: 'safety-net' },
          'unrendered error reached the safety net',
        );
        recordErrorChain(trace.getActiveSpan(), resolved);
        throw new RenderedToolError(
          renderError(resolved, { moduleDisplayName: deps.moduleDisplayName, correlationId }),
          { cause: resolved },
        );
      }
    },
  };
}
