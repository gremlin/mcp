export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

/** An `Error` as plain data, its own properties (e.g. `statusCode`) included. */
function errorFields(error: Error): LogFields {
  return {
    ...error,
    name: error.name,
    message: error.message,
    stack: error.stack,
    // Not enumerable, so the spread misses it, and it is where `fetch failed` keeps the reason.
    ...(error.cause !== undefined && { cause: error.cause }),
  };
}

/**
 * One record as a single line of JSON, in the Logstash Logback encoder's shape that Gremlin's other
 * services log in, so the same pipeline and Observe datasets read both. Fields cannot overwrite the
 * envelope.
 */
export function formatRecord(
  logger: string,
  level: LogLevel,
  message: string,
  fields: LogFields,
  now: Date,
): string {
  const head = {
    '@timestamp': now.toISOString(),
    '@version': '1',
    level: level.toUpperCase(),
    logger,
    message,
  };
  // Head first so it leads the line, and again last so a field cannot replace it.
  const record = { ...head, ...fields, ...head };
  try {
    return `${JSON.stringify(record, (_key, value: unknown) => (value instanceof Error ? errorFields(value) : value))}\n`;
  } catch (error) {
    // A circular or `bigint` field. Logging is often the last thing an error handler does before it
    // answers, so it must not throw: keep the record, lose the fields.
    return `${JSON.stringify({ ...head, log_format_error: String(error) })}\n`;
  }
}

export type Logger = Record<LogLevel, (message: string, fields?: LogFields) => void>;

/**
 * A logger whose records carry `name` as their `logger`.
 *
 * <p>Always stderr: in the stdio server, stdout carries the MCP protocol, and one stream for both
 * servers means no call site needs to know which one it is in.
 */
export function logger(name: string): Logger {
  const at =
    (level: LogLevel) =>
    (message: string, fields: LogFields = {}): void => {
      process.stderr.write(formatRecord(name, level, message, fields, new Date()));
    };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

/** The server's own log. */
export const log = logger('gremlin-mcp');
