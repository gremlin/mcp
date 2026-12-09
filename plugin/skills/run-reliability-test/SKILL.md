---
name: run-reliability-test
description: Run a Gremlin reliability test against a service, or check on or stop one that is running. Use when the user asks to run, rerun or start a reliability test, to test a service's dependency, scalability or redundancy in Gremlin, or asks how a running test is going.
---

# Run a reliability test

A reliability test runs a live chaos experiment against the service's real targets. Check that it
is safe to run, make sure the user knows exactly what will run, then run it.

## 1. Identify the test

- Find the service with `list_services`, and keep its `serviceId` and `teamId`.
- Find the test in `get_reliability_report`. Each entry in a category's `policyStates` gives a
  `reliabilityTestId`, and a `dependencyId` or `failureFlagName` when the test targets one.
- To rerun a test that ran before, take the same values from `get_reliability_experiments`.
- If the user's description matches more than one test, list them and ask which one.

## 2. Check before running

Make these calls together:

- `get_pending_test_runs`: tests queued for the service that have not started yet.
- `get_reliability_experiments` with the `serviceId` and `teamId`, no `testId`, and `limit` 1: the
  service's latest run, whichever test it was. If it has no end time yet, a test is still running.
- `get_service_status_checks`: the checks that halt a test when the service degrades.
- `get_service_dependencies`: which dependencies are single points of failure (`isSpof`).

Then:

- If a test is queued or still running, tell the user and stop. The run would be refused.
- If the service has no status checks, tell the user that nothing will halt the test if the
  service degrades, and ask whether to go ahead.
- If the test targets a dependency marked `isSpof`, say plainly that failing it is expected to take
  the service down.

## 3. Run it

Tell the user, in a few lines, what will run: the test, the service and team, and the dependency or
failure flag it targets. Then call `run_reliability_test`.

The connector asks the user to confirm every run before it starts, and their answer decides. If
they decline or dismiss the question, the test does not run; say so and don't retry.

Set `confirmExecution` only when the tool's error says the client cannot show the question, and
only after the user has said yes to this exact run in the conversation. Never set it after the user
has declined.

## 4. Follow up

- When the run starts, report its `guid` and the scenario's status, and keep the `guid`: it is how
  you find this run again. Tests take several minutes.
- When the user asks how it is going, call `get_reliability_experiments` with the test's `testId`
  and `dependencyId` and a `limit` of 5, and pick the run with that `guid`. A newer run of the same
  test may have started since, so don't assume the latest run is this one. If the `guid` isn't in
  the results, ask for more. Check when asked rather than polling repeatedly.
- When it finishes, report whether it passed and, if it failed, the diagnosis summary when there is
  one.

## Stopping a test

A reliability test runs as a scenario. To halt it, call `create_gremlin_api` with path
`/scenarios/halt/{guid}/runs/{runNumber}`, `pathParams` `guid` set to the run's `run.scenarioId`
and `runNumber` to its `run.runNumber`, `queryParams` `teamId`, and a `body` with a short `reason`.
Halt as soon as the user asks; halting reduces impact rather than adding it.
