import type { IncomingMessage, ServerResponse } from 'node:http';

import type { RejectionReason } from '../metrics';

/**
 * What the request handler learned about a request, filled in as it goes.
 *
 * <p>Mutated rather than returned because a request can end on any of a dozen paths, and the line
 * is written when the response closes, not where the handler returns.
 */
export interface AccessLogContext {
  source: string;
  /** Who the credential belongs to; see `CredentialIdentity`. Never the token. */
  subject?: string;
  rejection?: RejectionReason;
  session?: string;
}

/** One line of the access log. Keys are snake_case for the log pipeline's sake. */
export interface AccessLogEntry {
  time: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  /** The response closed before it was fully sent, e.g. the client hung up on a stream. */
  aborted?: true;
  source: string;
  subject?: string;
  session?: string;
  rejection?: RejectionReason;
  protocol_version?: string;
  user_agent?: string;
}

const PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The access log entry for a request whose response has closed.
 *
 * <p>The query string is dropped: nothing we serve reads one, and it is the usual place for a
 * caller to put something that should not land in a log.
 */
export function accessLogEntry(
  req: IncomingMessage,
  res: ServerResponse,
  context: AccessLogContext,
  durationMs: number,
  now: Date,
): AccessLogEntry {
  const path = (req.url ?? '/').split('?')[0];
  const protocolVersion = header(req.headers[PROTOCOL_VERSION_HEADER]);
  const userAgent = req.headers['user-agent'];
  return {
    time: now.toISOString(),
    method: req.method ?? 'GET',
    path,
    status: res.statusCode,
    duration_ms: Math.round(durationMs),
    ...(!res.writableFinished && { aborted: true }),
    source: context.source,
    ...(context.subject && { subject: context.subject }),
    ...(context.session && { session: context.session }),
    ...(context.rejection && { rejection: context.rejection }),
    ...(protocolVersion && { protocol_version: protocolVersion }),
    ...(userAgent && { user_agent: userAgent }),
  };
}
