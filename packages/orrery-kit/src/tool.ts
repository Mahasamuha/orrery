import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { OrreryError } from './errors/index.js';
import type { SchemaOutput, ToolAnnotations, ToolContext } from './types.js';

/**
 * Base class for a tool. `I` is the input schema (any Standard Schema), `B` the module's
 * backend client type.
 */
export abstract class OrreryTool<I extends StandardSchemaV1 = StandardSchemaV1, B = unknown> {
  abstract readonly name: string;
  abstract readonly description: string;
  readonly title?: string;
  abstract readonly input: I;
  readonly output?: StandardSchemaV1;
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

  abstract execute(input: SchemaOutput<I>, ctx: ToolContext<B>): Promise<unknown>;

  /** Tool-level error mapping; return undefined for errors you don't recognise. */
  mapError?(err: unknown): OrreryError | undefined;
}
