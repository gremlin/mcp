import { type IncomingMessage, type ServerResponse } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, type AuthInfo, type JSONRPCMessage } from '@modelcontextprotocol/server';

import {
  credentialFingerprint,
  delegatedCredential,
  exchangedOnly,
  oauthCredential,
  type GremlinCredential,
} from '../auth/credential';
import { TokenExchanger } from '../auth/token-exchange';
import {
  bearerTokenFrom,
  buildChallenge,
  buildProtectedResourceMetadata,
  PROTECTED_RESOURCE_PATH,
} from '../auth/protected-resource';
import { GremlinApi, GremlinApiError } from '../client/gremlin';
import { log, logger } from '../log';
import { createMcpMetrics, type RejectionReason } from '../metrics';
import { createGremlinMcpServer } from '../server';
import { isRegisteredTool } from '../tools/index';
import { accessLogRequest, type AccessLogContext, type AccessLogRequest } from './access-log';
import { isTrustedSource, SourceRateLimiter } from './source-limits';

import type { HttpAppConfig } from '../config';

import type { McpServer } from '@modelcontextprotocol/server';

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';

const accessLog = logger('gremlin-mcp.access');

const RATE_WINDOW_MS = 60 * 1000;

/**
 * How long validation waits to learn who a credential belongs to. Only the access log reads it, so
 * a slow API must not hold up the requests waiting on the validation.
 */
const USER_LOOKUP_TIMEOUT_MS = 2000;

/**
 * How long a validation outcome is trusted before the credential is checked again.
 *
 * <p>Not an authorization cache: every tool call is still authorized by the API on its own merits.
 * Checking again re-exchanges only once the exchanged token has expired, so a token revoked at the
 * authorization server stops being accepted when its exchanged token does, within five minutes.
 */
const VALIDATION_TTL_MS = 60 * 1000;

/**
 * How long a credential that validated is remembered as known, so that re-checking it once its
 * outcome expires is not counted against its source's validation limit. As long as the hour an
 * access token lives.
 */
const KNOWN_CREDENTIAL_TTL_MS = 60 * 60 * 1000;

/**
 * Non-globally-routable ranges, which are our own infrastructure rather than a caller.
 *
 * <p>RFC 1918 private space, CGNAT, loopback, link-local, and the IPv6 equivalents.
 */
const NON_ROUTABLE = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^::1$/,
  /^f[cd][0-9a-f]{2}:/i,
  /^fe80:/i,
];

function isRoutable(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
  return bare.length > 0 && !NON_ROUTABLE.some((range) => range.test(bare));
}

/**
 * The caller's address: the rightmost globally-routable hop in `X-Forwarded-For`.
 *
 * <p>Rightmost because a caller controls what it prepends and not what the proxy in front of us
 * appends -- reading the leftmost entry would let one attacker mint a fresh identity per request
 * and never reach a limit.
 *
 * <p>Globally-routable because the rightmost hop is not necessarily the caller. Depending on how
 * this server is fronted, a load balancer may append its own private address last, and taking that
 * verbatim would collapse every caller into one bucket -- turning a per-source limit into a global
 * one that throttles all users together. Skipping non-routable hops lands on the real egress
 * address whichever topology we end up deployed behind.
 *
 * <p>Falls back to the socket address, then to a single shared bucket, so unattributable traffic is
 * bounded rather than exempt.
 */
function sourceKey(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const chain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  if (chain) {
    const hops = chain
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (isRoutable(hops[i])) return hops[i];
    }
  }
  const socketAddress = req.socket?.remoteAddress;
  return socketAddress && isRoutable(socketAddress) ? socketAddress : 'unattributed';
}

/**
 * Rejects a browser-originated request to the MCP endpoint.
 *
 * <p>The MCP HTTP transport spec requires servers to validate `Origin`. In practice this endpoint
 * is already unreachable from a page: it returns no CORS headers, and a browser will not let script
 * set an `Authorization` header cross-origin. So this is defence in depth and a spec conformance
 * item rather than a live hole -- but it is also the kind of thing directory review looks for, and
 * the cost is one header read.
 *
 * <p>Absent `Origin` is allowed: the legitimate caller is Anthropic's server, which is not a
 * browser and sends none. Any present value is refused, because there is no origin that has
 * business driving this endpoint from a page. Configurable for local development against a browser
 * MCP client.
 */
function originIsAcceptable(req: IncomingMessage, allowed: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  return allowed.includes(origin);
}

/** The OAuth access token a request presented, with the fingerprint that keys per-credential state. */
interface PresentedToken {
  token: string;
  fingerprint: string;
}

function presentedToken(req: IncomingMessage): PresentedToken | undefined {
  const token = bearerTokenFrom(req.headers.authorization);
  return token ? { token, fingerprint: credentialFingerprint(oauthCredential(token)) } : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

/**
 * Refuses a request and tells the client where to authenticate.
 *
 * <p>The body is JSON-RPC shaped because the MCP client is speaking JSON-RPC and a bare HTTP error
 * body would reach it as a parse failure rather than as an auth problem.
 */
function sendUnauthorized(
  res: ServerResponse,
  resourceUrl: string,
  options: { error?: 'invalid_token' | 'insufficient_scope'; description?: string } = {},
): void {
  sendJson(
    res,
    401,
    {
      jsonrpc: '2.0',
      error: { code: -32001, message: options.description ?? 'Authentication required' },
      id: null,
    },
    { 'WWW-Authenticate': buildChallenge(resourceUrl, options.error, options.description) },
  );
}

/**
 * A server builder, injectable so tests can observe isolation directly rather than inferring it.
 *
 * <p>Defaults to the real one. Overriding it is how the cross-tenant test asserts that two
 * credentials produce two distinct servers, which is the property that keeps one user's cached
 * responses away from another.
 */
/** Builds the server for one request, given its credential and the User-Agent its client sent. */
export type ServerFactory = (credential: GremlinCredential, clientUserAgent: string | undefined) => McpServer;

/**
 * Turns a client's access token into a credential this server may use, or explains why it cannot.
 * Injectable so tests need no network.
 *
 * <p>The outcomes stay distinct because Claude reacts to each differently; see {@link
 * ExchangeFailure}. A transport failure or a 5xx is not evidence about the token, so it must never
 * be reported as `invalid`.
 */
export type CredentialValidator = (accessToken: string) => Promise<ValidationOutcome>;

export type ValidationOutcome =
  | {
      status: 'ok';
      credential: GremlinCredential;
      /** Who the API says the user is, for the access log. Absent when it could not say. */
      user?: ApiUser;
    }
  | { status: 'invalid' }
  | { status: 'forbidden' }
  | { status: 'unavailable' };

export interface ApiUser {
  companyId: string;
  userId: string;
}

/**
 * Exchanges the client's token for one of our own, then asks who it belongs to.
 *
 * <p>The exchange is the validation: the authorization server refuses a token that is expired,
 * revoked, or minted elsewhere, so success is proof of all three without ever *using* the client's
 * credential.
 */
export function exchangeForApiCredential(exchanger: TokenExchanger, serviceUrl: string): CredentialValidator {
  return async (accessToken) => {
    const exchanged = await exchanger.exchange(accessToken);
    if (!exchanged.ok) {
      return exchanged.reason === 'invalid'
        ? { status: 'invalid' }
        : exchanged.reason === 'forbidden'
          ? { status: 'forbidden' }
          : { status: 'unavailable' };
    }

    const credential = delegatedCredential(accessToken, async (fresh) => {
      if (fresh) exchanger.forget(accessToken);
      const current = await exchanger.exchange(accessToken);
      if (!current.ok) {
        throw new GremlinApiError('Token exchange failed', {
          isInputError: false,
          statusCode: current.reason === 'invalid' ? 401 : 503,
          noRetry: current.reason !== 'unavailable',
        });
      }
      return current.accessToken;
    });

    // Only the access log reads who this is, so failing to find out is not a reason to refuse a
    // user the authorization server just accepted. Cached with the rest of the outcome, so this is
    // one call per credential per VALIDATION_TTL_MS, not one per request.
    try {
      const self = await new GremlinApi(credential, serviceUrl, { cacheResponses: false }).getSelf({
        signal: AbortSignal.timeout(USER_LOOKUP_TIMEOUT_MS),
      });
      return { status: 'ok', credential, user: { companyId: self.company_id, userId: self.user_id } };
    } catch {
      return { status: 'ok', credential };
    }
  };
}

/**
 * Calls `onRefused` when the credential's exchange is refused outright, so the client's next request
 * gets the 401 that sends it to reauthorize, rather than a tool error per call until its cached
 * validation lapses.
 */
function refusedAsInvalid(credential: GremlinCredential, onRefused: () => void): GremlinCredential {
  if (credential.kind !== 'delegated') return credential;
  return delegatedCredential(credential.value, async (fresh) => {
    try {
      return await credential.resolve(fresh);
    } catch (error) {
      if (error instanceof GremlinApiError && error.statusCode === 401) onRefused();
      throw error;
    }
  });
}

export interface McpHttpApp {
  handle: (req: IncomingMessage, res: ServerResponse) => void;
  /** Drops expired validation and credential cache entries. */
  reapCaches: () => void;
  close: () => Promise<void>;
}

/** Where a request's credential rides from the authentication above to the server factory. */
const CREDENTIAL_KEY = 'gremlinCredential';

function credentialOf(authInfo: AuthInfo | undefined): GremlinCredential {
  const credential = authInfo?.extra?.[CREDENTIAL_KEY];
  if (!credential) throw new Error('MCP request reached the server factory without a credential');
  return exchangedOnly(credential as GremlinCredential);
}

/**
 * The hosted MCP endpoint, serving protocol revision 2026-07-28 only.
 *
 * <p>The revision is stateless: every request names its protocol version and client capabilities,
 * so each one is authenticated on its own and answered by a server built for it alone. Nothing
 * about a user outlives their request here, which is what lets any replica serve any request.
 */
export function createMcpHttpApp(
  {
    config,
    createServerForCredential = (credential, clientUserAgent) =>
      createGremlinMcpServer(credential, config.serviceUrl, { perRequest: true, clientUserAgent }),
    validateCredential,
    reapCredentialCaches = () => {},
    writeAccessLog = (request) =>
      accessLog.info(`${request.method} ${request.path} ${request.status_code}`, { request }),
  }: {
    config: HttpAppConfig;
    createServerForCredential?: ServerFactory;
    validateCredential: CredentialValidator;
    /** Swept on the same tick as the validation cache; see {@link TokenExchanger.reapExpired}. */
    reapCredentialCaches?: () => void;
    /** One call per request when its response closes. Injectable so tests can read the lines. */
    writeAccessLog?: (request: AccessLogRequest) => void;
  },
): McpHttpApp {
  const telemetry = createMcpMetrics('http');

  /**
   * Validation outcomes keyed by credential fingerprint, with the time they were recorded.
   *
   * <p>Per-instance for the same reason the rate counters are.
   */
  const validated = new Map<string, { outcome: ValidationOutcome; at: number }>();
  // When each credential last validated. Kept apart from `validated` so the hour it is remembered
  // for holds a timestamp, not the credential and the client's token inside it.
  const knownSince = new Map<string, number>();
  // One validation per credential at a time: parallel first requests share it, so they cost one
  // slot of their source's limit and one exchange rather than one each.
  const validating = new Map<string, Promise<ValidationOutcome>>();

  const { trustedSources } = config;
  const validationLimiter = new SourceRateLimiter(
    RATE_WINDOW_MS,
    config.maxValidationsPerMinute,
    config.maxValidationsPerMinuteTrusted,
    trustedSources,
  );

  // A 2025-era request is answered with the unsupported-protocol-version error, which names the
  // revisions served. Those are reported here too, one line each, since every 2025 client sends one.
  const mcp = createMcpHandler(
    ({ authInfo, requestInfo }) =>
      createServerForCredential(credentialOf(authInfo), requestInfo?.headers.get('user-agent') ?? undefined),
    {
      legacy: 'reject',
      // Cut short, since the message can carry most of a 4 MiB request body.
      onerror: (error) => log.warn('MCP handler error', { reason: error.message.slice(0, 1024) }),
    },
  );

  const serveMcp = toNodeHandler(
    {
      fetch: async (request, options) => {
        const operations = telemetry.operations(isRegisteredTool);
        for (const message of jsonRpcMessages(await readJson(request.clone()))) {
          operations.received(message);
        }
        let response: Response | undefined;
        try {
          response = await mcp.fetch(request, options);
          if (!request.signal.aborted && response.headers.get('content-type')?.startsWith('application/json')) {
            for (const message of jsonRpcMessages(await readJson(response.clone()))) {
              operations.sent(message);
            }
          }
          return response;
        } finally {
          // A client that went away gets no answer, whatever the handler produced; 499 is the
          // handler's answer to a request it was closed under, at shutdown.
          if (request.signal.aborted) operations.abandon('transport_error');
          else if (response?.status === 499) operations.abandon('session_closed');
        }
      },
    },
    {
      onerror: (error) => log.error('MCP request failed', { error }),
    },
  );

  /**
   * Confirms the credential is real before anything is allocated for it.
   *
   * <p>Caching negatives as well as positives is deliberate: a flood of distinct junk tokens is the
   * case worth cheapening, and each distinct token is one upstream exchange rather than one per
   * request.
   *
   * <p>See {@link CredentialValidator} for why only a definite rejection counts as a failure.
   */
  async function identify(
    accessToken: string,
    fingerprint: string,
    source: string,
  ): Promise<ValidationOutcome | { status: 'throttled' }> {
    const cached = validated.get(fingerprint);
    if (cached && Date.now() - cached.at < VALIDATION_TTL_MS) {
      return cached.outcome;
    }
    const inFlight = validating.get(fingerprint);
    if (inFlight) return inFlight;
    // Only an unknown credential is counted, and before the call, so a source over its bound costs
    // the authorization server nothing. Re-checking a credential that validated before is a user
    // still working, not a flood: counting it would throttle every user behind one busy address.
    const known = knownSince.has(fingerprint);
    if (!known && validationLimiter.exceeded(source, Date.now())) {
      return { status: 'throttled' };
    }

    const validation = (async () => {
      const outcome = await validateCredential(accessToken);
      if (known && outcome.status === 'unavailable') {
        // A known credential is exempt so that its user keeps working, not so that its re-checks can
        // hammer an authorization server that is already failing them: count this one, and drop
        // what made it known so the next re-check is counted before it is made.
        validationLimiter.exceeded(source, Date.now());
        knownSince.delete(fingerprint);
      }
      // `unavailable` says nothing about the token, so caching it would extend an
      // authorization-server blip into a longer outage of our own.
      if (outcome.status !== 'unavailable') {
        validated.set(fingerprint, { outcome, at: Date.now() });
      }
      if (outcome.status === 'ok') knownSince.set(fingerprint, Date.now());
      else knownSince.delete(fingerprint);
      return outcome;
    })();
    validating.set(fingerprint, validation);
    try {
      return await validation;
    } finally {
      validating.delete(fingerprint);
    }
  }

  function reapCaches(): void {
    reapCredentialCaches();
    // Swept on a timer, so it cannot grow without bound under a flood of distinct tokens -- which
    // is the very traffic this cache exists to absorb.
    const now = Date.now();
    for (const [fingerprint, entry] of validated) {
      if (now - entry.at > VALIDATION_TTL_MS) validated.delete(fingerprint);
    }
    for (const [fingerprint, at] of knownSince) {
      if (now - at > KNOWN_CREDENTIAL_TTL_MS) knownSince.delete(fingerprint);
    }
  }

  async function handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    context: AccessLogContext,
    presented: PresentedToken | undefined,
  ): Promise<void> {
    const { source } = context;
    const reject = (reason: RejectionReason) => {
      context.rejection = reason;
      telemetry.rejected(reason, isTrustedSource(trustedSources, source));
    };

    if (!originIsAcceptable(req, config.allowedOrigins)) {
      reject('origin_rejected');
      sendJson(res, 403, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Origin not allowed' },
        id: null,
      });
      return;
    }

    // No credential at all. This is the discovery bootstrap: Claude's first request looks exactly
    // like this, and the challenge below is the only thing that tells it an authorization server
    // exists.
    if (!presented) {
      reject('no_token');
      sendUnauthorized(res, config.resourceUrl);
      return;
    }

    // Keyed on the client's token, so a flood of distinct junk tokens costs one exchange each
    // rather than one per request.
    const { token, fingerprint } = presented;
    const outcome = await identify(token, fingerprint, source);
    if (outcome.status === 'throttled') {
      reject('throttled_validation');
      sendJson(
        res,
        429,
        {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Too many new credentials from this source, retry shortly' },
          id: null,
        },
        { 'Retry-After': '60' },
      );
      return;
    }
    if (outcome.status === 'invalid') {
      reject('invalid_token');
      sendUnauthorized(res, config.resourceUrl, {
        error: 'invalid_token',
        description: 'The access token is expired, revoked, or was not issued for this server',
      });
      return;
    }
    if (outcome.status === 'forbidden') {
      reject('forbidden');
      sendJson(res, 403, {
        jsonrpc: '2.0',
        error: {
          code: -32003,
          message:
            'AI and MCP access is disabled for this organization by an administrator',
        },
        id: null,
      });
      return;
    }
    if (outcome.status === 'unavailable') {
      reject('auth_unavailable');
      sendJson(res, 503, {
        jsonrpc: '2.0',
        error: { code: -32002, message: 'Authorization server unavailable; retry shortly' },
        id: null,
      });
      return;
    }
    context.user = outcome.user;
    // Read by the server factory, which builds a server and API client bound to this user alone --
    // see createGremlinMcpServer for why sharing either across users cannot be done safely.
    (req as IncomingMessage & { auth?: AuthInfo }).auth = {
      token,
      clientId: '',
      scopes: [],
      extra: {
        [CREDENTIAL_KEY]: refusedAsInvalid(outcome.credential, () => {
          validated.set(fingerprint, { outcome: { status: 'invalid' }, at: Date.now() });
          knownSince.delete(fingerprint);
        }),
      },
    };
    await serveMcp(req, res);
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    // Only the path is ever read. A base built from the Host header would let a malformed one throw.
    const url = new URL(req.url ?? '/', 'http://localhost');

    // Read before routing, so every request is attributed to the token it presented, refused or not.
    const presented = presentedToken(req);
    const context: AccessLogContext = {
      path: url.pathname,
      source: sourceKey(req),
      ...(presented && { fingerprint: presented.fingerprint }),
    };
    // Health checks are the load balancer polling every few seconds, and would drown everything else.
    if (url.pathname !== HEALTH_PATH) {
      const startedAt = new Date();
      const startedAtMs = performance.now();
      // `close` rather than `finish`, so a client hanging up on a stream still gets a record.
      res.once('close', () =>
        writeAccessLog(accessLogRequest(req, res, context, startedAt, performance.now() - startedAtMs)),
      );
    }

    // Public by definition and fetched cross-origin: this document is how a client finds out how
    // to authenticate, so requiring authentication to read it would be circular.
    if (url.pathname === PROTECTED_RESOURCE_PATH) {
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' });
        res.end();
        return;
      }
      sendJson(res, 200, buildProtectedResourceMetadata(config), {
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      });
      return;
    }

    if (url.pathname === HEALTH_PATH) {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (url.pathname !== MCP_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }

    handleMcpRequest(req, res, context, presented).catch((error: unknown) => {
      log.error('request failed', { error });
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    });
  }

  return { handle, reapCaches, close: () => mcp.close() };
}

async function readJson(message: Request | Response): Promise<unknown> {
  try {
    return await message.json();
  } catch {
    return undefined;
  }
}

/** The JSON-RPC messages in a body: one, a batch, or none when it is not JSON-RPC. */
function jsonRpcMessages(body: unknown): JSONRPCMessage[] {
  const candidates = Array.isArray(body) ? body : [body];
  return candidates.filter(
    (candidate): candidate is JSONRPCMessage =>
      typeof candidate === 'object' && candidate !== null && (candidate as { jsonrpc?: unknown }).jsonrpc === '2.0',
  );
}
