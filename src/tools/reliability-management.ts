import z from "zod";
import { assertRequiredParams, GremlinApi, GremlinApiError, pathSegment, ReliabilityTestRun, wrapGremlinError } from "../client/gremlin";
import { CONFIRM_EXECUTION_FIELD, confirmBeforeRunning, type CallContext } from "./confirmation";

/**
 * Strip the bulky ScenarioRunResponse down to the fields Claude actually
 * needs for decision-making. The full `graph` (which can be enormous) is
 * replaced with a compact summary.
 */
function summarizeScenarioRun(testRun: ReliabilityTestRun): ReliabilityTestRun {
    const { graph: _graph, ...runSummary } = testRun.run;
    return {
        ...testRun,
        run: runSummary as ReliabilityTestRun["run"],
    };
}

export function createGetReliabilityExperimentTool(api: GremlinApi) {
    return {
        name: "get_reliability_experiments",
        title: "Get Reliability Experiments",
        description: "Retrieves recent reliability experiment for a specific service.",
        annotations: { readOnlyHint: true },
        schema: {
            teamId: z.string().describe("The ID of the team that owns the service."),
            serviceId: z.string().describe("The ID of the service to retrieve the reliability experiment."),
            dependencyId: z.string().optional().describe("The ID of the dependency to retrieve the reliability experiment for, if applicable."),
            testId: z.string().optional().describe("The ID of the reliability test to retrieve the experiment for, if applicable."),
            limit: z.number().optional().describe("The maximum number of results to return. Defaults to 100."),
            includeScenarioRun: z.boolean().optional().describe("Include the full scenario run graph data. Defaults to false. Only set to true when you need detailed step-by-step execution data."),
        },
        handler: async (args: { serviceId: string, teamId: string, dependencyId?: string, testId?: string, limit?: number, includeScenarioRun?: boolean }) => {
            const { serviceId, teamId, dependencyId, testId, limit, includeScenarioRun } = args;
            assertRequiredParams(
                Boolean(serviceId) && Boolean(teamId),
                `got ${JSON.stringify(args)} but expected { serviceId: string, teamId: string }`,
            );

            try {
                const results = await api.getReliabilityExperiment(serviceId, teamId, dependencyId, testId, limit);
                if (includeScenarioRun) {
                    return results;
                }
                if ("items" in results) {
                    results.items = results.items.map(summarizeScenarioRun);
                } else {
                    return summarizeScenarioRun(results);
                }
                return results;
            } catch (error) {
                console.error(`Error fetching reliability report`, error);
                throw wrapGremlinError('Failed to fetch reliability report', error);
            }
        }
    }
}

export function createGetReliabilityReportTool(api: GremlinApi) {
    return {
        name: "get_reliability_report",
        title: "Get Reliability Report",
        description: "Retrieves the reliability report for a specific service.",
        annotations: { readOnlyHint: true },
        schema: {
            teamId: z.string().describe("The ID of the team that owns the service."),
            serviceId: z.string().describe("The ID of the service to retrieve the reliability report."),
            date: z.string().optional().describe("The date for which to retrieve the reliability report, in YYYY-MM-DD format. Defaults to today."),
        },
        handler: async (args: { serviceId: string, teamId: string, date?: string }) => {
            const { serviceId, teamId, date } = args;
            assertRequiredParams(
                Boolean(serviceId) && Boolean(teamId),
                `got ${JSON.stringify(args)} but expected { serviceId: string, teamId: string }`,
            );

            try {
                return  await api.getReliabilityReport(serviceId, teamId, date);
            } catch (error) {
                console.error(`Error fetching reliability report`, error);
                throw wrapGremlinError('Failed to fetch reliability report', error);
            }
        }
    }
}

export function createGetCurrentTestSuiteTool(api: GremlinApi) {
    return {
        name: "get_current_test_suite",
        title: "Get Current Test Suite",
        description: "Retrieves the current test suite for a specific team. Or all if no team is specified.",
        annotations: { readOnlyHint: true },
        schema: {
            teamId: z.string().optional().describe("The ID of the team you're examining the current test suite for."),
        },
        handler: async (args: { teamId?: string }) => {
            const { teamId } = args;

            try {
                const testSuites = await api.getAllTestSuite()
                if (!teamId) {
                    return testSuites;
                }

                if (!testSuites || !Array.isArray(testSuites)) {
                    // The API call succeeded but returned a shape we didn't expect —
                    // not something the caller's teamId argument could have caused.
                    throw new GremlinApiError("No test suites found or invalid format.", { isInputError: false });
                }

                if (testSuites.length === 0) {
                    return [];
                }

                // Filter test suites by teamId
                if (!testSuites.some(suite => suite.targetTeamIds.includes(teamId))) {
                    // A different teamId could plausibly return results.
                    throw new GremlinApiError(`No test suites found for team ID: ${teamId}`, { isInputError: true });
                }

                // Return only test suites that target the specified team
                return testSuites.filter(suite => suite.targetTeamIds.includes(teamId));
            } catch (error) {
                console.error(`Error fetching current test suite`, error);
                throw wrapGremlinError('Failed to fetch current test suite', error);
            }
        }
    }
}

export function createRunReliabilityTestTool(api: GremlinApi) {
    return {
        name: "run_reliability_test",
        title: "Run Reliability Test",
        description: [
            "Run a reliability test for a service.",
            "Use get_reliability_report to discover valid reliabilityTestId, dependencyId, and failureFlagName values for a service.",
            "You can also extract these parameters from a previous reliability test run (via get_reliability_experiments) to rerun a test.",
            "Requires the SERVICES_RUN privilege.",
            "Every run starts a live chaos experiment, so the user is asked to confirm it first.",
            "This call may fail with HTTP 400 if a test is already running or scheduled for the service.",
            "When this happens, use get_pending_test_runs to see what is queued and wait for it to finish before retrying.",
        ].join(" "),
        schema: {
            teamId: z.string().describe("The ID of the team that owns the service."),
            serviceId: z.string().describe("The ID of the service to run the reliability test against."),
            reliabilityTestId: z.string().describe("The ID of the reliability test to run. Found in the reliability report's policyStates as 'reliabilityTestId'."),
            dependencyId: z.string().optional().describe("The ID of the dependency to target, if the test is a dependency test. Found in the reliability report's policyStates."),
            failureFlagName: z.string().optional().describe("The name of the failure flag to target, if the test uses failure flags. Found in the reliability report's policyStates."),
            includeScenarioRun: z.boolean().optional().describe("Include the full scenario run graph data. Defaults to false. Only set to true when you need detailed step-by-step execution data."),
            confirmExecution: CONFIRM_EXECUTION_FIELD,
        },
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
        },
        handler: async (args: { teamId: string, serviceId: string, reliabilityTestId: string, dependencyId?: string, failureFlagName?: string, includeScenarioRun?: boolean, confirmExecution?: boolean }, ctx?: CallContext) => {
            const { teamId, serviceId, reliabilityTestId, dependencyId, failureFlagName, includeScenarioRun, confirmExecution } = args;
            assertRequiredParams(
                Boolean(teamId) && Boolean(serviceId) && Boolean(reliabilityTestId),
                `got ${JSON.stringify(args)} but expected { teamId: string, serviceId: string, reliabilityTestId: string }`,
            );
            // The client refuses it too; checked here so the user is never asked about a run that
            // cannot be sent.
            pathSegment('reliabilityTestId', reliabilityTestId);

            const question = confirmBeforeRunning(ctx, {
                reason: "This starts a reliability test, which runs a live chaos experiment against the service.",
                subject: `reliability test ${reliabilityTestId}`,
                details: [
                    `Reliability test: ${reliabilityTestId}`,
                    `Service: ${serviceId}`,
                    `Team: ${teamId}`,
                    ...(dependencyId ? [`Dependency: ${dependencyId}`] : []),
                    ...(failureFlagName ? [`Failure flag: ${failureFlagName}`] : []),
                ],
                // includeScenarioRun only shapes the result, so a retry may change it.
                binding: ["run_reliability_test", teamId, serviceId, reliabilityTestId, dependencyId ?? null, failureFlagName ?? null],
                confirmExecution,
            });
            if (question) return question;

            try {
                const result = await api.runReliabilityTest(reliabilityTestId, teamId, {
                    serviceId,
                    dependencyId,
                    failureFlagName,
                });
                if (includeScenarioRun) {
                    return result;
                }
                return summarizeScenarioRun(result);
            } catch (error) {
                console.error(`Error running reliability test`, error);
                throw wrapGremlinError('Failed to run reliability test', error);
            }
        }
    }
}

export function createGetPendingTestRunsTool(api: GremlinApi) {
    return {
        name: "get_pending_test_runs",
        title: "Get Pending Test Runs",
        annotations: { readOnlyHint: true },
        description: [
            "Get pending reliability test runs for a service, ordered by expected trigger time.",
            "Shows tests queued via schedule, Run All, or manual trigger that have not yet started.",
            "Use this to check whether a test is already queued before calling run_reliability_test,",
            "or to understand why run_reliability_test returned a 400 error.",
        ].join(" "),
        schema: {
            teamId: z.string().describe("The ID of the team that owns the service."),
            serviceId: z.string().describe("The ID of the service to check for pending test runs."),
        },
        handler: async (args: { teamId: string, serviceId: string }) => {
            const { teamId, serviceId } = args;
            assertRequiredParams(
                Boolean(teamId) && Boolean(serviceId),
                `got ${JSON.stringify(args)} but expected { teamId: string, serviceId: string }`,
            );

            try {
                return await api.getPendingTestRuns(serviceId, teamId);
            } catch (error) {
                console.error(`Error fetching pending test runs`, error);
                throw wrapGremlinError('Failed to fetch pending test runs', error);
            }
        }
    }
}

export function createGetRecentReliabilityTestsTool(api: GremlinApi) {
    return {
        name: "get_recent_reliability_tests",
        title: "Get Recent Reliability Tests",
        description: "Retrieves recent reliability tests for a given team.",
        annotations: { readOnlyHint: true },
        schema: {
            teamId: z.string().describe("The ID of the team that owns the service."),
            pageSize: z.number().optional().describe("The maximum number of results to return. Defaults to 5."),
            pageToken: z.string().optional().describe("The token for pagination, if applicable."),
        },
        handler: async (args: { teamId: string, pageSize?: number, pageToken?: string }) => {
            const { teamId, pageSize, pageToken } = args;
            let limit = pageSize;
            assertRequiredParams(Boolean(teamId), `got ${JSON.stringify(args)} but expected { teamId: string }`);

            if (!limit) {
                limit = 5;
            }

            try {
                return await api.getRecentReliabilityTests(teamId, limit, pageToken);
            } catch (error) {
                console.error(`Error fetching recent reliability tests`, error);
                throw wrapGremlinError('Failed to fetch recent reliability tests', error);
            }
        }
    }
}