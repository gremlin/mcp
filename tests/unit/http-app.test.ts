import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { inputRequired, inputResponse, McpServer } from '@modelcontextprotocol/server';

import {
  createMcpHttpApp,
  exchangeForApiCredential,
  type CredentialValidator,
  type ServerFactory,
  type ValidationOutcome,
} from '../../src/http/app';
import type { AccessLogRequest } from '../../src/http/access-log';
import { PROTECTED_RESOURCE_PATH } from '../../src/auth/protected-resource';
import { DEFAULT_SERVICE_URL, loadHostedConfig, type Env } from '../../src/config';
import { authorizationHeader, credentialFingerprint, delegatedCredential, oauthCredential } from '../../src/auth/credential';
import { GremlinApi, GremlinApiError } from '../../src/client/gremlin';
import { TokenExchanger } from '../../src/auth/token-exchange';
import type { GremlinCredential } from '../../src/auth/credential';
import { createGremlinMcpServer } from '../../src/server';
import { gatedServer } from './gated-server';
import { collectMetrics } from './metric-reader';
import { stderrRecords } from './stderr-records';

const RESOURCE = 'https://mcp.gremlin.com';
const TOKEN_A = 'gremlin_oat_user_a';
const TOKEN_B = 'gremlin_oat_user_b';
const REVISION = '2026-07-28';

/** The per-request `_meta` envelope every 2026-07-28 request carries in place of a session. */
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': REVISION,
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

function rpc(id: number, method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0' as const, id, method, params: { ...params, _meta: ENVELOPE } };
}

const LIST_TOOLS = rpc(1, 'tools/list');
const callTool = (id: number, name: string) => rpc(id, 'tools/call', { name, arguments: {} });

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
 * The credential is delegated, as the real validator's always is: it is the only kind the server
 * factory accepts, because the token that goes upstream is always an exchanged one (design
 * invariant 13). `resolve` returns a stand-in for the exchanged token rather than calling an
 * authorization server -- no request in these tests reaches either upstream.
 */
function ok(subject: string): ValidationOutcome {
  return {
    status: 'ok',
    credential: delegatedCredential(`client-token-for-${subject}`, async () => `exchanged-for-${subject}`),
  };
}

/**
 * A server whose one tool reports the `Authorization` header its credential actually resolves to.
 *
 * <p>Yields a few times first, the way a real tool does while its upstream call is in flight --
 * which is the window in which another user's request can arrive.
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

/** Stands up the app on a real socket, so the assertions cover actual HTTP rather than a mock. */
async function startApp(
  factory: ServerFactory = credentialReportingServer,
  // Accepts every credential by default. The real validator calls the Gremlin API, which these
  // tests must not do -- and a rejection from it would look exactly like a bug in the code under
  // test. Each distinct token resolves to its own subject, as distinct users do.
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
    createServerForCredential: factory,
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
      await app.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A POST as a 2026-07-28 client sends it: the envelope in the body, and the headers that mirror it. */
function mcpRequest(
  origin: string,
  {
    token,
    body = LIST_TOOLS,
    signal,
    headers = {},
  }: { token?: string; body?: unknown; signal?: AbortSignal; headers?: Record<string, string> },
) {
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } };
  const isModern = JSON.stringify(body).includes(REVISION);
  return fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(isModern && { 'mcp-protocol-version': REVISION }),
      ...(isModern && typeof method === 'string' && { 'mcp-method': method }),
      ...(isModern && typeof params?.name === 'string' && { 'mcp-name': params.name }),
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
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

/** A request arriving from `address`, as the load balancer in front of us reports it. */
function fromSource(origin: string, address: string, token: string) {
  return mcpRequest(origin, { token, headers: { 'X-Forwarded-For': address } });
}

/** The JSON-RPC payload of a response, which the SDK may send as JSON or as a single SSE event. */
async function rpcBody(response: Response): Promise<any> {
  const text = await response.text();
  const event = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(event ? event.slice(5).trim() : text);
}

/** An SDK client speaking protocol revision 2026-07-28 to the app. */
async function connectClient(origin: string, token: string, client = new Client({ name: 'test', version: '1' })) {
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

function modernClient(options: ConstructorParameters<typeof Client>[1] = {}) {
  return new Client({ name: 'test', version: '1' }, { ...options, versionNegotiation: { mode: { pin: REVISION } } });
}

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

      const response = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        headers: { Origin: 'https://attacker.test' },
      });

      expect(response.status).toBe(403);
    });

    it('accepts a request with no Origin, which is what a server sends', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(200);
    });

    it('rejects a static API key on the hosted transport', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { headers: { Authorization: 'Key some-api-key' } });

      expect(response.status).toBe(401);
    });
  });

  describe('protocol revision 2026-07-28', () => {
    it('serves a client with no session: discovery, listing and a call, each request on its own', async () => {
      harness = await startApp();
      const client = await connectClient(harness.origin, TOKEN_A, modernClient());

      const { tools } = await client.listTools();
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      await client.close();

      expect(tools.map((tool) => tool.name)).toEqual(['whoami']);
      expect(result.content).toEqual([{ type: 'text', text: `Bearer exchanged-for-subject-for-${TOKEN_A}` }]);
    });

    it('holds no subscription stream open, since its lists never change', async () => {
      // One caller holding every subscriptions/listen stream would refuse everyone else's.
      harness = await startApp((credential) => createGremlinMcpServer(credential, 'http://gremlin.invalid/v1', { perRequest: true }));

      const discovered = await rpcBody(await mcpRequest(harness.origin, { token: TOKEN_A, body: rpc(1, 'server/discover') }));
      const listen = await mcpRequest(harness.origin, {
        token: TOKEN_A,
        body: rpc(2, 'subscriptions/listen', { notifications: { toolsListChanged: true } }),
        signal: AbortSignal.timeout(3000),
      });

      expect(discovered.result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false } });
      await expect(listen.text()).resolves.toBeDefined();
    });

    it('refuses a 2025-era client, naming the revision it serves', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { token: TOKEN_A, body: INITIALIZE });

      expect(await rpcBody(response)).toMatchObject({
        id: 1,
        error: { data: { supported: [REVISION], requested: '2025-06-18' } },
      });
    });

    it("hands the factory the client's User-Agent", async () => {
      const factory = vi.fn<ServerFactory>(credentialReportingServer);
      harness = await startApp(factory);

      await (await mcpRequest(harness.origin, { token: TOKEN_A, headers: { 'User-Agent': 'claude-code/2.1.0' } })).text();

      expect(factory).toHaveBeenCalledWith(expect.anything(), 'claude-code/2.1.0');
    });

    it('builds nothing for a 2025-era client', async () => {
      const factory = vi.fn<ServerFactory>(credentialReportingServer);
      harness = await startApp(factory);

      await (await mcpRequest(harness.origin, { token: TOKEN_A, body: INITIALIZE })).text();

      expect(factory).not.toHaveBeenCalled();
    });

    it.each([
      ['accepts', { action: 'accept', content: { confirmed: true } }, 'confirmed'],
      ['declines', { action: 'decline' }, 'decline'],
    ])('carries a question to the client and back when the client %s', async (_label, answer, expected) => {
      // There is no server-to-client request on this revision: the tool returns its question, the
      // client answers it and retries the call with the answer attached.
      const asked: string[] = [];
      harness = await startApp(() => {
        const server = new McpServer({ name: 'confirming', version: '1' });
        server.registerTool('confirm', { title: 'confirm', description: 'Asks', inputSchema: {} }, async (_args, ctx) => {
          const response = inputResponse(ctx.mcpReq.inputResponses, 'confirm');
          if (response.kind === 'missing') {
            return inputRequired({
              inputRequests: {
                confirm: inputRequired.elicit({
                  message: 'Proceed?',
                  requestedSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'] },
                }),
              },
            });
          }
          const text = response.kind === 'elicit' && response.content?.confirmed ? 'confirmed' : String(response.kind === 'elicit' && response.action);
          return { content: [{ type: 'text' as const, text }] };
        });
        return server;
      });
      const client = modernClient({ capabilities: { elicitation: {} } });
      client.setRequestHandler('elicitation/create', async (request) => {
        asked.push(request.params.message);
        return answer as never;
      });
      await connectClient(harness.origin, TOKEN_A, client);

      const result = await client.callTool({ name: 'confirm', arguments: {} });
      await client.close();

      expect(asked).toEqual(['Proceed?']);
      expect(result.content).toEqual([{ type: 'text', text: expected }]);
    });
  });

  it('logs at most a bounded line for a refused request, whatever the client sent', async () => {
    harness = await startApp();
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const body = { ...INITIALIZE, params: { ...INITIALIZE.params, protocolVersion: 'x'.repeat(100_000) } };
      expect((await mcpRequest(harness.origin, { token: TOKEN_A, body })).status).toBe(400);
      const reasons = stderrRecords(write)
        .filter(({ message }) => message === 'MCP handler error')
        .map(({ reason }) => String(reason));
      expect(reasons.length).toBeGreaterThan(0);
      expect(Math.max(...reasons.map((reason) => reason.length))).toBeLessThanOrEqual(1024);
    } finally {
      write.mockRestore();
    }
  });

  describe('per-user isolation', () => {
    it('builds a separate server and API client for every request', async () => {
      // Tools and resources close over a GremlinApi that holds both the credential and its own
      // response cache, and that cache is keyed on URL alone -- so one shared instance would answer
      // the second user's request with the first user's data. Built per request, nothing about a
      // user outlives their request.
      const factory = vi.fn<ServerFactory>(credentialReportingServer);
      harness = await startApp(factory);

      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();
      await (await mcpRequest(harness.origin, { token: TOKEN_B })).text();
      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();

      expect(factory).toHaveBeenCalledTimes(3);
      expect(await Promise.all(factory.mock.calls.map(([credential]) => authorizationHeader(credential)))).toEqual([
        `Bearer exchanged-for-subject-for-${TOKEN_A}`,
        `Bearer exchanged-for-subject-for-${TOKEN_B}`,
        `Bearer exchanged-for-subject-for-${TOKEN_A}`,
      ]);
      expect(new Set(factory.mock.results.map((result) => result.value)).size).toBe(3);
    });

    it('serves overlapping requests from two users each with its own credential', async () => {
      // Asserted end to end because the credential has to survive the SDK's own dispatch to reach
      // the tool handler.
      harness = await startApp();

      const [a, b] = await Promise.all([
        mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'whoami') }).then(rpcBody),
        mcpRequest(harness.origin, { token: TOKEN_B, body: callTool(3, 'whoami') }).then(rpcBody),
      ]);

      expect(a.result.content[0].text).toBe(`Bearer exchanged-for-subject-for-${TOKEN_A}`);
      expect(b.result.content[0].text).toBe(`Bearer exchanged-for-subject-for-${TOKEN_B}`);
    });

    it('serves each request with the token it presented, so a refresh takes effect at once', async () => {
      harness = await startApp(credentialReportingServer, async (accessToken) => ({
        status: 'ok',
        credential: delegatedCredential(accessToken, async () => `exchanged<${accessToken}>`),
      }));

      const before = await rpcBody(await mcpRequest(harness.origin, { token: 'gremlin_oat_before', body: callTool(2, 'whoami') }));
      const after = await rpcBody(await mcpRequest(harness.origin, { token: 'gremlin_oat_after', body: callTool(3, 'whoami') }));

      expect(before.result.content[0].text).toBe('Bearer exchanged<gremlin_oat_before>');
      expect(after.result.content[0].text).toBe('Bearer exchanged<gremlin_oat_after>');
    });

    it('refuses a credential that is not an exchanged one rather than sending it upstream', async () => {
      // Design invariant 13. An oauth credential's value is the client's own token (D31).
      harness = await startApp(credentialReportingServer, async (accessToken) => ({
        status: 'ok',
        credential: oauthCredential(accessToken),
      }));

      const response = await mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'whoami') });
      const text = await response.text();

      expect(response.status).toBe(500);
      expect(text).not.toContain(TOKEN_A);
    });

    it.each([
      { refusal: 'refused', statusCode: 401, noRetry: true, next: 401 },
      // An outage says nothing about the token: sending every active user to reauthorize during a
      // blip is what CredentialValidator exists to prevent.
      { refusal: 'unavailable', statusCode: 503, noRetry: false, next: 200 },
    ])('answers $next after an exchange that is $refusal for a validated credential', async ({ statusCode, noRetry, next }) => {
      const validate = vi.fn<CredentialValidator>(async (accessToken) => ({
        status: 'ok',
        credential: delegatedCredential(accessToken, async () => {
          throw new GremlinApiError('Token exchange failed', { isInputError: false, statusCode, noRetry });
        }),
      }));
      harness = await startApp(credentialReportingServer, validate);

      const call = await rpcBody(await mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'whoami') }));
      const response = await mcpRequest(harness.origin, { token: TOKEN_A, body: LIST_TOOLS });

      expect(call.result.isError).toBe(true);
      expect(response.status).toBe(next);
      expect(validate).toHaveBeenCalledTimes(1);
    });
  });

  describe('resource exhaustion bounds', () => {
    it('refuses a credential shape it does not issue', async () => {
      harness = await startApp();

      const response = await mcpRequest(harness.origin, { token: 'not-a-gremlin-token' });

      expect(response.status).toBe(401);
    });

    it('allocates nothing for a credential the API rejects', async () => {
      const factory = vi.fn<ServerFactory>(credentialReportingServer);
      harness = await startApp(factory, async () => ({ status: 'invalid' }));

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
      expect(factory).not.toHaveBeenCalled();
    });

    it('probes once per credential rather than once per request', async () => {
      // With no session, every request authenticates; a cache is what keeps that to one upstream
      // probe per credential.
      const validate = vi.fn<CredentialValidator>(async () => ok('user-a'));
      harness = await startApp(undefined, validate);

      for (let i = 0; i < 3; i++) {
        expect((await mcpRequest(harness.origin, { token: TOKEN_A })).status).toBe(200);
      }

      expect(validate).toHaveBeenCalledTimes(1);
    });

    it('lets a credential through when validation is inconclusive', async () => {
      // A transport failure or a 5xx is not evidence about the token. Treating it as a rejection
      // would lock every user out of a working connector during an API blip.
      harness = await startApp(undefined, async (accessToken) => ({
        status: 'ok',
        credential: delegatedCredential(accessToken, async () => `exchanged-for-${accessToken}`),
      }));

      const response = await mcpRequest(harness.origin, { token: TOKEN_A });

      expect(response.status).toBe(200);
    });

    it('caps upstream validations per source before they reach the authorization server', async () => {
      // A flood of distinct junk tokens would otherwise cost one token exchange each, all under
      // this server's one client identity. A source over its bound is refused here and the
      // validator is never called.
      const validate = vi.fn<CredentialValidator>(async () => ({ status: 'invalid' }));
      harness = await startApp(undefined, validate, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '5' });
      const statuses: number[] = [];

      for (let i = 0; i < 12; i++) {
        statuses.push((await fromSource(harness.origin, '203.0.113.50', `gremlin_oat_junk_${i}`)).status);
      }

      expect(validate).toHaveBeenCalledTimes(5);
      expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
      expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
    });

    it('attributes a source behind a private-address hop to the real caller', async () => {
      // A load balancer may append its own private address last. Taking that verbatim would
      // collapse every caller into one bucket and turn a per-source limit into a global one.
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' });
      const statuses: number[] = [];

      for (let i = 0; i < 10; i++) {
        statuses.push((await fromSource(harness.origin, `203.0.113.${i}, 10.0.0.5`, `gremlin_oat_distinct_${i}`)).status);
      }

      expect(statuses.every((s) => s === 200)).toBe(true);
    });

    it("keeps one source's flood from throttling another source", async () => {
      harness = await startApp(
        undefined,
        async (token) => (token === TOKEN_B ? ok('bystander') : { status: 'invalid' }),
        { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '3' },
      );

      for (let i = 0; i < 10; i++) {
        await fromSource(harness.origin, '203.0.113.50', `gremlin_oat_junk_${i}`);
      }

      expect((await fromSource(harness.origin, '203.0.113.51', TOKEN_B)).status).toBe(200);
    });

    it('never throttles a credential it has already validated', async () => {
      // Only a cache miss goes upstream, so only a miss is counted: a known user keeps working
      // even while its own source is over the bound.
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' });

      expect((await fromSource(harness.origin, '203.0.113.60', TOKEN_A)).status).toBe(200);
      await fromSource(harness.origin, '203.0.113.60', 'gremlin_oat_other_1');
      expect((await fromSource(harness.origin, '203.0.113.60', 'gremlin_oat_other_2')).status).toBe(429);
      expect((await fromSource(harness.origin, '203.0.113.60', TOKEN_A)).status).toBe(200);
    });

    it('does not count re-checking a known credential once its validation expires', async () => {
      // Every request authenticates, so each active user is re-validated once a minute. Counting
      // that would throttle a busy address's users every minute, mid-work.
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' });

      expect((await fromSource(harness.origin, '203.0.113.61', TOKEN_A)).status).toBe(200);
      expect((await fromSource(harness.origin, '203.0.113.61', TOKEN_B)).status).toBe(200);
      vi.setSystemTime(Date.now() + 61 * 1000);
      harness.app.reapCaches();
      const statuses = [];
      for (const token of ['gremlin_oat_c', 'gremlin_oat_d', TOKEN_A, TOKEN_B, 'gremlin_oat_e']) {
        statuses.push((await fromSource(harness.origin, '203.0.113.61', token)).status);
      }
      vi.useRealTimers();

      expect(statuses).toEqual([200, 200, 200, 200, 429]);
    });

    it('shares one validation among parallel first requests with the same credential', async () => {
      let validations = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      harness = await startApp(
        undefined,
        async () => {
          validations++;
          await gate;
          return ok('user-a');
        },
        { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' },
      );

      const requests = Array.from({ length: 5 }, () => fromSource(harness!.origin, '203.0.113.62', TOKEN_A));
      await vi.waitFor(() => expect(validations).toBe(1));
      release();
      const statuses = (await Promise.all(requests)).map((response) => response.status);

      expect(statuses).toEqual([200, 200, 200, 200, 200]);
      expect(validations).toBe(1);
      // The four that waited took no slot, so the source still has its second.
      expect((await fromSource(harness.origin, '203.0.113.62', TOKEN_B)).status).toBe(200);
    });

    it('counts re-checks of a known credential again once the authorization server fails it', async () => {
      // Otherwise every retry during an outage would skip the limit and go upstream, for as long
      // as the credential stayed known.
      let available = true;
      let validations = 0;
      harness = await startApp(
        undefined,
        async () => {
          validations++;
          return available ? ok('user-a') : { status: 'unavailable' };
        },
        { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2' },
      );

      expect((await fromSource(harness.origin, '203.0.113.63', TOKEN_A)).status).toBe(200);
      vi.setSystemTime(Date.now() + 61 * 1000);
      harness.app.reapCaches();
      available = false;
      const statuses = [];
      for (let i = 0; i < 4; i++) {
        statuses.push((await fromSource(harness.origin, '203.0.113.63', TOKEN_A)).status);
      }
      vi.useRealTimers();

      // The first validation has left the minute's window: the failed re-check is counted after it
      // is made, the next before, and that fills the source's two.
      expect(statuses).toEqual([503, 503, 429, 429]);
      expect(validations).toBe(3);
    });

    it('gives a configured trusted source a larger allowance', async () => {
      // An LLM vendor's users all arrive from a few addresses; the ordinary bound would make them
      // throttle each other. A trusted range gets its own raised bound instead.
      harness = await startApp(undefined, undefined, {
        GREMLIN_MCP_TRUSTED_SOURCE_CIDRS: '198.51.100.0/24',
        GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '2',
        GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE_TRUSTED: '30',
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

    it('re-validates a credential once its outcome expires', async () => {
      const validate = vi.fn<CredentialValidator>(async () => ok('user-a'));
      harness = await startApp(undefined, validate);

      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();
      vi.useRealTimers();

      expect(validate).toHaveBeenCalledTimes(2);
    });

    it('forgets a known credential once the hour it is remembered for has passed', async () => {
      harness = await startApp(undefined, undefined, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '1' });
      expect((await fromSource(harness.origin, '203.0.113.80', TOKEN_A)).status).toBe(200);

      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      harness.app.reapCaches();
      // A new credential takes the source's one validation for this minute.
      expect((await fromSource(harness.origin, '203.0.113.80', TOKEN_B)).status).toBe(200);
      const status = (await fromSource(harness.origin, '203.0.113.80', TOKEN_A)).status;
      vi.useRealTimers();

      // Still remembered, it would be exempt and get 200; forgotten, it is counted like any other.
      expect(status).toBe(429);
    });

    it('stops treating a credential as known once it re-validates as invalid', async () => {
      let revoked = false;
      const validate = vi.fn<CredentialValidator>(async (accessToken) =>
        revoked && accessToken === TOKEN_A ? { status: 'invalid' } : ok(`subject-for-${accessToken}`),
      );
      harness = await startApp(undefined, validate, { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '1' });
      expect((await fromSource(harness.origin, '203.0.113.82', TOKEN_A)).status).toBe(200);

      revoked = true;
      vi.setSystemTime(Date.now() + 61 * 1000);
      expect((await fromSource(harness.origin, '203.0.113.82', TOKEN_A)).status).toBe(401);
      vi.setSystemTime(Date.now() + 61 * 1000);
      harness.app.reapCaches();
      expect((await fromSource(harness.origin, '203.0.113.82', TOKEN_B)).status).toBe(200);
      const status = (await fromSource(harness.origin, '203.0.113.82', TOKEN_A)).status;
      vi.useRealTimers();

      // Still known, it would be exempt and checked upstream again; revoked, it is counted.
      expect(status).toBe(429);
      expect(validate).toHaveBeenCalledTimes(3);
    });

    it('stops treating a credential as known once its exchange is refused', async () => {
      harness = await startApp(
        credentialReportingServer,
        async (accessToken) => ({
          status: 'ok',
          credential: delegatedCredential(accessToken, async () => {
            throw new GremlinApiError('Token exchange failed', { isInputError: false, statusCode: 401, noRetry: true });
          }),
        }),
        { GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE: '1' },
      );
      const call = (token: string) =>
        mcpRequest(harness!.origin, { token, body: callTool(2, 'whoami'), headers: { 'X-Forwarded-For': '203.0.113.81' } });
      expect((await call(TOKEN_A)).status).toBe(200);

      vi.setSystemTime(Date.now() + 61 * 1000);
      harness.app.reapCaches();
      expect((await fromSource(harness.origin, '203.0.113.81', TOKEN_B)).status).toBe(200);
      const status = (await fromSource(harness.origin, '203.0.113.81', TOKEN_A)).status;
      vi.useRealTimers();

      // Still known, it would be exempt and validate again; refused, it is counted like any other.
      expect(status).toBe(429);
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
    ];

    let collected: ReturnType<typeof collectMetrics>;

    beforeEach(() => {
      collected = collectMetrics();
    });

    afterEach(() => collected.stop());

    async function operations() {
      return (await collected.points('mcp.server.operation.duration')).map((point) => point.attributes);
    }

    /** Waits for the metric a handler records once it settles, which can be after the HTTP exchange ends. */
    async function operationsOnceRecorded(count: number) {
      for (let i = 0; i < 100 && (await operations()).length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return operations();
    }

    it('counts each rejection by reason and whether the source is trusted', async () => {
      harness = await startApp(undefined, async () => ({ status: 'invalid' }), {
        GREMLIN_MCP_TRUSTED_SOURCE_CIDRS: '203.0.113.0/24',
      });

      await mcpRequest(harness.origin, {});
      await mcpRequest(harness.origin, { headers: { 'X-Forwarded-For': '203.0.113.70' } });
      await mcpRequest(harness.origin, { token: TOKEN_A });

      const rejections = (await collected.points('gremlin.mcp.requests.rejected')).map((point) => ({
        ...point.attributes,
        count: point.value,
      }));
      expect(rejections).toEqual(
        expect.arrayContaining([
          { 'gremlin.mcp.rejection.reason': 'no_token', 'gremlin.mcp.source.trusted': false, count: 1 },
          { 'gremlin.mcp.rejection.reason': 'no_token', 'gremlin.mcp.source.trusted': true, count: 1 },
          { 'gremlin.mcp.rejection.reason': 'invalid_token', 'gremlin.mcp.source.trusted': false, count: 1 },
        ]),
      );
    });

    it('records each operation with the revision it names', async () => {
      harness = await startApp();

      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();
      await (await mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'whoami') })).text();
      await (await mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(3, 'no_such_tool') })).text();

      expect(await operationsOnceRecorded(3)).toEqual([
        {
          'mcp.method.name': 'tools/list',
          'mcp.protocol.version': REVISION,
          'network.transport': 'tcp',
          'network.protocol.name': 'http',
          'user_agent.name': 'test-client',
        },
        expect.objectContaining({ 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': '_OTHER' }),
        expect.objectContaining({ 'gen_ai.tool.name': '_OTHER', 'error.type': 'tool_error' }),
      ]);
      // whoami is not one of this server's registered tools, so it is labelled _OTHER too.
      expect((await operations())[1]['error.type']).toBeUndefined();
    });

    it('records a call whose client went away as a transport error', async () => {
      const gated = gatedServer();
      harness = await startApp(() => gated.server);

      const aborter = new AbortController();
      const closed = harness.nextResponseClosed();
      const call = mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'wait'), signal: aborter.signal });
      await gated.started;
      aborter.abort();
      await call.catch(() => undefined);
      // Released only once the server has seen the connection drop, as a real disconnect would be.
      await closed;
      gated.release();

      expect(await operationsOnceRecorded(1)).toEqual([
        expect.objectContaining({ 'mcp.method.name': 'tools/call', 'error.type': 'transport_error' }),
      ]);
    });

    it('labels a revision it does not know as _OTHER, since the client chose the value', async () => {
      harness = await startApp();
      const body = { ...LIST_TOOLS, params: { _meta: { ...ENVELOPE, 'io.modelcontextprotocol/protocolVersion': 'attacker-label' } } };

      await (await mcpRequest(harness.origin, { token: TOKEN_A, body, headers: { 'mcp-protocol-version': 'attacker-label' } })).text();

      expect(await operationsOnceRecorded(1)).toEqual([expect.objectContaining({ 'mcp.protocol.version': '_OTHER' })]);
    });

    it('records a call cut off by shutdown as session_closed', async () => {
      const gated = gatedServer();
      harness = await startApp(() => gated.server);

      const call = mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'wait') });
      await gated.started;
      await harness.app.close();
      await call.then((response) => response.text()).catch(() => undefined);
      gated.release();

      expect(await operationsOnceRecorded(1)).toEqual([
        expect.objectContaining({ 'mcp.method.name': 'tools/call', 'error.type': 'session_closed' }),
      ]);
    });

    it('labels no metric with a user, company or token', async () => {
      harness = await startApp();

      await rpcBody(await mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'whoami') }));
      await mcpRequest(harness.origin, {});

      const attributes = await collected.attributes();
      expect(attributes.length).toBeGreaterThan(0);
      for (const recorded of attributes) {
        expect(ALLOWED_ATTRIBUTES).toEqual(expect.arrayContaining(Object.keys(recorded)));
        const values = JSON.stringify(Object.values(recorded));
        for (const identifying of [TOKEN_A, `subject-for-${TOKEN_A}`]) {
          expect(values).not.toContain(identifying);
        }
      }
    });
  });

  /**
   * Pins the HTTP a client receives: status, the headers a client reads, and the raw body. A diff
   * here is a compatibility change to review, not a fixture to regenerate.
   */
  describe('access log', () => {
    /** Validates every token as the same known user, the way the real validator does. */
    const knownUser: CredentialValidator = async () => ({
      ...ok('company-1:user-1'),
      user: { companyId: 'company-1', userId: 'user-1' },
    });

    it('attributes each request to its caller and user', async () => {
      harness = await startApp(undefined, knownUser);

      await (await mcpRequest(harness.origin, {
        token: TOKEN_A,
        headers: { 'X-Forwarded-For': '203.0.113.9', 'User-Agent': 'probe/1.0' },
      })).text();

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(entry).toMatchObject({
        method: 'POST',
        path: '/mcp',
        status_code: 200,
        source: 'MCP_SERVER',
        auth_type: 'OAUTH_TOKEN',
        company_id: 'company-1',
        user_id: 'user-1',
        remote_address: '203.0.113.9',
        request_headers: { 'user-agent': ['probe/1.0'], 'x-forwarded-for': ['203.0.113.9'] },
      });
      expect(entry.latency).toBeGreaterThanOrEqual(0);
      expect(Date.parse(entry.start_time)).not.toBeNaN();
      expect(entry).not.toHaveProperty('aborted');
      expect(entry).not.toHaveProperty('access_denied_reason');
      expect(entry).not.toHaveProperty('credential_fingerprint');
    });

    it('falls back to the credential fingerprint when the API cannot say who the user is', async () => {
      harness = await startApp();

      await (await mcpRequest(harness.origin, { token: TOKEN_A })).text();

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(entry).toMatchObject({ credential_fingerprint: credentialFingerprint(oauthCredential(TOKEN_A)) });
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

    it('attributes a request to the token it presented, however it ends', async () => {
      harness = await startApp();
      const presented = { auth_type: 'OAUTH_TOKEN', credential_fingerprint: credentialFingerprint(oauthCredential(TOKEN_A)) };

      await (await mcpRequest(harness.origin, { token: TOKEN_A, headers: { Origin: 'https://attacker.test' } })).text();
      await (await fetch(`${harness.origin}/nope`, { headers: { Authorization: `Bearer ${TOKEN_A}` } })).text();

      const [refused, missing] = await harness.accessLogOnceWritten(2);
      expect(refused).toMatchObject({ ...presented, access_denied_reason: 'origin_rejected' });
      expect(missing).toMatchObject({ ...presented, status_code: 404 });
    });

    it('never writes the token', async () => {
      harness = await startApp(undefined, async () => ({ status: 'invalid' }));

      await (await fetch(`${harness.origin}/mcp?access_token=${TOKEN_B}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(LIST_TOOLS),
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

      const aborter = new AbortController();
      const closed = harness.nextResponseClosed();
      const call = mcpRequest(harness.origin, { token: TOKEN_A, body: callTool(2, 'wait'), signal: aborter.signal });
      await gated.started;
      aborter.abort();
      await call.catch(() => undefined);
      // Released only once the server has seen the client go, or the tool can win the race.
      await closed;
      gated.release();

      const [entry] = await harness.accessLogOnceWritten(1);
      expect(entry).toMatchObject({ aborted: true });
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

  describe('HTTP framing', () => {
    const FRAMING_HEADERS = ['content-type', 'cache-control', 'allow', 'mcp-session-id'];

    async function framing(response: Response) {
      const headers: Record<string, string> = {};
      for (const name of FRAMING_HEADERS) {
        const value = response.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      return { status: response.status, headers, body: await response.text() };
    }

    /** A POST with headers or a body `mcpRequest` would not send. */
    const rawPost = (headers: Record<string, string>, body: string) => (origin: string) =>
      fetch(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN_A}`, ...headers }, body });

    const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

    it.each<[string, (origin: string) => Promise<Response>]>([
      ['server/discover', (origin) => mcpRequest(origin, { token: TOKEN_A, body: rpc(1, 'server/discover') })],
      ['tools/list', (origin) => mcpRequest(origin, { token: TOKEN_A })],
      ['a tool call', (origin) => mcpRequest(origin, { token: TOKEN_A, body: callTool(2, 'whoami') })],
      ['an unknown tool', (origin) => mcpRequest(origin, { token: TOKEN_A, body: callTool(3, 'no_such_tool') })],
      ['a 2025-era initialize', (origin) => mcpRequest(origin, { token: TOKEN_A, body: INITIALIZE })],
      [
        'a 2026 header on a request with no envelope',
        rawPost({ ...JSON_HEADERS, 'mcp-protocol-version': REVISION, 'mcp-method': 'tools/list' }, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })),
      ],
      ['malformed JSON', rawPost(JSON_HEADERS, '{"jsonrpc":')],
      ['a non-JSON content type', rawPost({ ...JSON_HEADERS, 'Content-Type': 'text/plain' }, JSON.stringify(LIST_TOOLS))],
      ['a GET', (origin) => fetch(`${origin}/mcp`, { headers: { Authorization: `Bearer ${TOKEN_A}`, Accept: 'text/event-stream' } })],
      ['a DELETE', (origin) => fetch(`${origin}/mcp`, { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN_A}` } })],
    ])('answers %s', async (_label, send) => {
      harness = await startApp();
      expect(await framing(await send(harness.origin))).toMatchSnapshot();
    });
  });
});

describe('exchangeForApiCredential', () => {
  const SELF = { company_id: 'company-1', user_id: 'user-1' };

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const newExchanger = () =>
    new TokenExchanger({
      tokenEndpoint: 'https://api.gremlin.com/v1/oauth2/token',
      clientId: 'gremlin_oid_mcp',
      clientSecret: 'shhh',
      targetResource: 'https://api.gremlin.com',
    });

  /** An authorization server that exchanges any token, and an API answering `users/self` as given. */
  function stubUpstream(self: () => Response) {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) =>
      String(url).endsWith('/oauth2/token')
        ? jsonResponse({ access_token: 'exchanged', expires_in: 300 })
        : self(),
    ));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says who the credential belongs to', async () => {
    stubUpstream(() => jsonResponse(SELF));

    const outcome = await exchangeForApiCredential(newExchanger(), DEFAULT_SERVICE_URL)(TOKEN_A);

    expect(outcome).toMatchObject({ status: 'ok', user: { companyId: 'company-1', userId: 'user-1' } });
  });

  it('accepts the credential when the API cannot say who it belongs to', async () => {
    stubUpstream(() => jsonResponse({ message: 'nope' }, 403));

    const outcome = await exchangeForApiCredential(newExchanger(), DEFAULT_SERVICE_URL)(TOKEN_A);

    expect(outcome.status).toBe('ok');
    expect(outcome).not.toHaveProperty('user');
  });

  // Real time: fake timers do not drive AbortSignal.timeout.
  it('does not wait on an API that never says who the credential belongs to', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) =>
      String(url).endsWith('/oauth2/token')
        ? jsonResponse({ access_token: 'exchanged', expires_in: 300 })
        : new Promise<Response>((_resolve, reject) => {
            // As real fetch does: an already-aborted signal, as a retry after the deadline gets, fails at once.
            if (init.signal?.aborted) reject(init.signal.reason);
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
    ));

    const outcome = await exchangeForApiCredential(newExchanger(), DEFAULT_SERVICE_URL)(TOKEN_A);

    expect(outcome.status).toBe('ok');
    expect(outcome).not.toHaveProperty('user');
  }, 5000);

  it('retries a call the API refuses with a newly exchanged token', async () => {
    let minted = 0;
    const presented: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
      if (String(url).endsWith('/oauth2/token')) {
        minted++;
        return new Response(JSON.stringify({ access_token: `exchanged-${minted}`, expires_in: 300 }), { status: 200 });
      }
      if (String(url).endsWith('/users/self')) return jsonResponse(SELF);
      const authorization = (init.headers as Record<string, string>)['Authorization']!;
      presented.push(authorization);
      return authorization === 'Bearer exchanged-1'
        ? new Response('', { status: 401 })
        : new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const outcome = await exchangeForApiCredential(newExchanger(), DEFAULT_SERVICE_URL)(TOKEN_A);
    if (outcome.status !== 'ok') throw new Error(`validation failed: ${outcome.status}`);
    const result = await new GremlinApi(outcome.credential, DEFAULT_SERVICE_URL).execute('GET', 'services/abc-123');

    expect(result.status).toBe(200);
    expect(presented).toEqual(['Bearer exchanged-1', 'Bearer exchanged-2']);
    expect(minted).toBe(2);
  });
});
