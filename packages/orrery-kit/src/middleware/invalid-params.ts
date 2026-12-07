/**
 * Rewrites FastMCP's path-less `Validation failed: ...` InvalidParams errors into a message the
 * model can act on: which argument, what it sent, what was expected, an example.
 *
 * FastMCP validates input inside the middleware chain and drops issue paths, so on failure we
 * re-validate the same arguments with the same schema to recover them. Rewrite-only: any other
 * error passes through untouched.
 */
import type { Middleware } from '@prefecthq/fastmcp-ts/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec';

const MAX_RECEIVED_LENGTH = 80;

type Path = readonly (PropertyKey | StandardSchemaV1.PathSegment)[];
type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null;
}

function segmentKey(segment: PropertyKey | StandardSchemaV1.PathSegment): PropertyKey {
  return typeof segment === 'object' ? segment.key : segment;
}

function keyText(key: PropertyKey): string {
  return typeof key === 'symbol' ? key.toString() : String(key);
}

function formatPath(path: Path | undefined): string {
  if (path === undefined || path.length === 0) return '(root)';
  let out = '';
  for (const segment of path) {
    const key = segmentKey(segment);
    if (typeof key === 'number') out += `[${String(key)}]`;
    else out += out === '' ? keyText(key) : `.${keyText(key)}`;
  }
  return out;
}

interface Lookup {
  readonly found: boolean;
  readonly value?: unknown;
}

function lookup(root: unknown, path: Path | undefined): Lookup {
  let current: unknown = root;
  for (const segment of path ?? []) {
    const key = segmentKey(segment);
    if (!isRecord(current) || !Object.hasOwn(current, key)) return { found: false };
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current === undefined ? { found: false } : { found: true, value: current };
}

function describeReceived(found: Lookup): string {
  if (!found.found) return 'missing';
  let json: string | undefined;
  try {
    json = JSON.stringify(found.value);
  } catch {
    json = undefined;
  }
  const text = json ?? String(found.value);
  return text.length > MAX_RECEIVED_LENGTH ? `${text.slice(0, MAX_RECEIVED_LENGTH)}…` : text;
}

function hasJsonSchema(
  schema: StandardSchemaV1,
): schema is StandardSchemaV1 & StandardJSONSchemaV1 {
  return 'jsonSchema' in schema['~standard'];
}

function inputJsonSchema(schema: StandardSchemaV1): JsonObject | undefined {
  if (!hasJsonSchema(schema)) return undefined;
  try {
    return schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  } catch {
    return undefined;
  }
}

/** Walks `properties` / `items` / `prefixItems` along the path; undefined if it can't follow. */
function schemaAt(root: JsonObject, path: Path | undefined): JsonObject | undefined {
  let node: JsonObject = root;
  for (const segment of path ?? []) {
    const key = segmentKey(segment);
    let next: unknown;
    if (typeof key === 'string' && isRecord(node['properties'])) {
      next = node['properties'][key];
    } else if (typeof key === 'number') {
      const prefix = node['prefixItems'];
      next =
        Array.isArray(prefix) && key < prefix.length ? (prefix[key] as unknown) : node['items'];
    }
    if (!isRecord(next)) return undefined;
    node = next;
  }
  return node;
}

function jsonText(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function expectedHint(node: JsonObject): string | undefined {
  const values = node['enum'];
  if (Array.isArray(values) && values.length > 0) {
    return `one of ${values.map((v) => jsonText(v) ?? String(v)).join(', ')}`;
  }
  const type = node['type'];
  const typeText = Array.isArray(type)
    ? type.map(String).join(' | ')
    : typeof type === 'string'
      ? type
      : undefined;
  if (typeText === undefined) return undefined;
  const format = node['format'];
  return typeof format === 'string' ? `${typeText} (${format})` : typeText;
}

function exampleHint(node: JsonObject): string | undefined {
  const examples = node['examples'];
  if (Array.isArray(examples) && examples.length > 0) return jsonText(examples[0]);
  return 'default' in node ? jsonText(node['default']) : undefined;
}

function formatIssue(
  issue: StandardSchemaV1.Issue,
  args: unknown,
  jsonSchema: JsonObject | undefined,
): string {
  let line = `- ${formatPath(issue.path)}: ${issue.message}; received ${describeReceived(lookup(args, issue.path))}`;
  const node = jsonSchema === undefined ? undefined : schemaAt(jsonSchema, issue.path);
  if (node !== undefined) {
    const expected = expectedHint(node);
    if (expected !== undefined) line += `; expected ${expected}`;
    const example = exampleHint(node);
    if (example !== undefined) line += `; example: ${example}`;
  }
  return line;
}

function isInvalidParams(err: unknown): err is ProtocolError {
  return err instanceof ProtocolError && err.code === (ProtocolErrorCode.InvalidParams as number);
}

export function createInvalidParamsMiddleware(
  lookupInputSchema: (toolName: string) => StandardSchemaV1 | undefined,
): Middleware {
  return {
    async onCallTool(ctx, next) {
      try {
        return await next();
      } catch (err) {
        if (!isInvalidParams(err)) throw err;
        const request = ctx.request as { name: string; arguments?: Record<string, unknown> };
        const schema = lookupInputSchema(request.name);
        if (schema === undefined) throw err;
        const args = request.arguments ?? {};
        const result = await schema['~standard'].validate(args);
        const issues = result.issues;
        if (issues === undefined || issues.length === 0) throw err;

        const jsonSchema = inputJsonSchema(schema);
        const message = [
          `Invalid arguments for tool "${request.name}":`,
          ...issues.map((issue) => formatIssue(issue, args, jsonSchema)),
          'Fix these arguments and call the tool again.',
        ].join('\n');
        const rewritten = new ProtocolError(ProtocolErrorCode.InvalidParams, message, err.data);
        // ProtocolError's constructor takes no options, so attach the cause by hand.
        Object.defineProperty(rewritten, 'cause', {
          value: err,
          enumerable: false,
          writable: true,
          configurable: true,
        });
        throw rewritten;
      }
    },
  };
}
