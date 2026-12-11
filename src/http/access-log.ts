import type { IncomingMessage, ServerResponse } from 'node:http';

import type { RejectionReason } from '../metrics';
import { SERVER_VERSION } from '../server';

import type { CredentialIdentity } from './app';

/**
 * What the request handler learned about a request, filled in as it goes.
 *
 * <p>Mutated rather than returned because a request can end on any of a dozen paths, and the record
 * is written when the response closes, not where the handler returns.
 */
export interface AccessLogContext {
  /**
   * The path as routed. Not `req.url`, which for an absolute-form target (`GET http://user:pw@host/mcp`)
   * still carries the authority, and always carries the query string.
   */
  path: string;
  /** The caller's address, as rate limiting resolves it. */
  source: string;
  /** Set once the request presents an OAuth access token. */
  authenticated?: true;
  identity?: CredentialIdentity;
  rejection?: RejectionReason;
  session?: string;
}

/**
 * The `request` object of an access log record.
 *
 * <p>Keys match the Gremlin API's `AccessLogFilter` records wherever the meaning does, so one
 * Observe dataset reads both. The rest are this server's own.
 */
export interface AccessLogRequest {
  method: string;
  path: string;
  status_code: number;
  /** Milliseconds. */
  latency: number;
  start_time: string;
  source: 'MCP_SERVER';
  source_version: string;
  request_headers: Record<string, string[]>;
  auth_type?: 'OAUTH_TOKEN';
  company_id?: string;
  user_id?: string;
  /** Who the session is bound to when the API could not say who the user is. */
  credential_fingerprint?: string;
  access_denied_reason?: RejectionReason;
  mcp_session_id?: string;
  remote_address: string;
  /** The response closed before it was fully sent, e.g. the client hung up on a stream. */
  aborted?: true;
}

/** The only headers logged. Never `authorization`, which carries the token. */
const LOGGED_HEADERS = ['user-agent', 'mcp-protocol-version', 'origin', 'x-forwarded-for'];

function loggedHeaders(req: IncomingMessage): Record<string, string[]> {
  const logged: Record<string, string[]> = {};
  for (const name of LOGGED_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) logged[name] = Array.isArray(value) ? value : [value];
  }
  return logged;
}

/** The access log record for a request whose response has closed. */
export function accessLogRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: AccessLogContext,
  startedAt: Date,
  durationMs: number,
): AccessLogRequest {
  const user = context.identity?.user;
  return {
    method: req.method ?? 'GET',
    path: context.path,
    status_code: res.statusCode,
    latency: Math.round(durationMs),
    start_time: startedAt.toISOString(),
    source: 'MCP_SERVER',
    source_version: SERVER_VERSION,
    request_headers: loggedHeaders(req),
    ...(context.authenticated && { auth_type: 'OAUTH_TOKEN' }),
    ...(user && { company_id: user.companyId, user_id: user.userId }),
    ...(context.identity && !user && { credential_fingerprint: context.identity.subject }),
    ...(context.rejection && { access_denied_reason: context.rejection }),
    ...(context.session && { mcp_session_id: context.session }),
    remote_address: context.source,
    ...(!res.writableFinished && { aborted: true }),
  };
}
