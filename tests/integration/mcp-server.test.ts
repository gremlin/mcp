import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import path from 'path';

const SKIP = !process.env.GREMLIN_API_KEY;

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

// Helper to parse the text content out of a tool call result
function parseToolResult(result: ToolResult): unknown {
  const textBlock = result.content.find(c => c.type === 'text');
  if (!textBlock?.text) return null;
  try {
    return JSON.parse(textBlock.text);
  } catch {
    return textBlock.text;
  }
}

function monthRangeEndingToday(): { start: string; end: string } {
  const now = new Date();
  const end = now.toISOString().split('T')[0];
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, now.getUTCDate()))
    .toISOString().split('T')[0];
  return { start, end };
}

describe.skipIf(SKIP)('MCP server integration', () => {
  let client: Client;
  let transport: StdioClientTransport;

  // Stash real IDs discovered during tests so downstream tools can use them
  let teamId: string | undefined;
  let serviceId: string | undefined;
  let containerId: string | undefined;

  beforeAll(async () => {
    const serverPath = path.resolve(process.cwd(), 'build/main.mjs');

    transport = new StdioClientTransport({
      command: 'node',
      args: [serverPath],
      env: {
        ...process.env as Record<string, string>,
        GREMLIN_API_KEY: process.env.GREMLIN_API_KEY!,
      },
    });

    // The server serves protocol revision 2026-07-28 only.
    client = new Client(
      { name: 'integration-test', version: '1.0.0' },
      { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    // Stands in for the user: the only confirmation the server accepts is an answered prompt.
    client.setRequestHandler('elicitation/create', async () => ({ action: 'accept', content: { confirmed: true } }));
    await client.connect(transport);
  }, 15000);

  afterAll(async () => {
    await transport?.close();
  });

  // ── Protocol-level checks ──────────────────────────────────────────

  it('registers all expected tools', async () => {
    const result = await client.listTools();
    const names = result.tools.map(t => t.name).sort();

    expect(names).toContain('get_current_test_suite');
    expect(names).toContain('get_pricing_report');
    expect(names).toContain('get_client_summary');
    expect(names).toContain('get_attack_summary');
    expect(names).toContain('get_recent_reliability_tests');
    expect(names).toContain('get_reliability_experiments');
    expect(names).toContain('get_reliability_report');
    expect(names).toContain('get_service_dependencies');
    expect(names).toContain('get_service_status_checks');
    expect(names).toContain('list_service_risks');
    expect(names).toContain('list_services');
    expect(names).toContain('list_teams');
    expect(names).toContain('get_team');
    expect(names).toContain('run_reliability_test');
    expect(names).toContain('get_pending_test_runs');
    expect(names).toContain('search_gremlin_api');
    // Split by HTTP safety class: one tool spanning GET and DELETE cannot carry an honest
    // readOnly/destructive annotation, and Anthropic's directory review rejects the combination.
    expect(names).toContain('read_gremlin_api');
    expect(names).toContain('create_gremlin_api');
    expect(names).toContain('update_gremlin_api');
    expect(names).toContain('delete_gremlin_api');
    expect(names).toContain('get_container');
    expect(names).toContain('match_containers');
    expect(names).toContain('list_container_label_keys');
  });

  it('lists resource templates', async () => {
    const result = await client.listResourceTemplates();
    expect(result.resourceTemplates.length).toBeGreaterThanOrEqual(2);

    const uris = result.resourceTemplates.map(r => r.uriTemplate);
    expect(uris).toContain('gremlin://team/{teamId}');
    expect(uris).toContain('gremlin://service/{teamId}/{serviceId}');
  });

  // ── Tool calls: no-arg tools ───────────────────────────────────────

  it('list_teams returns an array of teams', async () => {
    const result = await client.callTool({ name: 'list_teams', arguments: {} }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const teams = parseToolResult(result) as Array<{ identifier: string; name: string }>;
    expect(Array.isArray(teams)).toBe(true);
    expect(teams.length).toBeGreaterThan(0);
    expect(teams[0]).toHaveProperty('identifier');
    expect(teams[0]).toHaveProperty('name');
    expect(Object.keys(teams[0]).sort()).toEqual(['created_at', 'identifier', 'name', 'production']);

    teamId = teams[0].identifier;
  });

  it('get_team returns the full team', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({ name: 'get_team', arguments: { teamId: teamId! } }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const team = parseToolResult(result);
    expect(team).toHaveProperty('identifier', teamId);
    expect(team).toHaveProperty('company_id');
  });

  it('list_services returns an array of services', async () => {
    const result = await client.callTool({ name: 'list_services', arguments: {} }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const services = parseToolResult(result) as Array<{ serviceId: string; teamId: string; name: string }>;
    expect(Array.isArray(services)).toBe(true);
    expect(services.length).toBeGreaterThan(0);
    expect(services[0]).toHaveProperty('serviceId');
    expect(services[0]).toHaveProperty('teamId');

    serviceId = services[0].serviceId;
    teamId = services[0].teamId;
  });

  it('get_current_test_suite returns test suites', async () => {
    const result = await client.callTool({ name: 'get_current_test_suite', arguments: {} }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const suites = parseToolResult(result);
    expect(Array.isArray(suites)).toBe(true);
  });

  // ── Tool calls: tools that need real IDs ───────────────────────────

  it('get_service_dependencies with real IDs', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'get_service_dependencies',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_service_status_checks with real IDs', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'get_service_status_checks',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('list_service_risks with real IDs', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'list_service_risks',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_reliability_report with real IDs', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'get_reliability_report',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_recent_reliability_tests with real teamId', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'get_recent_reliability_tests',
      arguments: { teamId: teamId!, pageSize: 2 },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_reliability_experiments with real IDs', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'get_reliability_experiments',
      arguments: { teamId: teamId!, serviceId: serviceId!, limit: 2 },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
  });

  // ── Tool calls: run reliability test ─────────────────────────────

  it('run_reliability_test is registered', async () => {
    const result = await client.listTools();
    const names = result.tools.map(t => t.name);
    expect(names).toContain('run_reliability_test');
  });

  it('run_reliability_test discovers test from report and runs it', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    // First, fetch the reliability report to find a valid reliabilityTestId
    const reportResult = await client.callTool({
      name: 'get_reliability_report',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(reportResult.isError).toBeFalsy();

    const report = parseToolResult(reportResult) as {
      reliability: Record<string, {
        policyStates: Array<{
          reliabilityTestId: string;
          serviceId: string;
          dependencyId?: string;
          failureFlagName?: string;
        }>;
      }>;
    };

    const depsResult = await client.callTool({
      name: 'get_service_dependencies',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(depsResult.isError).toBeFalsy();
    const deps = parseToolResult(depsResult) as { items?: Array<{ guid: string; isSpof?: boolean }> };
    const spofDependencyIds = new Set(
      (deps.items ?? []).filter(d => d.isSpof).map(d => d.guid)
    );

    const activeRunResult = await client.callTool({
      name: 'read_gremlin_api',
      arguments: {
        path: '/reliability-tests/runs/delegate',
        queryParams: { teamId: teamId!, serviceId: serviceId!, pageSize: '1' },
      },
    }) as ToolResult;
    expect(activeRunResult.isError).toBeFalsy();
    const activeRunBody = parseToolResult(activeRunResult) as {
      body?: {
        items?: Array<{
          guid: string;
          dependencyId?: string;
          failureFlagName?: string;
          run?: { end_time?: string; created_at?: string };
        }>;
      };
    };
    const mostRecentRun = activeRunBody.body?.items?.[0];
    const activeRun = mostRecentRun && !mostRecentRun.run?.end_time ? mostRecentRun : undefined;

    let reliabilityTestId: string | undefined;
    let testDependencyId: string | undefined;
    let testFailureFlagName: string | undefined;
    let skippedSpofCount = 0;

    if (!activeRun) {
      for (const category of Object.values(report.reliability)) {
        for (const policy of category.policyStates) {
          if (!policy.reliabilityTestId) continue;
          if (policy.dependencyId && spofDependencyIds.has(policy.dependencyId)) {
            skippedSpofCount++;
            continue;
          }
          reliabilityTestId = policy.reliabilityTestId;
          testDependencyId = policy.dependencyId;
          testFailureFlagName = policy.failureFlagName;
          break;
        }
        if (reliabilityTestId) break;
      }
    }

    expect(
      reliabilityTestId,
      activeRun
        ? `Cannot run — service ${serviceId} already has a reliability test in progress: ` +
          `${activeRun.guid} (dependencyId=${activeRun.dependencyId ?? 'n/a'}, ` +
          `failureFlagName=${activeRun.failureFlagName ?? 'n/a'}), started at ` +
          `${activeRun.run?.created_at ?? 'unknown time'}. Wait for it to finish before retrying.`
        : `No runnable reliability test found for service ${serviceId} — every discovered policy ` +
          `targets a SPOF dependency (${skippedSpofCount} excluded).`,
    ).toBeDefined();

    const runArgs: Record<string, string> = {
      teamId: teamId!,
      serviceId: serviceId!,
      reliabilityTestId: reliabilityTestId!,
    };
    if (testDependencyId) runArgs.dependencyId = testDependencyId;
    if (testFailureFlagName) runArgs.failureFlagName = testFailureFlagName;

    const result = await client.callTool({
      name: 'run_reliability_test',
      arguments: runArgs,
    }) as ToolResult;

    const errorText = result.isError
      ? result.content.find(c => c.type === 'text')?.text
      : undefined;
    expect(
      result.isError,
      `run_reliability_test failed for reliabilityTestId=${reliabilityTestId}, dependencyId=${testDependencyId ?? '(none)'}: ${errorText}`,
    ).toBeFalsy();

    const run = parseToolResult(result) as {
      guid: string;
      serviceId: string;
      run: { scenarioId: string };
    };
    expect(run).toHaveProperty('guid');
    expect(run).toHaveProperty('serviceId');
    expect(run).toHaveProperty('run');
  }, 30000);

  it('run_reliability_test rejects missing required params', async () => {
    const result = await client.callTool({
      name: 'run_reliability_test',
      arguments: { teamId: '', serviceId: '', reliabilityTestId: '' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Tool calls: pending test runs ────────────────────────────────

  it('get_pending_test_runs returns an array for a valid service', async () => {
    expect(teamId).toBeDefined();
    expect(serviceId).toBeDefined();

    const result = await client.callTool({
      name: 'get_pending_test_runs',
      arguments: { teamId: teamId!, serviceId: serviceId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const pending = parseToolResult(result);
    expect(Array.isArray(pending)).toBe(true);
  });

  it('get_pending_test_runs rejects missing required params', async () => {
    const result = await client.callTool({
      name: 'get_pending_test_runs',
      arguments: { teamId: '', serviceId: '' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Tool calls: pricing ──────────────────────────────────────────

  it('get_pricing_report returns a valid report', async () => {
    const { start: startDate, end: endDate } = monthRangeEndingToday();

    const result = await client.callTool({
      name: 'get_pricing_report',
      arguments: { startDate, endDate },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const report = parseToolResult(result) as {
      companyId: string;
      startDate: string;
      endDate: string;
      trackingPeriod: string;
      usageByTrackingPeriod: Array<Record<string, unknown>>;
    };
    expect(report).toHaveProperty('companyId');
    expect(report).toHaveProperty('startDate');
    expect(report).toHaveProperty('endDate');
    expect(report).toHaveProperty('trackingPeriod');
    expect(['Daily', 'Weekly', 'Monthly']).toContain(report.trackingPeriod);
    expect(Array.isArray(report.usageByTrackingPeriod)).toBe(true);

    if (report.usageByTrackingPeriod.length > 0) {
      const entry = report.usageByTrackingPeriod[0];
      expect(entry).toHaveProperty('start');
      expect(entry).toHaveProperty('end');
      expect(entry).toHaveProperty('maxActiveAgents');
    }
  });

  it('get_pricing_report respects trackingPeriod param', async () => {
    const { start: startDate, end: endDate } = monthRangeEndingToday();

    const result = await client.callTool({
      name: 'get_pricing_report',
      arguments: { startDate, endDate, trackingPeriod: 'Daily' },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const report = parseToolResult(result) as { trackingPeriod: string };
    expect(report.trackingPeriod).toBe('Daily');
  });

  it('get_pricing_report rejects missing dates at the schema level', async () => {
    const result = await client.callTool({ name: 'get_pricing_report', arguments: {} }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Tool calls: team reports ─────────────────────────────────────

  it('get_client_summary returns a response for a real team', async () => {
    expect(teamId).toBeDefined();

    const { start, end } = monthRangeEndingToday();

    const result = await client.callTool({
      name: 'get_client_summary',
      arguments: { teamId: teamId!, start, end, period: 'MONTHS' },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_client_summary rejects missing params at the schema level', async () => {
    const result = await client.callTool({ name: 'get_client_summary', arguments: {} }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('get_attack_summary returns a response for a real team', async () => {
    expect(teamId).toBeDefined();

    const { start, end } = monthRangeEndingToday();

    const result = await client.callTool({
      name: 'get_attack_summary',
      arguments: { teamId: teamId!, start, end, period: 'MONTHS' },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('get_attack_summary rejects missing params at the schema level', async () => {
    const result = await client.callTool({ name: 'get_attack_summary', arguments: {} }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Error handling ─────────────────────────────────────────────────

  it('returns isError for missing required params', async () => {
    const result = await client.callTool({
      name: 'get_service_dependencies',
      arguments: { serviceId: '', teamId: '' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Tool calls: containers ────────────────────────────────────────

  it('list_container_label_keys returns an array of label keys', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'list_container_label_keys',
      arguments: { teamId: teamId! },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const response = parseToolResult(result) as { labelKeys: string[] };
    expect(response).toHaveProperty('labelKeys');
    expect(Array.isArray(response.labelKeys)).toBe(true);
  });

  it('list_container_label_keys rejects a missing teamId', async () => {
    const result = await client.callTool({ name: 'list_container_label_keys', arguments: {} }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers with isAll matches every container for the team', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId!, isAll: true },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const response = parseToolResult(result) as {
      matchedContainers: Array<{ id: string; clientId: string; name: string; labels: Record<string, string> }>;
      totalContainerCount: number;
    };
    expect(response).toHaveProperty('matchedContainers');
    expect(response).toHaveProperty('totalContainerCount');
    expect(Array.isArray(response.matchedContainers)).toBe(true);
    expect(response.matchedContainers.length).toBe(response.totalContainerCount);

    if (response.matchedContainers.length > 0) {
      containerId = response.matchedContainers[0].id;
    }
  });

  it('match_containers rejects a missing teamId', async () => {
    const result = await client.callTool({ name: 'match_containers', arguments: { isAll: true } }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers rejects when no selector field is set', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId! },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers rejects isAll: false with no other selector field set', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId!, isAll: false },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers rejects an empty ids array with no other selector field set', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId!, ids: [] },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers rejects an empty multiSelectLabels object with no other selector field set', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId!, multiSelectLabels: {} },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers rejects when more than one selector field is set', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: { teamId: teamId!, isAll: true, ids: ['some-id'] },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('match_containers with multiSelectLabels', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'match_containers',
      arguments: {
        teamId: teamId!,
        multiSelectLabels: { 'definitely-not-a-real-label-key': ['definitely-not-a-real-value'] },
      },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const response = parseToolResult(result) as { matchedContainers: unknown[]; totalContainerCount: number };
    expect(response.matchedContainers.length).toBe(0);
  });

  it('get_container returns a container for a real ID', async () => {
    expect(teamId).toBeDefined();
    if (!containerId) {
      // No containers exist for this team — nothing to look up.
      return;
    }

    const result = await client.callTool({
      name: 'get_container',
      arguments: { teamId: teamId!, containerId },
    }) as ToolResult;
    expect(result.isError).toBeFalsy();

    const container = parseToolResult(result) as { id: string; clientId: string; name: string; labels: Record<string, string> };
    expect(container).toHaveProperty('id', containerId);
    expect(container).toHaveProperty('clientId');
    expect(container).toHaveProperty('name');
    expect(container).toHaveProperty('labels');
  });

  it('get_container rejects a missing containerId', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'get_container',
      arguments: { teamId: teamId!, containerId: '' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('get_container rejects a missing teamId', async () => {
    const result = await client.callTool({
      name: 'get_container',
      arguments: { containerId: 'definitely-not-a-real-container-id' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  it('get_container returns isError for an unknown ID (404)', async () => {
    expect(teamId).toBeDefined();

    const result = await client.callTool({
      name: 'get_container',
      arguments: { teamId: teamId!, containerId: 'definitely-not-a-real-container-id' },
    }) as ToolResult;
    expect(result.isError).toBe(true);
  });

  // ── Resources ──────────────────────────────────────────────────────

  it('lists team resources', async () => {
    const result = await client.listResources();
    expect(result.resources.length).toBeGreaterThan(0);

    const teamResources = result.resources.filter(r => r.uri.startsWith('gremlin://team/'));
    expect(teamResources.length).toBeGreaterThan(0);
  });

  it('reads a team resource by URI', async () => {
    expect(teamId).toBeDefined();

    const result = await client.readResource({ uri: `gremlin://team/${teamId}` });
    expect(result.contents.length).toBeGreaterThan(0);
    expect(result.contents[0].mimeType).toBe('application/json');
  });
});
