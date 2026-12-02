import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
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

function makeMockServer(elicitResponse: { action: string; content?: Record<string, unknown> }) {
  return {
    server: {
      elicitInput: vi.fn().mockResolvedValue(elicitResponse),
    },
  };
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
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    const call = mockServer.server.elicitInput.mock.calls[0][0];
    expect(call.message).toContain('EXPERIMENTS_RUN');
    expect(call.message).toContain('Endpoint: POST /failure-flags/experiments/exp-123/run');
  });

  it('proceeds with the API call when the user confirms', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    });

    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('throws and does NOT call the API when the user declines (confirmed: false)', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: false } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({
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
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
      }),
    ).rejects.toThrow('Execution cancelled');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('skips elicitation entirely for endpoints without _RUN privileges', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createReadGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({ path: '/failure-flags/experiments' });

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the call when elicitInput throws (e.g. client does not support elicitation)', async () => {
    // Claude Desktop raises MCP error -32601 when elicitation is unsupported.
    const mockServer = {
      server: {
        elicitInput: vi.fn().mockRejectedValue(new Error('MCP error -32601: Method not found')),
      },
    };
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({
        path: '/failure-flags/experiments/{id}/run',
        pathParams: { id: 'exp-123' },
        queryParams: { teamId: 'team-1' },
      }),
    ).rejects.toThrow('MCP client does not support interactive prompts');

    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('error message hints at confirmExecution when elicitation is unsupported', async () => {
    const mockServer = {
      server: {
        elicitInput: vi.fn().mockRejectedValue(new Error('MCP error -32601: Method not found')),
      },
    };
    const tool = createCreateGremlinApiTool(makeMockApi() as never, mockServer as never);

    const err = await tool.handler({
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
    }).catch((e: unknown) => e);

    expect(err instanceof Error && err.message).toContain('confirmExecution: true');
  });

  it('skips elicitation and proceeds when confirmExecution is true', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
      confirmExecution: true,
    });

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('does not skip elicitation when confirmExecution is false', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      path: '/failure-flags/experiments/{id}/run',
      pathParams: { id: 'exp-123' },
      queryParams: { teamId: 'team-1' },
      confirmExecution: false,
    });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
  });

  it('skips elicitation for endpoints with only non-_RUN permissions', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    // POST /failure-flags/experiments requires EXPERIMENTS_WRITE, not a _RUN permission
    await tool.handler({ method: 'POST', path: '/failure-flags/experiments', body: {} });

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('prompts for a _RUN endpoint addressed by its concrete path', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createCreateGremlinApiTool(makeMockApi() as never, mockServer as never);

    await tool.handler({ path: '/failure-flags/experiments/exp-123/run' });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    expect(mockServer.server.elicitInput.mock.calls[0][0].message).toContain('EXPERIMENTS_RUN');
  });

  it('prompts for a write that matches no endpoint in the spec', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createCreateGremlinApiTool(makeMockApi() as never, mockServer as never);

    await tool.handler({ path: '/no/such/endpoint' });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    expect(mockServer.server.elicitInput.mock.calls[0][0].message).toContain(
      'No endpoint in the Gremlin API spec matches this request',
    );
  });

  it('rejects unresolved path variables before prompting', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(tool.handler({ path: '/failure-flags/experiments/{id}/run' })).rejects.toThrow(
      'unresolved template variables',
    );

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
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
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      method: 'PUT',
      path: '/scenarios/{guid}',
      pathParams: { guid: 's-1' },
      body: { name: 'n' },
    });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    expect(mockServer.server.elicitInput.mock.calls[0][0].message).toContain(
      'This endpoint can start a live chaos experiment, now or later through a schedule.',
    );
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('prompts, naming the field, for a body that sends an impact field', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const tool = createUpdateGremlinApiTool(makeMockApi() as never, mockServer as never);

    await tool.handler({
      method: 'PATCH',
      path: '/services/{serviceId}',
      pathParams: { serviceId: 'svc-1' },
      body: { name: 'n', scheduleSettings: {} },
    });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    expect(mockServer.server.elicitInput.mock.calls[0][0].message).toContain(
      'This request sets scheduleSettings',
    );
  });

  it('does not prompt for a body that sends none of the impact fields', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({
      method: 'PATCH',
      path: '/services/{serviceId}',
      pathParams: { serviceId: 'svc-1' },
      body: { name: 'n' },
    });

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the call when declined', async () => {
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({ method: 'PUT', path: '/scenarios/s-1', body: { name: 'n' } }),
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
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({ method: 'PATCH', ...args, body: { prefs: { haltAllMoratorium: false } } });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    const { message } = mockServer.server.elicitInput.mock.calls[0][0];
    expect(message).toContain('This request sets prefs.haltAllMoratorium');
    expect(message).toContain('Endpoint: PATCH /companies/c-1');
    expect(mockApi.execute).toHaveBeenCalledWith('PATCH', 'companies/c-1', undefined, {
      prefs: { haltAllMoratorium: false },
    });
  });

  it.each(['.', '..'])('refuses a path parameter of %j, without prompting', async value => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({
        method: 'PATCH',
        path: '/services/{serviceId}/companies/c-1',
        pathParams: { serviceId: value },
        body: {},
      }),
    ).rejects.toThrow(`Path parameter serviceId cannot be "${value}"`);

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('refuses a path that resolves outside the API, without prompting', async () => {
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createUpdateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(
      tool.handler({ method: 'PATCH', path: 'services/..\\..\\companies\\c-1', body: {} }),
    ).rejects.toThrow('outside the Gremlin API');

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('gives the reason when the client cannot elicit', async () => {
    const mockServer = {
      server: {
        elicitInput: vi.fn().mockRejectedValue(new Error('MCP error -32601: Method not found')),
      },
    };
    const tool = createUpdateGremlinApiTool(makeMockApi() as never, mockServer as never);

    const err = await tool
      .handler({ method: 'PATCH', path: '/services/svc-1', body: { scheduleSettings: null } })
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
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({ path: '/some/endpoint' });

    expect(mockServer.server.elicitInput).toHaveBeenCalledOnce();
    expect(mockServer.server.elicitInput.mock.calls[0][0].message).toContain(
      'could not be loaded',
    );
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });

  it('blocks the write when the prompt is declined', async () => {
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec unreachable'));
    const mockServer = makeMockServer({ action: 'decline' });
    const mockApi = makeMockApi();
    const tool = createCreateGremlinApiTool(mockApi as never, mockServer as never);

    await expect(tool.handler({ path: '/some/endpoint' })).rejects.toThrow(
      /Execution cancelled/,
    );
    expect(mockApi.execute).not.toHaveBeenCalled();
  });

  it('does not prompt for a read, which cannot start anything', async () => {
    // Failing closed on a GET would prompt on every read during a spec outage, for no gain.
    vi.mocked(specLoader.getSpec).mockRejectedValueOnce(new Error('spec unreachable'));
    const mockServer = makeMockServer({ action: 'accept', content: { confirmed: true } });
    const mockApi = makeMockApi();
    const tool = createReadGremlinApiTool(mockApi as never, mockServer as never);

    await tool.handler({ path: '/some/endpoint' });

    expect(mockServer.server.elicitInput).not.toHaveBeenCalled();
    expect(mockApi.execute).toHaveBeenCalledOnce();
  });
});
