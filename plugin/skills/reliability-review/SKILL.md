---
name: reliability-review
description: Review how reliable a service is in Gremlin. Use when the user asks about a service's reliability score, its failing, expired or never-run reliability tests, its risks or dependencies, what to test next, or wants a reliability summary of one or more services.
---

# Reliability review

Summarize a service's reliability from Gremlin and recommend what to test next. This skill only
reads; it never starts a test.

## 1. Find the service

- Call `list_services` and match the service the user named. If several match, or none does, show
  the closest names and ask which one they mean.
- Keep the service's `serviceId` and `teamId`; every later call needs both.
- For "all my services" or a team-wide summary, run the steps below per service and keep each
  service to a few lines.

## 2. Gather the data

These calls are independent, so make them together:

- `get_reliability_report`: the overall `reliabilityScore`, and per category its `score` and
  `policyStates`. Each policy state is one test, with a `result` of `PASSED`, `FAILED`, `EXPIRED`
  (the last result is too old to count) or `NEVER_RUN`, and the `reliabilityTestId`,
  `dependencyId` or `failureFlagName` it targets.
- `list_service_risks`: the risks Gremlin has detected for the service.
- `get_service_dependencies`: the service's dependencies. `isSpof` marks a single point of failure.
- `get_service_status_checks`: the health checks that halt a test when the service degrades.

For a failed test the user asks about, `get_reliability_experiments` with its `testId` and
`dependencyId` and a small `limit` shows its recent runs. Leave `includeScenarioRun` unset; the
full run graph is large and rarely needed.

## 3. Report

Lead with one line: the service, its team, and its overall score. Then:

- **By category:** each category's score, and the tests in it that failed, expired or never ran.
  Name dependencies by name rather than ID.
- **Risks:** each detected risk in a sentence.
- **Gaps:** a service with no status checks cannot halt a test on its own if it degrades. A
  dependency marked as a single point of failure is expected to take the service down when it
  fails.
- **Next tests:** one to three tests to run next, and why. Prefer failed tests whose cause may now
  be fixed, then never-run and expired tests in the lowest-scoring categories. Point out when a
  recommended test targets a single point of failure.

Summarize; don't paste raw JSON. If a call fails because the user lacks a privilege, say which call
failed and carry on with the rest.

## Running a test

If the user wants to run a recommended test, follow the `run-reliability-test` skill. Don't start a
test from this one.
