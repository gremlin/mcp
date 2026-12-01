import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

import { apiKeyCredential } from '../../src/auth/credential';
import { createGremlinMcpServer, SERVER_VERSION } from '../../src/server';

import type { OpenApiSpec } from '../../src/openapi/spec-loader';

/**
 * Pins the JSON-RPC an existing MCP client receives from this server: the initialize handshake
 * for each protocol version clients send, listings, results, errors, and the elicitation request.
 *
 * <p>The server is driven with hand-written JSON-RPC rather than an SDK client, so the snapshot
 * records what the server sends and nothing a client library adds or reshapes. A diff here after an
 * SDK upgrade is a compatibility change to review, not a fixture to regenerate.
 */
const { MOCK_SPEC, fakeApi } = vi.hoisted(() => {
  const MOCK_SPEC = {
    paths: {
      '/reliability-tests/{id}/runs': {
        post: { operationId: 'runReliabilityTest', security: [{ ApiKeyAuth: ['RELIABILITY_TESTS_RUN'] }] },
      },
    },
  };
  const TEAM = { identifier: 'team-1', name: 'Alpha', company_id: 'co-1', production: true, created_at: '2026-01-01' };
  const SERVICE = { serviceId: 'svc-1', teamId: 'team-1', name: 'checkout', targetingStrategy: 'host' };
  const fakeApi = (notFound: (id: string) => Error) => ({
    serviceUrl: 'http://gremlin.invalid/v1',
    listTeams: async () => [TEAM],
    getTeam: async (id: string) => {
      if (id === 'missing') throw notFound(id);
      return TEAM;
    },
    getSelf: async () => ({ identifier: 'u', user_id: 'u', company_id: 'co-1', team_memberships: ['team-1'] }),
    listServicesForTeam: async () => ({ items: [SERVICE] }),
    getService: async () => ({ items: [SERVICE] }),
    execute: async () => ({ runId: 'run-1' }),
  });
  return { MOCK_SPEC: MOCK_SPEC as OpenApiSpec, fakeApi };
});

vi.mock('../../src/openapi/spec-loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/openapi/spec-loader')>();
  return { ...actual, getSpec: vi.fn().mockResolvedValue(MOCK_SPEC) };
});

// createGremlinMcpServer builds its own client from the credential; this swaps in the fake.
vi.mock('../../src/client/gremlin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/client/gremlin')>();
  const notFound = (id: string) =>
    new actual.GremlinApiError(`No team found for ${id}`, { isInputError: true, statusCode: 404 });
  return {
    ...actual,
    GremlinApi: vi.fn().mockImplementation(function () {
      return fakeApi(notFound);
    }),
  };
});

type Message = Record<string, unknown>;

interface Endpoint {
  onmessage?: (message: Message) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  start(): Promise<void>;
  send(message: Message): Promise<void>;
  close(): Promise<void>;
}

/**
 * Two connected in-memory ends. Defined here rather than taken from the SDK so the gate records
 * through the same transport whichever SDK version the server runs on. Each message is passed
 * through JSON, so a peer receives exactly what would be serialized onto the wire.
 */
function linkedPair(): [Endpoint, Endpoint] {
  let open = true;
  const ends: Endpoint[] = [];
  const make = (peer: () => Endpoint): Endpoint => ({
    async start() {},
    async send(message) {
      if (!open) throw new Error('closed');
      const copy = JSON.parse(JSON.stringify(message));
      queueMicrotask(() => peer().onmessage?.(copy));
    },
    async close() {
      if (!open) return;
      open = false;
      for (const end of ends) end.onclose?.();
    },
  });
  ends.push(make(() => ends[1]), make(() => ends[0]));
  return [ends[0], ends[1]];
}

/** Lets messages the server sends after a response, such as notifications, arrive first. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

type ServerTransport = Parameters<ReturnType<typeof createGremlinMcpServer>['connect']>[0];

/**
 * One client connection, driven message by message. Everything the server sends unprompted
 * (requests and notifications) is kept in order in `serverMessages`; its requests are answered
 * with `answer`.
 */
class RawSession {
  private nextId = 1;
  private readonly waiting = new Map<unknown, (message: Message) => void>();
  readonly serverMessages: Message[] = [];
  private client!: Endpoint;

  constructor(private readonly answer: (request: Message) => unknown = () => ({})) {}

  async open(): Promise<void> {
    const [clientEnd, serverEnd] = linkedPair();
    await createGremlinMcpServer(apiKeyCredential('test-key'), 'http://gremlin.invalid/v1').connect(
      serverEnd as unknown as ServerTransport,
    );
    clientEnd.onmessage = (message) => {
      if ('method' in message) {
        this.serverMessages.push(message);
        if ('id' in message) void clientEnd.send({ jsonrpc: '2.0', id: message.id, result: this.answer(message) });
      } else if ('id' in message) {
        this.waiting.get(message.id)?.(message);
      }
    };
    this.client = clientEnd;
  }

  /** The response, with its id checked and then fixed, so a case's snapshot is the same run alone. */
  async request(method: string, params?: Message): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((resolve) => this.waiting.set(id, resolve));
    await this.client.send({ jsonrpc: '2.0', id, method, ...(params && { params }) });
    const message = await response;
    expect(message.id).toBe(id);
    return { ...message, id: '<request id>' };
  }

  async initialize(protocolVersion: string, capabilities: Message = {}): Promise<Message> {
    const response = await this.request('initialize', {
      protocolVersion,
      capabilities,
      clientInfo: { name: 'existing-client', version: '1.0.0' },
    });
    await this.client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return response;
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

/** Keeps release version bumps out of the snapshot; the version itself is asserted separately. */
function redactVersion(response: Message): Message {
  const serverInfo = (response.result as { serverInfo?: { version?: string } } | undefined)?.serverInfo;
  if (serverInfo?.version === SERVER_VERSION) serverInfo.version = '<SERVER_VERSION>';
  return response;
}

const RUN_TEST = {
  name: 'create_gremlin_api',
  arguments: { path: '/reliability-tests/{id}/runs', pathParams: { id: 'rt-1' }, queryParams: { teamId: 'team-1' } },
};

describe('client-visible MCP surface', () => {
  describe.each(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2099-01-01'])(
    'initialize from a client sending protocol version %s',
    (protocolVersion) => {
      it('answers with the same handshake', async () => {
        const session = new RawSession();
        await session.open();
        const response = await session.initialize(protocolVersion);
        await settle();
        await session.close();

        expect(session.serverMessages).toEqual([]);

        expect((response.result as { serverInfo: { version: string } }).serverInfo.version).toBe(SERVER_VERSION);
        expect(redactVersion(response)).toMatchSnapshot();
      });
    },
  );

  describe('after initialize', () => {
    const session = new RawSession();

    beforeAll(async () => {
      await session.open();
      await session.initialize('2025-06-18');
    });

    afterAll(() => session.close());

    it.each<[string, string, Message?]>([
      ['ping', 'ping'],
      ['tools/list', 'tools/list'],
      ['resources/templates/list', 'resources/templates/list'],
      ['resources/list', 'resources/list'],
      ['resources/read of a team', 'resources/read', { uri: 'gremlin://team/team-1' }],
      ['resources/read of a service', 'resources/read', { uri: 'gremlin://service/team-1/svc-1' }],
      ['resources/read that the API fails', 'resources/read', { uri: 'gremlin://team/missing' }],
      ['resources/read of an unknown URI', 'resources/read', { uri: 'gremlin://nothing/here' }],
      ['a tool result', 'tools/call', { name: 'get_team', arguments: { teamId: 'team-1' } }],
      ['a tool with no arguments field', 'tools/call', { name: 'list_teams' }],
      ['a tool call with an unknown argument', 'tools/call', { name: 'get_team', arguments: { teamId: 'team-1', bogus: 1 } }],
      ['a missing argument', 'tools/call', { name: 'get_team', arguments: {} }],
      ['a wrongly typed argument', 'tools/call', { name: 'get_team', arguments: { teamId: 7 } }],
      ['a Gremlin API error', 'tools/call', { name: 'get_team', arguments: { teamId: 'missing' } }],
      ['an unknown tool', 'tools/call', { name: 'no_such_tool', arguments: {} }],
      ['a _RUN endpoint from a client without elicitation', 'tools/call', RUN_TEST],
      [
        'a _RUN endpoint with confirmExecution',
        'tools/call',
        { ...RUN_TEST, arguments: { ...RUN_TEST.arguments, confirmExecution: true } },
      ],
      ['an unknown method', 'no/such/method'],
    ])('answers %s the same way', async (_label, method, params) => {
      expect(await session.request(method, params)).toMatchSnapshot();
      await settle();
      expect(session.serverMessages).toEqual([]);
    });
  });

  it.each<[string, Message]>([
    ['accepts', { action: 'accept', content: { confirmed: true } }],
    ['accepts without confirming', { action: 'accept', content: { confirmed: false } }],
    ['declines', { action: 'decline' }],
    ['cancels', { action: 'cancel' }],
  ])('asks for confirmation of a _RUN endpoint and answers the same way when the client %s', async (_label, answer) => {
    const session = new RawSession(() => answer);
    await session.open();
    await session.initialize('2025-06-18', { elicitation: {} });

    const response = await session.request('tools/call', RUN_TEST);
    await settle();
    await session.close();

    expect(session.serverMessages).toMatchSnapshot();
    expect(response).toMatchSnapshot();
  });
});
