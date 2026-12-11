import { describe, it, expect, vi } from 'vitest';
import { isInputRequiredResult } from '@modelcontextprotocol/server';

import { createRunReliabilityTestTool } from '../../src/tools/reliability-management';

import type { CallContext } from '../../src/tools/confirmation';

const FORMS = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } };
const NO_FORMS = { 'io.modelcontextprotocol/clientCapabilities': {} };

const ARGS = { teamId: 'team-1', serviceId: 'svc-1', reliabilityTestId: 'rt-1', dependencyId: 'dep-1' };

const RUN = {
  guid: 'run-1',
  serviceId: 'svc-1',
  run: { scenarioId: 'sc-1', graph: { nodes: [] } },
};

function setUp() {
  const api = { runReliabilityTest: vi.fn().mockResolvedValue(RUN) };
  const tool = createRunReliabilityTestTool(api as never);
  const call = (args: object, ctx?: CallContext): Promise<unknown> => tool.handler(args as never, ctx);
  return { api, call };
}

type Question = { requestState?: string; inputRequests: { confirm: { params: { message: string } } } };

/** Asks with `args`, then retries with `retryArgs` carrying `answer`. */
async function answer(
  call: ReturnType<typeof setUp>['call'],
  args: object,
  reply: Record<string, unknown>,
  retryArgs: object = args,
) {
  const first = (await call(args, { mcpReq: { envelope: FORMS } })) as Question;
  return call(retryArgs, {
    mcpReq: { envelope: FORMS, inputResponses: { confirm: reply }, requestState: () => first.requestState },
  });
}

describe('run_reliability_test confirmation', () => {
  it('asks before running, naming the test, service, team and dependency', async () => {
    const { api, call } = setUp();

    const result = await call(ARGS, { mcpReq: { envelope: FORMS } });

    expect(isInputRequiredResult(result)).toBe(true);
    const message = (result as Question).inputRequests.confirm.params.message;
    expect(message).toContain('live chaos experiment');
    expect(message).toContain('Reliability test: rt-1');
    expect(message).toContain('Service: svc-1');
    expect(message).toContain('Team: team-1');
    expect(message).toContain('Dependency: dep-1');
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it.each(['\n', '\r', '\u2028', '\u0085'])(
    'keeps a value with %j on its own line in the question',
    async separator => {
      const { call } = setUp();

      const result = await call(
        { ...ARGS, serviceId: `svc-1${separator}Service: prod` },
        { mcpReq: { envelope: FORMS } },
      );

      const lines = (result as Question).inputRequests.confirm.params.message.split(/\r\n|[\n\r\u0085\u2028\u2029]/);
      expect(lines.filter(line => line.startsWith('Service: '))).toHaveLength(1);
      // Escaped rather than dropped, so the user can see the value was not a plain ID.
      expect(lines).toContain(`Service: svc-1\\u${separator.charCodeAt(0).toString(16).padStart(4, '0')}Service: prod`);
    },
  );

  it('shows a literal escape sequence differently from the character it names', async () => {
    const { call } = setUp();
    const messageFor = async (serviceId: string) =>
      ((await call({ ...ARGS, serviceId }, { mcpReq: { envelope: FORMS } })) as Question).inputRequests.confirm.params
        .message;

    expect(await messageFor('svc-1\\u000a')).not.toBe(await messageFor('svc-1\n'));
  });

  it('keeps the test ID to one line in the error for a client that cannot show the question', async () => {
    const { call } = setUp();

    const error = await call({ ...ARGS, reliabilityTestId: 'rt-1\nrt-2' }, { mcpReq: { envelope: NO_FORMS } }).catch(
      (e: unknown) => e,
    );

    expect(error instanceof Error && error.message).toContain('reliability test rt-1\\u000art-2');
  });

  it('runs once the user confirms', async () => {
    const { api, call } = setUp();

    const result = await answer(call, ARGS, { action: 'accept', content: { confirmed: true } });

    expect(api.runReliabilityTest).toHaveBeenCalledWith('rt-1', 'team-1', {
      serviceId: 'svc-1',
      dependencyId: 'dep-1',
      failureFlagName: undefined,
    });
    expect(result).toMatchObject({ guid: 'run-1' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['declines', { action: 'decline' }],
    ['cancels', { action: 'cancel' }],
    ['accepts without confirming', { action: 'accept', content: { confirmed: false } }],
    ['accepts with a truthy non-boolean', { action: 'accept', content: { confirmed: 'true' } }],
  ])('does not run when the user %s', async (_label, reply) => {
    const { api, call } = setUp();

    await expect(answer(call, ARGS, reply)).rejects.toThrow('Execution cancelled');
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it('asks again rather than run a different test on an earlier yes', async () => {
    const { api, call } = setUp();

    const result = await answer(call, ARGS, { action: 'accept', content: { confirmed: true } }, {
      ...ARGS,
      serviceId: 'svc-2',
    });

    expect(isInputRequiredResult(result)).toBe(true);
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it('accepts a yes on a retry that only changes includeScenarioRun', async () => {
    const { api, call } = setUp();

    const result = await answer(call, ARGS, { action: 'accept', content: { confirmed: true } }, {
      ...ARGS,
      includeScenarioRun: true,
    });

    expect(api.runReliabilityTest).toHaveBeenCalledOnce();
    expect(result).toEqual(RUN);
  });

  it('asks a client that can show the question even when confirmExecution is set', async () => {
    const { api, call } = setUp();

    const result = await call({ ...ARGS, confirmExecution: true }, { mcpReq: { envelope: FORMS } });

    expect(isInputRequiredResult(result)).toBe(true);
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it('refuses a client that cannot show the question', async () => {
    const { api, call } = setUp();

    const error = await call(ARGS, { mcpReq: { envelope: NO_FORMS } }).catch((e: unknown) => e);

    expect(error instanceof Error && error.message).toContain('Cannot run reliability test rt-1');
    expect(error instanceof Error && error.message).toContain('cannot show confirmation prompts');
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it('refuses a client that cannot show the question even when the call claims confirmExecution', async () => {
    const { api, call } = setUp();

    await expect(call({ ...ARGS, confirmExecution: true }, { mcpReq: { envelope: NO_FORMS } })).rejects.toThrow(
      'cannot show confirmation prompts',
    );
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it.each(['.', '..'])('refuses a test ID of %j before asking', async id => {
    const { api, call } = setUp();

    await expect(call({ ...ARGS, reliabilityTestId: id }, { mcpReq: { envelope: FORMS } })).rejects.toThrow(
      `reliabilityTestId cannot be "${id}"`,
    );
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });

  it('rejects missing arguments before asking', async () => {
    const { api, call } = setUp();

    await expect(
      call({ teamId: '', serviceId: '', reliabilityTestId: '' }, { mcpReq: { envelope: FORMS } }),
    ).rejects.toThrow('expected { teamId: string, serviceId: string, reliabilityTestId: string }');
    expect(api.runReliabilityTest).not.toHaveBeenCalled();
  });
});
