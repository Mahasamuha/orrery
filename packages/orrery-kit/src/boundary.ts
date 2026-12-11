/**
 * The error/trace/credential boundary wrapped around every tool handler.
 * The model only ever sees a rendered message; the full error chain goes to logs and the span.
 */
import { trace } from '@opentelemetry/api';
import type { McpContext } from '@prefecthq/fastmcp-ts/server';
import { userFromAccessToken } from './auth/asterism.js';
import {
  BackendUnavailableError,
  CredentialRejectedError,
  InternalError,
  LinkRequiredError,
  OrreryError,
  RenderedToolError,
  errorChain,
  logErrorChain,
  recordErrorChain,
  renderError,
  sdkMapError,
} from './errors/index.js';
import { correlationIdOf, resolveTrace } from './trace.js';
import type {
  BackendCredential,
  CredentialStore,
  ErrorMapper,
  LinkIssuer,
  OrreryLogger,
  OrreryUser,
  ToolContext,
} from './types.js';

/** Applied when a tool declares no timeout. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export interface BoundaryTool<B> {
  readonly name: string;
  readonly needsCredential: boolean;
  /** Milliseconds; undefined means DEFAULT_TOOL_TIMEOUT_MS. */
  readonly timeout: number | undefined;
  execute(input: unknown, ctx: ToolContext<B>): Promise<unknown>;
  /** Tool-level error mapper. */
  mapError: ErrorMapper | undefined;
}

export interface BoundaryDeps<B> {
  readonly moduleName: string;
  /** Prefix of rendered messages, e.g. "Tasks". */
  readonly moduleDisplayName: string;
  readonly log: OrreryLogger;
  readonly credentials: CredentialStore;
  readonly linkIssuer: LinkIssuer;
  createBackend(credential: BackendCredential, user: OrreryUser): B | Promise<B>;
  readonly moduleMapError: ErrorMapper | undefined;
  /** The FastMCP instance's getContext. */
  getContext(): McpContext;
  /** Aborts every in-flight tool's `ctx.signal` (e.g. on server shutdown). */
  readonly shutdownSignal?: AbortSignal;
}

/** Runs one mapper; a throwing mapper is a bug: log it and treat as "no mapping". */
function runMapper(
  mapper: ErrorMapper | undefined,
  level: string,
  err: unknown,
  log: OrreryLogger,
): OrreryError | undefined {
  if (mapper === undefined) return undefined;
  try {
    return mapper(err);
  } catch (mapperErr) {
    logErrorChain(log, mapperErr, { mapper: level }, 'error mapper threw');
    return undefined;
  }
}

function resolveError<B>(
  err: unknown,
  tool: BoundaryTool<B>,
  deps: BoundaryDeps<B>,
  log: OrreryLogger,
  cancelledByShutdown: boolean,
): OrreryError {
  if (err instanceof OrreryError) return err;
  if (cancelledByShutdown) {
    return new BackendUnavailableError({
      message: 'the service is shutting down',
      action:
        'The service is restarting; retry shortly. If this was a write, check the current state first.',
      retryable: 'maybe',
      cause: err,
    });
  }
  const mappers: [string, ErrorMapper | undefined][] = [
    ['tool', tool.mapError],
    ['module', deps.moduleMapError],
    ['sdk', sdkMapError],
  ];
  for (const [level, mapper] of mappers) {
    const mapped = runMapper(mapper, level, err, log);
    if (mapped === undefined) continue;
    if (!errorChain(mapped).includes(err)) {
      // The original would otherwise never reach the logs: log its chain here.
      logErrorChain(
        log,
        err,
        { mapper: level, errorCode: mapped.code },
        'error mapper did not keep original as cause; original follows',
      );
    }
    return mapped;
  }
  return new InternalError({ cause: err });
}

async function withLinkUrl(
  resolved: OrreryError,
  sub: string | undefined,
  issuer: LinkIssuer,
  log: OrreryLogger,
): Promise<OrreryError> {
  if (sub === undefined) return resolved;
  if (
    !(resolved instanceof LinkRequiredError || resolved instanceof CredentialRejectedError) ||
    resolved.linkUrl !== undefined
  ) {
    return resolved;
  }
  try {
    return resolved.withLinkUrl(await issuer.issueLinkUrl(sub));
  } catch (issuerErr) {
    logErrorChain(log, issuerErr, {}, 'could not issue link URL');
    log.warn({ errorCode: resolved.code }, 'rendering link error without a link URL');
    return resolved;
  }
}

function formatSeconds(ms: number): string {
  return String(Math.round((ms / 1000) * 1000) / 1000);
}

export function createToolHandler<B>(
  tool: BoundaryTool<B>,
  deps: BoundaryDeps<B>,
): (args: unknown) => Promise<unknown> {
  return async (args: unknown): Promise<unknown> => {
    const mcp = deps.getContext();
    const traceInfo = resolveTrace(mcp);
    const correlationId = correlationIdOf(traceInfo);
    const span = trace.getActiveSpan();
    span?.setAttribute('orrery.module', deps.moduleName);

    let sub: string | undefined;
    let log: OrreryLogger = deps.log.child({
      module: deps.moduleName,
      tool: tool.name,
      correlationId,
    });
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let executeStarted = false;

    try {
      if (mcp.auth === undefined) throw new Error('no authenticated user in request context');
      const user = userFromAccessToken(mcp.auth);
      sub = user.sub;
      span?.setAttribute('enduser.id', sub);
      log = deps.log.child({
        module: deps.moduleName,
        tool: tool.name,
        correlationId,
        sub,
      });

      const timeoutMs = tool.timeout ?? DEFAULT_TOOL_TIMEOUT_MS;
      const controller = new AbortController();
      const signal =
        deps.shutdownSignal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, deps.shutdownSignal]);

      // The timer covers the credential lookup and backend construction as well as execute.
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const reason = new Error(`tool "${tool.name}" timed out after ${String(timeoutMs)}ms`);
          reason.name = 'TimeoutError';
          timedOut = true;
          controller.abort(reason);
          const message = `the operation timed out after ${formatSeconds(timeoutMs)} seconds`;
          reject(
            executeStarted
              ? new BackendUnavailableError({
                  message,
                  action:
                    'The operation may still have completed. Check the current state before retrying, especially for writes.',
                  retryable: 'maybe',
                  cause: reason,
                })
              : // Nothing has run against the backend yet, so a retry is safe.
                new BackendUnavailableError({
                  message,
                  action: 'The operation had not started yet. Retry.',
                  retryable: 'yes',
                  cause: reason,
                }),
          );
        }, timeoutMs);
      });

      const run = (async (): Promise<unknown> => {
        let credential: BackendCredential | undefined;
        if (tool.needsCredential) {
          credential = await deps.credentials.get(user.sub);
          if (credential === undefined) throw new LinkRequiredError();
        }

        let backendPromise: Promise<B> | undefined;
        const backend = (): Promise<B> => {
          if (!tool.needsCredential || credential === undefined) {
            return Promise.reject(
              new Error(
                `tool "${tool.name}" declared needsCredential: false but requested a backend`,
              ),
            );
          }
          backendPromise ??= (async () => deps.createBackend(credential, user))();
          return backendPromise;
        };

        const ctx: ToolContext<B> = {
          user,
          backend,
          log,
          trace: traceInfo,
          correlationId,
          signal,
        };
        executeStarted = true;
        return tool.execute(args, ctx);
      })();
      // If the timeout wins, a later rejection of `run` must not become unhandled.
      run.catch((lateErr: unknown) => {
        if (timedOut) logErrorChain(log, lateErr, {}, 'tool failed after it had timed out');
      });
      return await Promise.race([run, timeoutPromise]);
    } catch (err) {
      // A ProtocolError caught here came from tool/backend code (FastMCP validates input and
      // scopes before the handler), so it is mapped and rendered like any other error.
      let resolved = resolveError(
        err,
        tool,
        deps,
        log,
        deps.shutdownSignal?.aborted === true && !timedOut,
      );
      resolved = await withLinkUrl(resolved, sub, deps.linkIssuer, log);
      logErrorChain(log, resolved, { errorCode: resolved.code }, 'tool call failed');
      recordErrorChain(span, resolved);
      throw new RenderedToolError(
        renderError(resolved, { moduleDisplayName: deps.moduleDisplayName, correlationId }),
        { cause: resolved },
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
