import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isInputRequiredResult } from '@modelcontextprotocol/server';
import {
  type CallContext,
  createCreateGremlinApiTool,
  createReadGremlinApiTool,
  createUpdateGremlinApiTool,
} from '../../src/tools/openapi';
import * as specLoader from '../../src/openapi/spec-loader';
import type { OpenApiSpec } from '../../src/openapi/spec-loader';

// vi.mock is hoisted above all imports, so MOCK_SPEC must be defined via
// vi.hoisted to be available inside the factory at hoist time.
const { MOCK_SPEC } = vi.hoisted(() => {
  const MOCK_SPEC: OpenApiSpec = {
    paths: {
      '/failure-flags/experiments/{id}/run': {
        post: {
          operationId: 'runExperiment',
          security: [{ ApiKeyAuth: ['EXPERIMENTS_RUN', 'EXPERIMENTS_READ'] }],
        },
      },
      '/reliability-tests/{id}/runs': {
        post: {
          operationId: 'runReliabilityTest',
          security: [{ ApiKeyAuth: ['RELIABILITY_TESTS_RUN', 'RELIABILITY_TESTS_READ'] }],
        },
      },
      '/failure-flags/experiments': {
        get: {
          operationId: 'listExperiments',
          // No security field — public or read-only
        },
        post: {
          operationId: 'createExperiment',
          security: [{ ApiKeyAuth: ['EXPERIMENTS_WRITE'] }], // write, not _RUN
        },
      },
      '/teams': {
        get: {
          operationId: 'listTeams',
          security: [{ ApiKeyAuth: ['TEAMS_READ'] }],
        },
      },
      '/scenarios/{guid}': {
        put: {
          operationId: 'updateScenario',
          security: [{ ApiKeyAuth: ['SCENARIOS_WRITE'] }],
          'x-gremlin-can-cause-impact': true,
        },
      },
      '/services/{serviceId}': {
        patch: {
          operationId: 'updateService',
          security: [{ ApiKeyAuth: ['SERVICES_WRITE'] }],
          'x-gremlin-can-cause-impact': true,
          'x-gremlin-can-cause-impact-fields': ['scheduleSettings'],
        },
      },
      '/companies/{identifier}': {
        patch: {
          operationId: 'updateCompany',
          'x-gremlin-can-cause-impact': true,
          'x-gremlin-can-cause-impact-fields': ['prefs.haltAllMoratorium'],
        },
      },
    },
  };
  return { MOCK_SPEC };
});

// Mock getSpec so the handler never hits the network.
vi.mock('../../src/openapi/spec-loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/openapi/spec-loader')>();
  return {
    ...actual,
    getSpec: vi.fn().mockResolvedValue(MOCK_SPEC),
  };
});

// ── API tool handlers — elicitation behaviour ─────────────────────────────
//
// The elicitation path is shared by every method-scoped tool (they all delegate to one
// implementation), so exercising it through create_gremlin_api covers the others. The read tool is
// checked separately because it must never prompt.

// The server asks by returning an input_required result; the client answers it and retries the
// call. `asked` stands in for the person answering.
function makeMockServer(
  elicitResponse: { action: string; content?: Record<string, unknown> },
  { elicitation = true }: { elicitation?: boolean } = {},
) {
  return {
    asked: vi.fn((_params: { message: string }) => elicitResponse),
    envelope: { 'io.modelcontextprotocol/clientCapabilities': elicitation ? { elicitation: {} } : {} },
  };
}

/** Calls a tool as a 2026-07-28 client does: answers an input_required result, then retries. */
async function callTool(
  tool: { handler: (args: never, ctx?: CallContext) => Promise<unknown> },
  client: ReturnType<typeof makeMockServer>,
  args: Record<string, unknown>,
) {
  const first = await tool.handler(args as never, { mcpReq: { envelope: client.envelope } });
  if (!isInputRequiredResult(first)) return first;
  const request = first.inputRequests?.confirm as { method: string; params: { message: string } };
  expect(request.method).toBe('elicitation/create');
  const answer = client.asked(request.params);
  return tool.handler(args as never, {
    mcpReq: { envelope: client.envelope, inputResponses: { confirm: answer }, requestState: () => first.requestState },
  });
}

function makeMockApi() {
  return {
    serviceUrl: 'https://api.gremlin.com/v1',
    execute: vi.fn().mockResolvedValue({ ok: true }),
  };
}

describe('API tool handlers — privilege elicitation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prompts for confirmation when the endpoint requires a _RUN privilege', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    const call = mockServer.asked.mock.calls[0][0];
    expect(call.message).toContain('EXPERIMENTS_RUN');
    expect(call.message).toContain('Endpoint: POST /failure-flags/experiments/exp-123/run');
  });

  it('proceeds with the API call when the user confirms', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    });

    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('throws and does NOT call the API when the user declines (confirmed: false)', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: false } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
      }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('throws and does NOT call the API when the user dismisses the dialog (action: decline)', async () => {
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
      }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('does NOT call the API when the answer is a truthy non-boolean (confirmed: "false")', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: 'false' } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
      }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('holds a decline even when the retry finds the write harmless', async () => {
    // Asked because the spec could not be loaded; by the retry it has loaded and says no impact.
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec down'));
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(callTool(tool, mockServer, { path: '/failure-flags/experiments' })).rejects.toThrow(
      'Execution cancelled',
    );

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['URL elicitation only', { url: {} }, false],
    ['form elicitation', { form: {} }, true],
    ['both modes', { form: {}, url: {} }, true],
  ])('with %s, asks only if the client can answer a form', async (_name, elicitation, asks) => {
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);
    const args = { path: '/failure-flags/experiments/{id}/run', pathParams: { id: 'exp-123' } };
    const ctx = { mcpReq: { envelope: { 'io.modelcontextprotocol/clientCapabilities': { elicitation } } } };

    const result = tool.handler(args as never, ctx);

    if (asks) {
      expect(isInputRequiredResult(await result)).toBe(true);
    } else {
      await expect(result).rejects.toThrow('Only if they agree, call it again with confirmExecution: true');
    }
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('skips elicitation entirely for endpoints without _RUN privileges', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createReadGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, { path: '/failure-flags/experiments' });

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the call when the client does not support elicitation', async () => {
    const mockServer = makeMockServer({ action: 'accept' }, { elicitation: false });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
      }),
    ).rejects.toThrow('MCP client does not support interactive prompts');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('error message hints at confirmExecution when elicitation is unsupported', async () => {
    const mockServer = makeMockServer({ action: 'accept' }, { elicitation: false });
    const tool = createCreateGremlinApiTool(makeMockApi() as never);

    const err = await callTool(tool, mockServer, {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    }).catch((e: unknown) => e);

    expect(err instanceof Error && err.message).toContain('confirmExecution: true');
  });

  it('proceeds without asking when confirmExecution is true and the client cannot elicit', async () => {
    const mockServer = makeMockServer({ action: 'accept' }, { elicitation: false });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
      confirmExecution: true,
    });

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('asks anyway when confirmExecution is true and the client can elicit', async () => {
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
        confirmExecution: true,
      }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('holds a decline when the retry adds confirmExecution', async () => {
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);
    const args = {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    };
    const envelope = makeMockServer({ action: 'decline' }).envelope;
    const first = (await tool.handler(args as never, { mcpReq: { envelope } })) as { requestState?: string };

    const retry = tool.handler({ ...args, confirmExecution: true } as never, {
      mcpReq: { envelope, inputResponses: { confirm: { action: 'decline' } }, requestState: () => first.requestState },
    });

    await expect(retry).rejects.toThrow('Execution cancelled');
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('does not skip elicitation when confirmExecution is false', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
      confirmExecution: false,
    });

    expect(mockServer.asked).toHaveBeenCalledOnce();
  });

  it('skips elicitation for endpoints with only non-_RUN permissions', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    // POST /failure-flags/experiments requires EXPERIMENTS_WRITE, not a _RUN permission
    await callTool(tool, mockServer, { method: 'POST', path: '/failure-flags/experiments', body: {} });

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('prompts for a _RUN endpoint addressed by its concrete path', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createCreateGremlinApiTool(makeMockApi() as never);

    await callTool(tool, mockServer, { path: '/failure-flags/experiments/exp-123/run' });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockServer.asked.mock.calls[0][0].message).toContain('EXPERIMENTS_RUN');
  });

  it('prompts for a write that matches no endpoint in the spec', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createCreateGremlinApiTool(makeMockApi() as never);

    await callTool(tool, mockServer, { path: '/no/such/endpoint' });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockServer.asked.mock.calls[0][0].message).toContain(
      'No endpoint in the Gremlin API spec matches this request',
    );
  });

  it('rejects unresolved path variables before prompting', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(callTool(tool, mockServer, { path: '/failure-flags/experiments/{id}/run' })).rejects.toThrow(
      'unresolved template variables',
    );

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });
});

// ── x-gremlin-can-cause-impact ────────────────────────────────────────────

describe('API tool handlers — can-cause-impact elicitation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prompts for an endpoint marked as able to cause impact', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      method: 'PUT',
      path: '/scenarios/{guid}',
      pathParams: { guid: 's-1' },
      body: { name: 'n' },
    });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockServer.asked.mock.calls[0][0].message).toContain(
      'This endpoint can start a live chaos experiment, now or later through a schedule.',
    );
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('prompts, naming the field, for a body that sends an impact field', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createUpdateGremlinApiTool(makeMockApi() as never);

    await callTool(tool, mockServer, {
      method: 'PATCH',
      path: '/services/{serviceId}',
      pathParams: { serviceId: 'svc-1' },
      body: { name: 'n', scheduleSettings: {} },
    });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockServer.asked.mock.calls[0][0].message).toContain(
      'This request sets scheduleSettings',
    );
  });

  it('does not prompt for a body that sends none of the impact fields', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, {
      method: 'PATCH',
      path: '/services/{serviceId}',
      pathParams: { serviceId: 'svc-1' },
      body: { name: 'n' },
    });

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the call when declined', async () => {
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, { method: 'PUT', path: '/scenarios/s-1', body: { name: 'n' } }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['backslashes and a dot segment', { path: 'services/..\\companies\\c-1' }],
    [
      'a dot segment written into the path',
      { path: '/services/{serviceId}/../../companies/c-1', pathParams: { serviceId: 'svc-1' } },
    ],
  ])('checks and sends the route the URL resolves to, given %s', async (_label, args) => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, { method: 'PATCH', ...args, body: { prefs: { haltAllMoratorium: false } } });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    const { message } = mockServer.asked.mock.calls[0][0];
    expect(message).toContain('This request sets prefs.haltAllMoratorium');
    expect(message).toContain('Endpoint: PATCH /companies/c-1');
    expect(mockApi.execute).toHaveBeenCalledWith('PATCH', 'companies/c-1', undefined, {
      prefs: { haltAllMoratorium: false },
    });
  });

  it.each(['.', '..'])('refuses a path parameter of %j, without prompting', async value => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, {
        method: 'PATCH',
        path: '/services/{serviceId}/companies/c-1',
        pathParams: { serviceId: value },
        body: {},
      }),
    ).rejects.toThrow(`Path parameter serviceId cannot be "${value}"`);

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('refuses a path that resolves outside the API, without prompting', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never);

    await expect(
      callTool(tool, mockServer, { method: 'PATCH', path: 'services/..\\..\\companies\\c-1', body: {} }),
    ).rejects.toThrow('outside the Gremlin API');

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('gives the reason when the client cannot elicit', async () => {
    const mockServer = makeMockServer({ action: 'accept' }, { elicitation: false });
    const tool = createUpdateGremlinApiTool(makeMockApi() as never);

    const err = await callTool(tool, mockServer, { method: 'PATCH', path: '/services/svc-1', body: { scheduleSettings: null } })
      .catch((e: unknown) => e);

    expect(err instanceof Error && err.message).toContain('This request sets scheduleSettings');
    expect(err instanceof Error && err.message).toContain('confirmExecution: true');
  });
});

// ── spec-unavailable behaviour ────────────────────────────────────────────

describe('API tool handlers — when the spec cannot be loaded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prompts anyway for a write, rather than silently skipping the check', async () => {
    // This used to fail open: on a spec fetch failure runPrivileges stayed empty and no prompt
    // happened at all, so a transient spec outage removed the confirmation from every endpoint
    // that needed one. Unknown has to mean dangerous here -- we cannot tell whether the endpoint
    // starts an experiment, and guessing "harmless" is the wrong direction for a call that might.
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec unreachable'));
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, { path: '/some/endpoint' });

    expect(mockServer.asked).toHaveBeenCalledOnce();
    expect(mockServer.asked.mock.calls[0][0].message).toContain(
      'could not be loaded',
    );
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the write when the prompt is declined', async () => {
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec unreachable'));
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    await expect(callTool(tool, mockServer, { path: '/some/endpoint' })).rejects.toThrow(
      /Execution cancelled/,
    );
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('does not prompt for a read, which cannot start anything', async () => {
    // Failing closed on a GET would prompt on every read during a spec outage, for no gain.
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec unreachable'));
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createReadGremlinApiTool(mockApi as never);

    await callTool(tool, mockServer, { path: '/some/endpoint' });

    expect(mockServer.asked).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });
});


describe('API tool handlers — the input_required question', () => {
  const RUN = {
    path: '/failure-flags/experiments/{id}/run',
    pathParams: { id: 'exp-123' },
    queryParams: { teamId: 'team-1' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is returned without sending the request', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);

    const result = await tool.handler(RUN, { mcpReq: { envelope: mockServer.envelope } });

    expect(result).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        confirm: {
          method: 'elicitation/create',
          params: {
            message: expect.stringContaining('Endpoint: POST /failure-flags/experiments/exp-123/run'),
            requestedSchema: { properties: { confirmed: { type: 'boolean' } } },
          },
        },
      },
    });
    // Claude treats a required boolean differently from one surface to another.
    const question = (result as { inputRequests: { confirm: { params: { requestedSchema: object } } } }).inputRequests.confirm;
    expect(question.params.requestedSchema).not.toHaveProperty('required');
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  async function stateFor(tool: { handler: (args: never, ctx?: CallContext) => Promise<unknown> }, args: object, envelope: Record<string, unknown>) {
    const first = (await tool.handler(args as never, { mcpReq: { envelope } })) as { requestState?: string };
    return first.requestState;
  }

  it.each<[string, Record<string, unknown>]>([
    ['with something other than an elicitation', { roots: [] }],
    ['declining, whatever its content says', { action: 'decline', content: { confirmed: true } }],
  ])('cancels when the retry answers %s', async (_label, answer) => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);
    const state = await stateFor(tool, RUN, mockServer.envelope);

    await expect(
      tool.handler(RUN, { mcpReq: { envelope: mockServer.envelope, inputResponses: { confirm: answer }, requestState: () => state } }),
    ).rejects.toThrow('Execution cancelled');
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it.each<[string, (state: string | undefined) => unknown, Record<string, unknown>]>([
    ['sent unasked, with no question state', () => undefined, RUN],
    ['for a different request', (state) => state, { ...RUN, pathParams: { id: 'exp-other' } }],
    ['for a request whose URL query differs', (state) => state, { ...RUN, path: `${RUN.path}?dryRun=false` }],
    ['for a request whose queryParams differ', (state) => state, { ...RUN, queryParams: { teamId: 'team-2' } }],
    ['for a request whose body differs', (state) => state, { ...RUN, body: { reason: 'other' } }],
  ])('asks again rather than accept an answer %s', async (_label, echo, args) => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never);
    const state = await stateFor(tool, RUN, mockServer.envelope);

    const result = await tool.handler(args as never, {
      mcpReq: {
        envelope: mockServer.envelope,
        inputResponses: { confirm: { action: 'accept', content: { confirmed: true } } },
        requestState: () => echo(state),
      },
    });

    expect(result).toMatchObject({ resultType: 'input_required' });
    expect(mockApi.execute).not.toHaveBeenCalled();
  });
});
