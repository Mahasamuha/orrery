import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { OrreryError } from './errors/index.js';
import type { SchemaOutput, ToolAnnotations, ToolContext } from './types.js';

/**
 * Base class for a tool. `I` is the input schema (any Standard Schema), `B` the module's
 * backend client type.
 */
export abstract class OrreryTool<I extends StandardSchemaV1 = StandardSchemaV1, B = unknown> {
  /** MCP tool name, unique within the module: 1-128 of letters, digits, `_`, `.` and `-`. */
  abstract readonly name: string;
  /** What the tool does, written for the model that decides when to call it. */
  abstract readonly description: string;
  /** Human-readable display title; clients fall back to `name` when unset. */
  readonly title?: string;
  /** Schema for the tool's arguments. `execute` receives its parsed output. */
  abstract readonly input: I;
  /** Schema for structured output, advertised to clients. Unset: no output schema. */
  readonly output?: StandardSchemaV1;
  /** MCP hints about the tool's behaviour (read-only, destructive, ...). */
  readonly annotations?: ToolAnnotations;
  /** Scopes the caller must hold; non-empty, each declared by the owning module. */
  abstract readonly requiredScopes: readonly string[];
  /** Whether the tool needs a linked backend credential. */
  readonly needsCredential: boolean = true;
  /**
   * Milliseconds; enforced by the kit (covers credential lookup and execute), never passed to
   * FastMCP. Defaults to 30_000 when unset; at most 2_147_483_647.
   */
  readonly timeout?: number;

  /**
   * The tool body: runs with parsed `input` and returns the result sent to the model.
   * Throw to fail; the kit maps and renders errors (see `mapError`).
   */
  abstract execute(input: SchemaOutput<I>, ctx: ToolContext<B>): Promise<unknown>;

  /** Tool-level error mapping; return undefined for errors you don't recognise. */
  mapError?(err: unknown): OrreryError | undefined;
}
