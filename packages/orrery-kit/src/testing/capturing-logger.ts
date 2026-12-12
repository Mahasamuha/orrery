import type { OrreryLogger } from '../types.js';

/** One captured log call. */
export interface LogEntry {
  /** The logger method that was called. */
  level: 'debug' | 'info' | 'warn' | 'error';
  /** The message argument. */
  msg: string;
  /** Call fields with every ancestor `child()` binding merged in (call fields win). */
  fields: Record<string, unknown>;
}

/** A logger that records every call instead of writing it anywhere. */
export interface CapturingLogger {
  /** The root logger to pass to the code under test. */
  logger: OrreryLogger;
  /** Shared by the root logger and all its children. */
  entries: readonly LogEntry[];
  /** All entries as JSON lines; handy for "must not contain X" assertions. */
  dump(): string;
}

/** Creates a {@link CapturingLogger} with no entries. */
export function createCapturingLogger(): CapturingLogger {
  const entries: LogEntry[] = [];

  const make = (bindings: Record<string, unknown>): OrreryLogger => {
    const write =
      (level: LogEntry['level']) =>
      (obj: Record<string, unknown>, msg: string): void => {
        entries.push({ level, msg, fields: { ...bindings, ...obj } });
      };
    return {
      debug: write('debug'),
      info: write('info'),
      warn: write('warn'),
      error: write('error'),
      child: (more) => make({ ...bindings, ...more }),
    };
  };

  return {
    logger: make({}),
    entries,
    dump: () => entries.map((e) => JSON.stringify(e, errorReplacer)).join('\n'),
  };
}

function errorReplacer(_key: string, value: unknown): unknown {
  return value instanceof Error ? { name: value.name, message: value.message } : value;
}
