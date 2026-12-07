import type { OrreryLogger } from '../types.js';

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  /** Call fields with every ancestor `child()` binding merged in (call fields win). */
  fields: Record<string, unknown>;
}

export interface CapturingLogger {
  logger: OrreryLogger;
  /** Shared by the root logger and all its children. */
  entries: readonly LogEntry[];
  /** All entries as JSON lines; handy for "must not contain X" assertions. */
  dump(): string;
}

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
