import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { MiddlewareContext } from '@prefecthq/fastmcp-ts/server';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createInvalidParamsMiddleware } from './invalid-params.js';

const schema = z.object({
  title: z.string().meta({ examples: ['Buy milk'] }),
  priority: z.enum(['low', 'high']).default('low'),
  due: z.object({ date: z.string(), tags: z.array(z.number()) }),
});

function ctxFor(
  args: Record<string, unknown> | undefined,
  name = 'create_task',
): MiddlewareContext {
  const request = args === undefined ? { name } : { name, arguments: args };
  return { method: 'tools/call', request, mcpContext: {} } as unknown as MiddlewareContext;
}

function originalError(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Validation failed: whatever');
}

async function run(
  args: Record<string, unknown> | undefined,
  thrown: Error,
  lookup: (name: string) => StandardSchemaV1 | undefined = () => schema,
): Promise<unknown> {
  const mw = createInvalidParamsMiddleware(lookup);
  try {
    await mw.onCallTool?.(ctxFor(args), () => Promise.reject(thrown));
  } catch (err) {
    return err;
  }
  throw new Error('expected middleware to throw');
}

describe('createInvalidParamsMiddleware', () => {
  it('passes successful results through', async () => {
    const mw = createInvalidParamsMiddleware(() => schema);
    await expect(mw.onCallTool?.(ctxFor({}), () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('rewrites with paths, received values, hints and examples', async () => {
    const original = originalError();
    const err = await run({ title: 5, priority: 'urgent', due: { tags: [1, 'x'] } }, original);

    expect(err).toBeInstanceOf(ProtocolError);
    const pe = err as ProtocolError;
    expect(pe.code).toBe(ProtocolErrorCode.InvalidParams);
    expect(pe.cause).toBe(original);
    const lines = pe.message.split('\n');
    expect(lines[0]).toBe('Invalid arguments for tool "create_task":');
    expect(lines.at(-1)).toBe('Fix these arguments and call the tool again.');
    expect(pe.message).toMatch(/- title: .*; received 5; expected string; example: "Buy milk"/);
    expect(pe.message).toMatch(
      /- priority: .*; received "urgent"; expected one of "low", "high"; example: "low"/,
    );
    expect(pe.message).toMatch(/- due\.date: .*; received missing; expected string/);
    expect(pe.message).toMatch(/- due\.tags\[1\]: .*; received "x"; expected number/);
  });

  it('uses (root) for an empty path and missing when arguments are absent', async () => {
    const err = (await run(undefined, originalError(), () =>
      z.object({ a: z.string() }).strict(),
    )) as ProtocolError;
    expect(err.message).toMatch(/- a: .*; received missing/);
    const root = (await run({}, originalError(), () => z.string())) as ProtocolError;
    expect(root.message).toMatch(/- \(root\): .*; received \{\}/);
  });

  it('preserves original error data', async () => {
    const original = new ProtocolError(ProtocolErrorCode.InvalidParams, 'x', { k: 1 });
    const err = (await run({}, original)) as ProtocolError;
    expect(err.data).toEqual({ k: 1 });
  });

  it('truncates long received values', async () => {
    const long = (await run(
      { title: 5, due: { date: 'y'.repeat(500), tags: 'z'.repeat(500) } },
      originalError(),
    )) as ProtocolError;
    const tagsLine = long.message.split('\n').find((l) => l.startsWith('- due.tags')) ?? '';
    const received = /; received (.*?)(?:;|$)/.exec(tagsLine)?.[1] ?? '';
    expect(received.endsWith('…')).toBe(true);
    expect(received.length).toBe(81);
    expect(long.message).not.toContain('z'.repeat(100));
  });

  it('still rewrites, without hints, when jsonSchema conversion throws', async () => {
    const base = z.object({ n: z.number() });
    const throwing: StandardSchemaV1 = {
      '~standard': {
        ...base['~standard'],
        jsonSchema: {
          input: () => {
            throw new Error('nope');
          },
          output: () => {
            throw new Error('nope');
          },
        },
      } as StandardSchemaV1['~standard'],
    };
    const err = (await run({ n: 'a' }, originalError(), () => throwing)) as ProtocolError;
    expect(err.message).toMatch(/- n: .*; received "a"$/m);
    expect(err.message).not.toContain('; expected');
  });

  it('still rewrites schemas that lack Standard JSON Schema', async () => {
    const plain: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ issues: [{ message: 'bad', path: ['a', { key: 0 }] }] }),
      },
    };
    const err = (await run({ a: [7] }, originalError(), () => plain)) as ProtocolError;
    expect(err.message).toContain('- a[0]: bad; received 7\n');
  });

  it('supports async validators', async () => {
    const asyncSchema: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => Promise.resolve({ issues: [{ message: 'bad', path: ['q'] }] }),
      },
    };
    const err = (await run({}, originalError(), () => asyncSchema)) as ProtocolError;
    expect(err.message).toContain('- q: bad; received missing');
  });

  it('rethrows the original when the tool is unknown', async () => {
    const original = originalError();
    expect(await run({}, original, () => undefined)).toBe(original);
  });

  it('rethrows the original when re-validation finds no issues', async () => {
    const original = originalError();
    const valid = { title: 't', due: { date: 'd', tags: [] } };
    expect(await run(valid, original)).toBe(original);
  });

  it('passes other ProtocolErrors and plain errors through as the same instance', async () => {
    const other = new ProtocolError(ProtocolErrorCode.InternalError, 'boom');
    expect(await run({}, other)).toBe(other);
    const plain = new Error('Validation failed: nope');
    expect(await run({}, plain)).toBe(plain);
  });
});
