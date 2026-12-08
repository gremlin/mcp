export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

/** An `Error` as plain data, its own properties (e.g. `statusCode`) included. */
function errorFields(error: Error): LogFields {
  return {
    ...error,
    type: error.name,
    message: error.message,
    stack: error.stack,
  };
}

/** One record as a single line of JSON. Fields cannot overwrite `time`, `level` or `msg`. */
export function formatRecord(level: LogLevel, msg: string, fields: LogFields, now: Date): string {
  const head = { time: now.toISOString(), level, msg };
  // Head first so it leads the line, and again last so a field cannot replace it.
  const record = { ...head, ...fields, ...head };
  return `${JSON.stringify(record, (_key, value: unknown) => (value instanceof Error ? errorFields(value) : value))}\n`;
}

function write(level: LogLevel) {
  return (msg: string, fields: LogFields = {}): void => {
    process.stderr.write(formatRecord(level, msg, fields, new Date()));
  };
}

/**
 * The server's only way to log.
 *
 * <p>Always stderr: in the stdio server, stdout carries the MCP protocol, and one stream for both
 * servers means no call site needs to know which one it is in.
 */
export const log = {
  debug: write('debug'),
  info: write('info'),
  warn: write('warn'),
  error: write('error'),
};
