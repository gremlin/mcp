import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  createMcpHttpApp,
  type CredentialValidator,
  type ServerFactory,
  type ValidationOutcome,
} from '../../src/http/app';
import type { AccessLogRequest } from '../../src/http/access-log';
import { PROTECTED_RESOURCE_PATH } from '../../src/auth/protected-resource';
import { DEFAULT_SERVICE_URL, loadHostedConfig, type Env } from '../../src/config';

import {
  authorizationHeader,
  credentialFingerprint,
  delegatedCredential,
  oauthCredential,
} from '../../src/auth/credential';
import type { GremlinCredential } from '../../src/auth/credential';
import { createGremlinMcpServer } from '../../src/server';
import { McpServer } from '@modelcontextprotocol/server';
import { gatedServer } from './gated-server';
import { collectMetrics } from './metric-reader';

const RESOURCE = 'https://mcp.gremlin.com';
const TOKEN_A = 'gremlin_oat_user_a';
const TOKEN_B = 'gremlin_oat_user_b';

const INITIALIZE = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  },
};

/**
 * A successful validation, in the shape the app expects.
 *
 * The credential is delegated, as the real validator's always is: it is the only kind a session
 * accepts, because the token that goes upstream is always an exchanged one (design invariant 13).
 * `resolve` returns a stand-in for the exchanged token rather than calling an authorization
 * server -- no request in these tests reaches either upstream.
 */
function ok(subject: string): ValidationOutcome {
  return {
    status: 'ok',
    identity: { subject },
    credential: delegatedCredential(`client-token-for-${subject}`, async () => `exchanged-for-${subject}`),
  };
}

/** Stands up the app on a real socket, so the assertions cover actual HTTP rather than a mock. */
async function startApp(
  factory?: ServerFactory,
  // Accepts every credential by default. The real validator calls the Gremlin API, which these
  // tests must not do -- and a rejection from it would look exactly like a bug in the code under
  // test. Rejection is exercised explicitly where that is the point.
  // Each distinct token resolves to its own subject by default, which is what the production
  // validator does for distinct users. Tests that care about rotation or sharing override it.
  validateCredential: CredentialValidator = async (accessToken) => ok(`subject-for-${accessToken}`),
  // Goes through the real loader, so these tests exercise the same parsing production does.
  env: Env = {},
) {
  const { config } = loadHostedConfig({
    GREMLIN_MCP_RESOURCE_URL: RESOURCE,
    GREMLIN_MCP_OAUTH_CLIENT_ID: 'test-client',
    GREMLIN_MCP_OAUTH_CLIENT_SECRET: 'test-secret',
    ...env,
  });
  const accessLog: AccessLogRequest[] = [];
  const app = createMcpHttpApp({
    config: config.app,
    ...(factory ? { createServerForCredential: factory } : {}),
    validateCredential,
    writeAccessLog: (entry) => accessLog.push(entry),
  });
  const server: Server = createServer((req, res) => app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    app,
    origin: `http://127.0.0.1:${port}`,
    /** The access log so far. Lines are written as responses close, which can trail the fetch. */
    async accessLogOnceWritten(count: number) {
      for (let i = 0; i < 100 && accessLog.length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return accessLog;
    },
    /** Settles when the response to the next request the server receives has closed. */
    nextResponseClosed: () =>
      new Promise<void>((resolve) => server.once('request', (_req, res) => res.once('close', () => resolve()))),
    async stop() {
      await app.closeAll();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A GET with a request target and headers `fetch` will not send. Resolves to the status code. */
function rawRequest(origin: string, target: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path: target, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

function mcpRequest(
  origin: string,
  {
    token,
    sessionId,
    body = INITIALIZE,
    signal,
  }: { token?: string; sessionId?: string; body?: unknown; signal?: AbortSignal },
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['mcp-session-id'] = sessionId;

  return fetch(`${origin}/mcp`, { method: 'POST', headers, body: JSON.stringify(body), signal });
}

/** An MCP initialize arriving from `address`, as the load balancer in front of us reports it. */
function fromSource(origin: string, address: string, token: string) {
  return fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'X-Forwarded-For': address,
    },
    body: JSON.stringify(INITIALIZE),
  });
}


/**
 * A server whose one tool reports the `Authorization` header its credential actually resolves to.
 *
 * <p>Yields a few times first, the way a real tool does while its upstream call is in flight --
 * which is exactly the window in which another request on the same session can arrive.
 */
function credentialReportingServer(credential: GremlinCredential): McpServer {
  const server = new McpServer({ name: 'probe', version: '1' });
  server.registerTool(
    'whoami',
    { title: 'whoami', description: 'Reports the resolved credential', inputSchema: {} },
    async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      return { content: [{ type: 'text' as const, text: await authorizationHeader(credential) }] };
    },
  );
  return server;
}

/** The JSON-RPC payload of a response, which the SDK may send as JSON or as a single SSE event. */
async function rpcBody(response: Response): Promise<any> {
  const text = await response.text();
  const event = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(event ? event.slice(5).trim() : text);
}

const callWhoami = (id: number) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name: 'whoami', arguments: {} },
});

function deleteSession(origin: string, sessionId: string) {
  return fetch(`${origin}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_A}`, 'mcp-session-id': sessionId },
  });
}

const INITIALIZED = { jsonrpc: '2.0' as const, method: 'notifications/initialized' };

/** Initializes a session as a client does, and returns its id. */
async function openSession(origin: string): Promise<string> {
  const initialized = await mcpRequest(origin, { token: TOKEN_A });
  await initialized.text();
  const sessionId = initialized.headers.get('mcp-session-id')!;
  await (await mcpRequest(origin, { token: TOKEN_A, sessionId, body: INITIALIZED })).text();
  return sessionId;
}

const callWait = { jsonrpc: '2.0' as const, id: 2, method: 'tools/call', params: { name: 'wait', arguments: {} } };

describe('MCP HTTP app', () => {
  let harness: Awaited<ReturnType<typeof startApp>> | undefined;

  afterEach(async () => {
    await harness?.stop();
    harness = undefined;
  });

  describe('discovery bootstrap', () => {
    it('serves the metadata document without authentication', async () => {
      // Requiring a token to read the document that says how to get a token would be circular.
      harness = await startApp();

      const response = await fetch(`${harness.origin}${PROTECTED_RESOURCE_PATH}`);

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      await expect(response.json()).resolves.toMatchObject({
        authorization_servers: ['https://api.gremlin.com'],
        resource: RESOURCE,
      });
    });

    it('challenges an unauthenticated MCP request and says where to authenticate', async () => {
      // This exchange is the entire entry point to the OAuth flow: Claude's first request carries
      // no token, and this header is how it discovers the authorization server.
      harness = await startApp();

      const response = await mcpRequest(harness.origin, {});

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `resource_metadata="${RESOURCE}${PROTECTED_RESOURCE_PATH}"`,
      );
    });

    it('rejects a request carrying a browser Origin', async () => {
      // The MCP transport spec requires Origin validation. Unreachable from a page in practice --
      // no CORS headers are returned and a browser will not set Authorization cross-origin -- but
      // it is a conformance item review may look for.
      harness = await startApp();

      const response = await fetch(`${harness.origin}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TOKEN_A}`,
          Origin: 'https://attacker.test',
        },
        body: JSON.stringify(INITIALIZE),
      });

      expect(response.status).toBe(403);
      expect(harness.app.sessionCount()).toBe(0);
    });

    it('accepts a request with no Origin, which is what a server sends', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(200);
    });

    it('rejects a static API key on the hosted transport', async () => {
      harness = await startApp();

      const response = await fetch(`${harness.origin}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Key some-api-key' },
        body: JSON.stringify(INITIALIZE),
      });

      expect(response.status).toBe(401);
    });
  });

  describe('per-user isolation', () => {
    it('builds a separate server and API client for each credential', async () => {
      // The requirement, asserted directly. Tools and resources close over a GremlinApi that holds
      // both the credential and its own response cache, and that cache is keyed on URL alone -- so
      // one shared instance would answer the second user's request with the first user's teams,
      // services and reports, for the full cache TTL, with every response looking valid.
      const credentials: GremlinCredential[] = [];
      const factory = vi.fn<ServerFactory>((credential) => {
        credentials.push(credential);
        return { connect: vi.fn().mockResolvedValue(undefined) } as never;
      });

      harness = await startApp(factory);

      await mcpRequest(harness.origin, { token: TOKEN_A });
      await mcpRequest(harness.origin, { token: TOKEN_B });

      expect(factory).toHaveBeenCalledTimes(2);
      // Two distinct credentials, which is the property that keeps one user's cached responses
      // away from another. Asserted on the header each one actually presents upstream rather than
      // on its shape: the server is handed a slot-backed credential so that rotation can be
      // reflected later, and what matters is whose authority it resolves to, not how it is
      // wrapped. The exact values come from the stub validator.
      expect(await Promise.all(credentials.map(authorizationHeader))).toEqual([
        `Bearer exchanged-for-subject-for-${TOKEN_A}`,
        `Bearer exchanged-for-subject-for-${TOKEN_B}`,
      ]);
      // Distinct instances, not one memoised server handed to both.
      expect(factory.mock.results[0].value).not.toBe(factory.mock.results[1].value);
    });


    it('serves each in-flight request with the credential that request authenticated with', async () => {
      // One session, two requests overlapping while the client rotates: one began before the
      // refresh, one after. Both belong to the same user, so both are entitled to the session --
      // but they are not entitled to each other's authority. Holding the credential on the session
      // lets whichever arrived last win for both, so the request presenting a freshly narrowed
      // token executes with the older, wider one. Asserted end to end because the scoping has to
      // survive the SDK's own dispatch to reach the tool handler.
      harness = await startApp(credentialReportingServer, async (accessToken) => ({
        status: 'ok',
        identity: { subject: 'company-1:user-1' },
        credential: delegatedCredential(accessToken, async () => `exchanged<${accessToken}>`),
      }));

      const initialized = await mcpRequest(harness.origin, { token: 'gremlin_oat_before' });
      const sessionId = initialized.headers.get('mcp-session-id')!;

      const [before, after] = await Promise.all([
        mcpRequest(harness.origin, {
          token: 'gremlin_oat_before',
          sessionId,
          body: callWhoami(2),
        }).then(rpcBody),
        mcpRequest(harness.origin, {
          token: 'gremlin_oat_after',
          sessionId,
          body: callWhoami(3),
        }).then(rpcBody),
      ]);

      expect(before.result.content[0].text).toBe('Bearer exchanged<gremlin_oat_before>');
      expect(after.result.content[0].text).toBe('Bearer exchanged<gremlin_oat_after>');
    });

    it('refuses a session id presented with a different credential', async () => {
      // A session id is itself a bearer credential once established. Without this check, anyone
      // who learned one could attach to that session and act as its owner, because nothing would
      // look at the token again after initialize.
      harness = await startApp();

      const initialized = await mcpRequest(harness.origin, { token: TOKEN_A });
      const sessionId = initialized.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();

      const hijacked = await mcpRequest(harness.origin, {
        token: TOKEN_B,
        sessionId: sessionId!,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });

      expect(hijacked.status).toBe(401);
      expect(hijacked.headers.get('www-authenticate')).toContain('error="invalid_token"');
    });

    it('lets the owning credential keep using its own session', async () => {
      harness = await startApp();

      const initialized = await mcpRequest(harness.origin, { token: TOKEN_A });
      const sessionId = initialized.headers.get('mcp-session-id')!;

      const followUp = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        sessionId,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });

      expect(followUp.status).toBe(200);
    });
  });

  describe('resource exhaustion bounds', () => {
    it('refuses a session-bearing credential shape it does not issue', async () => {
      // Rejected before any session, server or API client is allocated, which is what stops an
      // attacker spending memory with arbitrary bearer values.
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { token: 'not-a-gremlin-token' });

      expect(response.status).toBe(401);
      expect(harness.app.sessionCount()).toBe(0);
    });

    it('caps new sessions per source and says to retry', async () => {
      // Session setup is the expensive path and happens before the API has validated anything, so
      // the only identity available is the caller's address.
      harness = await startApp();
      const statuses: number[] = [];

      for (let i = 0; i < 25; i++) {
        const response = await mcpRequest(harness.origin, { token: `gremlin_oat_flood_${i}` });
        statuses.push(response.status);
      }

      expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
      const limited = statuses.indexOf(429);
      // Everything after the first refusal stays refused within the window.
      expect(statuses.slice(limited).every((s) => s === 429)).toBe(true);
    });

    it('allocates nothing for a credential the API rejects', async () => {
      // A gremlin_oat_ prefix used to be enough to get an McpServer with every tool registered, a
      // GremlinApi and a response cache, parked for thirty idle minutes -- with the token unchecked
      // until the first tool call. So junk tokens could fill the table to MAX_SESSIONS and every
      // later connection got a 503, including ones that would have authenticated.
      const factory = vi.fn<ServerFactory>(
        () => ({ connect: vi.fn().mockResolvedValue(undefined) }) as never,
      );
      harness = await startApp(factory, async () => ({ status: 'invalid' }));

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
      expect(factory).not.toHaveBeenCalled();
      expect(harness.app.sessionCount()).toBe(0);
    });

    it('probes once per credential rather than once per request', async () => {
      // The flood this guards against is many distinct tokens, so each must cost one upstream
      // probe and not one per request.
      const validate = vi.fn<CredentialValidator>(async () => ok('user-a'));
      harness = await startApp(undefined, validate);

      const first = await mcpRequest(harness.origin, { token: TOKEN_A });
      const sessionId = first.headers.get('mcp-session-id')!;
      await mcpRequest(harness.origin, {
        token: TOKEN_A,
        sessionId,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });
      // A second fresh connection on the same credential.
      await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(validate).toHaveBeenCalledTimes(1);
    });

    it('lets a credential through when validation is inconclusive', async () => {
      // A transport failure or a 5xx is not evidence about the token. Treating it as a rejection
      // would lock every user out of a working connector during an API blip.
      harness = await startApp(undefined, async (accessToken) => ({
        status: 'ok',
        identity: { subject: credentialFingerprint(oauthCredential(accessToken)), unknown: true },
        credential: delegatedCredential(accessToken, async () => `exchanged-for-${accessToken}`),
      }));

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(200);
    });

    it('survives the hourly token refresh it is meant to outlast', async () => {
      // The defect this closes. The session was bound to sha256(token value), and Claude refreshes
      // its access token about hourly -- so an hour in, every legitimate session was rejected with
      // invalid_token and a fresh server, API client and cache allocated in its place. Binding to
      // the user keeps the security property and survives rotation, which is the point of having
      // refresh tokens at all.
      // Captured so the assertion can be about the authority the session exercises, not just the
      // status code. A 200 on its own passed even when the server was still authenticating with
      // the token that opened the session, because `tools/list` never reaches the Gremlin API.
      const built: GremlinCredential[] = [];
      harness = await startApp(
        (credential) => {
          built.push(credential);
          return createGremlinMcpServer(credential, DEFAULT_SERVICE_URL);
        },
        // Each token exchanges to its own upstream credential, as the real validator does.
        async (accessToken) => ({
          status: 'ok',
          identity: { subject: 'company-1:user-1' },
          credential: delegatedCredential(accessToken, async () => `exchanged-for-${accessToken}`),
        }),
      );

      const initialized = await mcpRequest(harness.origin, { token: 'gremlin_oat_before_refresh' });
      const sessionId = initialized.headers.get('mcp-session-id')!;

      expect(built).toHaveLength(1);
      expect(await authorizationHeader(built[0])).toBe('Bearer exchanged-for-gremlin_oat_before_refresh');

      const afterRefresh = await mcpRequest(harness.origin, {
        // A different token value for the same user, which is exactly what a refresh produces.
        token: 'gremlin_oat_after_refresh',
        sessionId,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });

      expect(afterRefresh.status).toBe(200);
      expect(harness.app.sessionCount()).toBe(1);

      // The session survived rotation without being rebuilt...
      expect(built).toHaveLength(1);
      // ...and the one server it kept now authenticates upstream with the token the caller is
      // currently presenting, rather than the one that opened the session. Without this the
      // session goes on acting under the first token's authority until that token expires, at
      // which point every tool call fails while the transport still answers 200.
      expect(await authorizationHeader(built[0])).toBe('Bearer exchanged-for-gremlin_oat_after_refresh');
    });

    it('attributes a source behind a private-address hop to the real caller', async () => {
      // The rightmost hop is not necessarily the caller: depending on how this server is fronted,
      // a load balancer may append its own private address last. Taking that verbatim would
      // collapse every caller into one bucket and turn a per-source limit into a global one that
      // throttles all users together.
      harness = await startApp();
      const statuses: number[] = [];

      for (let i = 0; i < 25; i++) {
        const response = await fetch(`${harness.origin}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer gremlin_oat_distinct_${i}`,
            // Distinct real callers, each behind the same private infrastructure hop.
            'X-Forwarded-For': `203.0.113.${i}, 10.0.0.5`,
          },
          body: JSON.stringify(INITIALIZE),
        });
        statuses.push(response.status);
      }

      // Each caller has its own budget, so none is refused for another's traffic.
      expect(statuses.filter((s) => s === 429).length).toBe(0);
    });

    it('caps upstream validations per source before they reach the authorization server', async () => {
      // A flood of distinct junk tokens used to cost one token exchange each, all under this
      // server's one client identity -- so one caller could spend the budget every user's exchanges
      // share. A source over its bound is refused here and the validator is never called.
      const validate = vi.fn<CredentialValidator>(async () => ({ status: 'invalid' }));
      harness = await startApp(undefined, validate, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '5' });
      const statuses: number[] = [];

      for (let i = 0; i < 12; i++) {
        const response = await fromSource(harness.origin, '203.0.113.50', `gremlin_oat_junk_${i}`);
        statuses.push(response.status);
      }

      expect(validate).toHaveBeenCalledTimes(5);
      expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
    });

    it("keeps one source's flood from throttling another source", async () => {
      // Junk is rejected; the bystander's real token is accepted.
      harness = await startApp(
        undefined,
        async (token) => (token === TOKEN_B ? ok('bystander') : { status: 'invalid' }),
        { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '3' },
      );

      for (let i = 0; i < 10; i++) {
        await fromSource(harness.origin, '203.0.113.50', `gremlin_oat_junk_${i}`);
      }
      const bystander = await fromSource(harness.origin, '203.0.113.51', TOKEN_B);

      expect(bystander.status).toBe(200);
    });

    it('never throttles a credential it has already validated', async () => {
      // Only a cache miss goes upstream, so only a miss is counted: a known user keeps working
      // even while its own source is over the bound.
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' });

      expect((await fromSource(harness.origin, '203.0.113.60', TOKEN_A)).status).toBe(200);
      await fromSource(harness.origin, '203.0.113.60', 'gremlin_oat_other_1');
      expect((await fromSource(harness.origin, '203.0.113.60', 'gremlin_oat_other_2')).status).toBe(
        429,
      );
      expect((await fromSource(harness.origin, '203.0.113.60', TOKEN_A)).status).toBe(200);
    });

    it('gives a configured trusted source a larger allowance for both bounds', async () => {
      // An LLM vendor's users all arrive from a few addresses; the ordinary bound would make them
      // throttle each other. A trusted range gets its own raised bound instead.
      harness = await startApp(undefined, undefined, {
        GREMLIN_MCP_TRUSTED_SOURCE_CIDRS: '198.51.100.0/24',
        GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2',
        GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE_TRUSTED: '30',
        GREMLIN_MCP_MAX_NEW_SESSIONS_PER_MINUTE: '2',
        GREMLIN_MCP_MAX_NEW_SESSIONS_PER_MINUTE_TRUSTED: '30',
      });
      const vendor: number[] = [];
      const other: number[] = [];

      for (let i = 0; i < 10; i++) {
        vendor.push((await fromSource(harness.origin, '198.51.100.9', `gremlin_oat_v_${i}`)).status);
        other.push((await fromSource(harness.origin, '203.0.113.70', `gremlin_oat_o_${i}`)).status);
      }

      expect(vendor.every((s) => s === 200)).toBe(true);
      expect(other.slice(2).every((s) => s === 429)).toBe(true);
    });

    it('does not count requests that reuse an established session', async () => {
      // A legitimate client makes many calls against one session and must never be throttled for
      // it; only creation is bounded.
      harness = await startApp();
      const initialized = await mcpRequest(harness.origin, { token: TOKEN_A });
      const sessionId = initialized.headers.get('mcp-session-id')!;

      for (let i = 0; i < 40; i++) {
        const response = await mcpRequest(harness.origin, {
          token: TOKEN_A,
          sessionId,
          body: { jsonrpc: '2.0', id: i + 2, method: 'tools/list', params: {} },
        });
        expect(response.status).toBe(200);
      }
    });
  });

  describe('session lifecycle', () => {
    it('reports an unknown session rather than failing opaquely', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        sessionId: 'never-issued',
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });

      expect(response.status).toBe(404);
    });

    it('reaps sessions left idle longer than the access token lives', async () => {
      harness = await startApp();

      await mcpRequest(harness.origin, { token: TOKEN_A });
      expect(harness.app.sessionCount()).toBe(1);

      // Idle past the timeout. An abandoned session must not pin a server object for longer than
      // the credential that opened it is valid.
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      harness.app.reapIdleSessions();
      vi.useRealTimers();

      expect(harness.app.sessionCount()).toBe(0);
    });
  });

  describe('metrics', () => {
    const ALLOWED_ATTRIBUTES = [
      'mcp.method.name',
      'mcp.protocol.version',
      'gen_ai.tool.name',
      'gen_ai.operation.name',
      'error.type',
      'rpc.response.status_code',
      'network.transport',
      'network.protocol.name',
      'user_agent.name',
      'gremlin.mcp.rejection.reason',
      'gremlin.mcp.source.trusted',
      'gremlin.mcp.session.end_reason',
    ];

    let collected: ReturnType<typeof collectMetrics>;

    beforeEach(() => {
      collected = collectMetrics();
    });

    afterEach(() => collected.stop());

    async function sessionEnds() {
      return (await collected.points('mcp.server.session.duration')).map((point) => ({
        reason: point.attributes['gremlin.mcp.session.end_reason'],
        count: (point.value as { count: number }).count,
      }));
    }

    it('counts each rejection by reason and whether the source is trusted', async () => {
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_TRUSTED_SOURCE_CIDRS: '203.0.113.0/24' });

      await mcpRequest(harness.origin, {});
      await fetch(`${harness.origin}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.70' },
        body: JSON.stringify(INITIALIZE),
      });
      await mcpRequest(harness.origin, { token: TOKEN_A, sessionId: 'never-issued' });

      const rejections = (await collected.points('gremlin.mcp.requests.rejected')).map((point) => ({
        ...point.attributes,
        count: point.value,
      }));
      expect(rejections).toEqual(
        expect.arrayContaining([
          { 'gremlin.mcp.rejection.reason': 'no_token', 'gremlin.mcp.source.trusted': false, count: 1 },
          { 'gremlin.mcp.rejection.reason': 'no_token', 'gremlin.mcp.source.trusted': true, count: 1 },
          {
            'gremlin.mcp.rejection.reason': 'session_not_found',
            'gremlin.mcp.source.trusted': false,
            count: 1,
          },
        ]),
      );
    });

    it('tracks active sessions and records how each one ended', async () => {
      harness = await startApp();

      const closing = await mcpRequest(harness.origin, { token: TOKEN_A });
      await mcpRequest(harness.origin, { token: TOKEN_A });
      await mcpRequest(harness.origin, { token: TOKEN_A });
      const [active] = await collected.points('gremlin.mcp.sessions.active');
      expect(active.value).toBe(3);

      await deleteSession(harness.origin, closing.headers.get('mcp-session-id')!);
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      await mcpRequest(harness.origin, { token: TOKEN_A });
      harness.app.reapIdleSessions();
      vi.useRealTimers();
      await harness.app.closeAll();

      expect((await collected.points('gremlin.mcp.sessions.active'))[0].value).toBe(0);
      expect(await sessionEnds()).toEqual(
        expect.arrayContaining([
          { reason: 'closed', count: 1 },
          { reason: 'reaped', count: 2 },
          { reason: 'shutdown', count: 1 },
        ]),
      );
    });

    it('labels no metric with a user, company, session id or token', async () => {
      harness = await startApp(credentialReportingServer);

      const initialized = await mcpRequest(harness.origin, { token: TOKEN_A });
      const sessionId = initialized.headers.get('mcp-session-id')!;
      await rpcBody(await mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: callWhoami(2) }));
      await mcpRequest(harness.origin, {});
      await deleteSession(harness.origin, sessionId);

      const attributes = await collected.attributes();
      expect(attributes.length).toBeGreaterThan(0);
      for (const recorded of attributes) {
        expect(ALLOWED_ATTRIBUTES).toEqual(expect.arrayContaining(Object.keys(recorded)));
        const values = JSON.stringify(Object.values(recorded));
        for (const identifying of [TOKEN_A, `subject-for-${TOKEN_A}`, sessionId]) {
          expect(values).not.toContain(identifying);
        }
      }
    });

    async function operations() {
      return (await collected.points('mcp.server.operation.duration')).map((point) => ({
        method: point.attributes['mcp.method.name'],
        error: point.attributes['error.type'],
      }));
    }

    /** Waits for the metric a handler records once it settles, which is after the HTTP exchange ends. */
    async function operationsOnceRecorded(count: number) {
      for (let i = 0; i < 100 && (await operations()).length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return operations();
    }

    it('records each operation a session serves', async () => {
      harness = await startApp(credentialReportingServer);

      const sessionId = await openSession(harness.origin);
      await rpcBody(await mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: callWhoami(2) }));

      expect(await operations()).toEqual([
        { method: 'initialize', error: undefined },
        { method: 'tools/call', error: undefined },
      ]);
    });

    it('records a call whose client went away as a transport error', async () => {
      const gated = gatedServer();
      harness = await startApp(() => gated.server);
      const sessionId = await openSession(harness.origin);

      const aborter = new AbortController();
      const closed = harness.nextResponseClosed();
      const call = mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: callWait, signal: aborter.signal });
      await gated.started;
      aborter.abort();
      await call.catch(() => undefined);
      // The call's response closes unfinished once the server sees the client go; only then is the
      // tool let finish, as it would after a real disconnect.
      await closed;
      gated.release();

      expect(await operationsOnceRecorded(2)).toEqual([
        { method: 'initialize', error: undefined },
        { method: 'tools/call', error: 'transport_error' },
      ]);
    });

    it('records a call cut off by its session closing', async () => {
      const gated = gatedServer();
      harness = await startApp(() => gated.server);
      const sessionId = await openSession(harness.origin);

      const call = mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: callWait });
      await gated.started;
      await (await deleteSession(harness.origin, sessionId)).text();
      gated.release();
      await call.then((response) => response.text()).catch(() => undefined);

      expect(await operationsOnceRecorded(2)).toEqual([
        { method: 'initialize', error: undefined },
        { method: 'tools/call', error: 'session_closed' },
      ]);
      expect(harness.app.sessionCount()).toBe(0);
      expect(await sessionEnds()).toEqual([{ reason: 'closed', count: 1 }]);
    });
  });
  describe('access log', () => {
    /** Validates every token as the same known user, the way the real validator does. */
    const knownUser: CredentialValidator = async () => ({
      ...ok('company-1:user-1'),
      identity: { subject: 'company-1:user-1', user: { companyId: 'company-1', userId: 'user-1' } },
    });

    it('attributes each request to its caller, user and session', async () => {
      harness = await startApp(undefined, knownUser);

      const response = await fetch(`${harness.origin}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${TOKEN_A}`,
          'X-Forwarded-For': '203.0.113.9',
          'User-Agent': 'probe/1.0',
        },
        body: JSON.stringify(INITIALIZE),
      });
      await response.text();
      const sessionId = response.headers.get('mcp-session-id')!;
      await (await deleteSession(harness.origin, sessionId)).text();

      const [initialize, closed] = await harness.accessLogOnceWritten(2);
      expect(initialize).toMatchObject({
        method: 'POST',
        path: '/mcp',
        status_code: 200,
        source: 'MCP_SERVER',
        auth_type: 'OAUTH_TOKEN',
        company_id: 'company-1',
        user_id: 'user-1',
        mcp_session_id: sessionId,
        remote_address: '203.0.113.9',
        request_headers: { 'user-agent': ['probe/1.0'], 'x-forwarded-for': ['203.0.113.9'] },
      });
      expect(initialize.latency).toBeGreaterThanOrEqual(0);
      expect(Date.parse(initialize.start_time)).not.toBeNaN();
      expect(initialize).not.toHaveProperty('aborted');
      expect(initialize).not.toHaveProperty('access_denied_reason');
      expect(initialize).not.toHaveProperty('credential_fingerprint');
      expect(closed).toMatchObject({ method: 'DELETE', status_code: 200, mcp_session_id: sessionId });
    });

    it('falls back to the credential fingerprint when the API cannot say who the user is', async () => {
      harness = await startApp(undefined, async () => ok('fingerprint-1'));

      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(entry).toMatchObject({ credential_fingerprint: 'fingerprint-1' });
      expect(entry).not.toHaveProperty('company_id');
    });

    it('records why a request was refused', async () => {
      harness = await startApp(undefined, async () => ({ status: 'invalid' }));

      await (await mcpRequest(harness.origin, {})).text();
      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();

      const entries = await harness.accessLogOnceWritten(2);
      expect(
        entries.map(({ status_code, access_denied_reason, auth_type, company_id }) => ({
          status_code,
          access_denied_reason,
          auth_type,
          company_id,
        })),
      ).toEqual([
        { status_code: 401, access_denied_reason: 'no_token', auth_type: undefined, company_id: undefined },
        { status_code: 401, access_denied_reason: 'invalid_token', auth_type: 'OAUTH_TOKEN', company_id: undefined },
      ]);
    });

    it('attributes a refused request to the token and session it presented', async () => {
      harness = await startApp();

      await (await fetch(`${harness.origin}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          'mcp-session-id': 'presented-session',
          Origin: 'https://attacker.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(INITIALIZE),
      })).text();
      await (await mcpRequest(harness.origin, { sessionId: 'presented-session' })).text();

      const entries = await harness.accessLogOnceWritten(2);
      expect(
        entries.map(({ access_denied_reason, auth_type, mcp_session_id }) => ({
          access_denied_reason,
          auth_type,
          mcp_session_id,
        })),
      ).toEqual([
        { access_denied_reason: 'origin_rejected', auth_type: 'OAUTH_TOKEN', mcp_session_id: 'presented-session' },
        { access_denied_reason: 'no_token', auth_type: undefined, mcp_session_id: 'presented-session' },
      ]);
    });

    it('never writes the token', async () => {
      harness = await startApp(undefined, async () => ({ status: 'invalid' }));

      await (await fetch(`${harness.origin}/mcp?access_token=${TOKEN_B}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(INITIALIZE),
      })).text();

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(entry.path).toBe('/mcp');
      expect(JSON.stringify(entry)).not.toContain(TOKEN_A);
      expect(JSON.stringify(entry)).not.toContain(TOKEN_B);
    });

    it('logs the routed path, not credentials in an absolute-form target', async () => {
      harness = await startApp();

      const status = await rawRequest(harness.origin, 'http://user:secret@example.test/nope?q=1');

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(status).toBe(404);
      expect(entry.path).toBe('/nope');
      expect(JSON.stringify(entry)).not.toContain('secret');
    });

    it('survives a malformed Host header', async () => {
      harness = await startApp();

      const status = await rawRequest(harness.origin, '/nope', { Host: '[::1' });

      expect(status).toBe(404);
      expect(await rawRequest(harness.origin, '/nope')).toBe(404);
    });

    it('marks a response the client hung up on', async () => {
      const gated = gatedServer();
      harness = await startApp(() => gated.server);
      const sessionId = await openSession(harness.origin);

      const aborter = new AbortController();
      const closed = harness.nextResponseClosed();
      const call = mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: callWait, signal: aborter.signal });
      await gated.started;
      aborter.abort();
      await call.catch(() => undefined);
      // Released only once the server has seen the client go, or the tool can win the race.
      await closed;
      gated.release();

      const entries = await harness.accessLogOnceWritten(3);
      expect(entries[2]).toMatchObject({ mcp_session_id: sessionId, aborted: true });
    });

    it('leaves health checks out', async () => {
      harness = await startApp();

      await (await fetch(`${harness.origin}/healthz`)).text();
      await (await fetch(`${harness.origin}/nope`)).text();

      const entries = await harness.accessLogOnceWritten(1);
      expect(entries.map(({ path, status_code, remote_address }) => ({ path, status_code, remote_address }))).toEqual([
        { path: '/nope', status_code: 404, remote_address: 'unattributed' },
      ]);
    });
  });

  describe('elicitation on a session', () => {
    /** A server whose one tool, `confirm`, asks the client and reports what it answered. */
    function confirmingServer(): McpServer {
      const server = new McpServer({ name: 'confirming', version: '1' });
      server.registerTool('confirm', { title: 'confirm', description: 'Asks the client', inputSchema: {} }, async () => {
        const answer = await server.server.elicitInput({
          message: 'Proceed?',
          requestedSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'] },
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }] };
      });
      return server;
    }

    /** Yields each JSON-RPC message of an SSE response as it arrives. */
    async function* sseMessages(response: Response): AsyncGenerator<any> {
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffered += value;
        let end;
        while ((end = buffered.indexOf('\n\n')) !== -1) {
          const data = buffered
            .slice(0, end)
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('');
          buffered = buffered.slice(end + 2);
          if (data) yield JSON.parse(data);
        }
      }
    }

    /** The next message, or a failure naming what never arrived, well before the test timeout. */
    async function next(messages: AsyncGenerator<any>, what: string): Promise<any> {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no ${what} within 5s`)), 5000);
      });
      try {
        return (await Promise.race([messages.next(), late])).value;
      } finally {
        clearTimeout(timer);
      }
    }

    it.each([
      ['accepts', { action: 'accept', content: { confirmed: true } }],
      ['declines', { action: 'decline' }],
    ])('carries the request to the client and its answer back to the call when the client %s', async (_label, answer) => {
      harness = await startApp(confirmingServer);
      const initialized = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        body: { ...INITIALIZE, params: { ...INITIALIZE.params, capabilities: { elicitation: {} } } },
      });
      await initialized.text();
      const sessionId = initialized.headers.get('mcp-session-id')!;
      await (await mcpRequest(harness.origin, { token: TOKEN_A, sessionId, body: INITIALIZED })).text();

      // A real client opens the standalone stream, which is where a request not tied to a call goes.
      const standalone = await fetch(`${harness.origin}/mcp`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${TOKEN_A}`, Accept: 'text/event-stream', 'mcp-session-id': sessionId },
      });
      const pushed = sseMessages(standalone);
      const call = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        sessionId,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'confirm', arguments: {} } },
      });
      expect(call.headers.get('content-type')).toBe('text/event-stream');
      const messages = sseMessages(call);

      const asked = await next(pushed, 'elicitation request on the standalone stream');
      expect(asked).toMatchObject({ jsonrpc: '2.0', method: 'elicitation/create', params: { message: 'Proceed?' } });
      const replied = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        sessionId,
        body: { jsonrpc: '2.0', id: asked.id, result: answer },
      });
      expect(replied.status).toBe(202);

      const result = await next(messages, 'tool result on the call stream');
      expect(result).toEqual({
        jsonrpc: '2.0',
        id: 2,
        result: { content: [{ type: 'text', text: JSON.stringify(answer) }] },
      });
    });
  });

  /**
   * Pins the HTTP an existing client receives on a session: status, the headers a client reads,
   * and the raw body, including SSE framing. A diff here is a compatibility change to review, not a
   * fixture to regenerate.
   */
  describe('HTTP framing on a session', () => {
    const FRAMING_HEADERS = ['content-type', 'cache-control', 'allow', 'mcp-session-id'];

    /** A POST with headers or a body `mcpRequest` would not send. */
    function rawPost(origin: string, headers: Record<string, string>, body: string) {
      return fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN_A}`, ...headers },
        body,
      });
    }

    async function framing(response: Response, sessionId?: string) {
      const redact = (text: string) => (sessionId ? text.split(sessionId).join('<session id>') : text);
      const headers: Record<string, string> = {};
      for (const name of FRAMING_HEADERS) {
        const value = response.headers.get(name);
        if (value !== null) headers[name] = name === 'mcp-session-id' ? '<session id>' : value;
      }
      return { status: response.status, headers, body: redact(await response.text()) };
    }

    const onSession = (body: unknown) => (origin: string, sessionId: string) =>
      mcpRequest(origin, { token: TOKEN_A, sessionId, body });

    it('answers initialize the same way', async () => {
      harness = await startApp(credentialReportingServer);
      const response = await mcpRequest(harness.origin, { token: TOKEN_A });
      expect(response.headers.get('mcp-session-id')).toMatch(/^[0-9a-f-]{36}$/);
      expect(await framing(response)).toMatchSnapshot();
    });

    it.each<[string, (origin: string, sessionId: string) => Promise<Response>]>([
      ['the initialized notification', onSession(INITIALIZED)],
      ['a tool call', onSession(callWhoami(2))],
      [
        'a batch of two requests',
        onSession([
          { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 4, method: 'ping' },
        ]),
      ],
      [
        'a POST that accepts only JSON',
        (origin, sessionId) =>
          rawPost(
            origin,
            { 'Content-Type': 'application/json', Accept: 'application/json', 'mcp-session-id': sessionId },
            JSON.stringify(callWhoami(5)),
          ),
      ],
      [
        'a POST with a non-JSON content type',
        (origin, sessionId) =>
          rawPost(
            origin,
            { 'Content-Type': 'text/plain', Accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId },
            JSON.stringify(callWhoami(6)),
          ),
      ],
      [
        'malformed JSON',
        (origin, sessionId) =>
          rawPost(
            origin,
            { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId },
            '{"jsonrpc":',
          ),
      ],
      ['a second initialize on the session', onSession(INITIALIZE)],
      [
        'an unsupported protocol version header',
        (origin, sessionId) =>
          rawPost(
            origin,
            {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'mcp-session-id': sessionId,
              'mcp-protocol-version': '1999-01-01',
            },
            JSON.stringify(callWhoami(7)),
          ),
      ],
      [
        'a request with no session id',
        (origin) => mcpRequest(origin, { token: TOKEN_A, body: { jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} } }),
      ],
      ['DELETE of the session', deleteSession],
      [
        'a request after DELETE',
        async (origin, sessionId) => {
          await (await deleteSession(origin, sessionId)).text();
          return onSession(callWhoami(9))(origin, sessionId);
        },
      ],
      [
        'an unsupported method',
        (origin, sessionId) =>
          fetch(`${origin}/mcp`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${TOKEN_A}`, 'mcp-session-id': sessionId },
          }),
      ],
    ])('answers %s the same way', async (_label, send) => {
      harness = await startApp(credentialReportingServer);
      const sessionId = await openSession(harness.origin);
      expect(await framing(await send(harness.origin, sessionId), sessionId)).toMatchSnapshot();
    });

    it('opens the standalone event stream the same way', async () => {
      harness = await startApp(credentialReportingServer);
      const sessionId = await openSession(harness.origin);
      const aborter = new AbortController();
      const response = await fetch(`${harness.origin}/mcp`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${TOKEN_A}`, Accept: 'text/event-stream', 'mcp-session-id': sessionId },
        signal: aborter.signal,
      });
      const { status, headers } = await framing(new Response(null, response), sessionId);
      aborter.abort();
      expect({ status, headers }).toMatchSnapshot();
    });
  });
});
