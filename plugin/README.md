# Gremlin plugin for Claude

Work with [Gremlin](https://www.gremlin.com) reliability management from a conversation with
Claude. Ask how reliable a service is, what its risks and failing tests are, and which test to
run next, then run that test once you have confirmed it.

## What it contains

- **The Gremlin connector**, `https://mcp.gremlin.com/mcp`, Gremlin's hosted MCP server. It is the
  same server as the Gremlin connector in Claude's directory.
- **Three skills** that tell Claude how to use the connector's tools:
  - `reliability-review`: summarize a service's reliability score, failing and stale tests, risks
    and dependencies, and recommend what to test next. Read-only.
  - `run-reliability-test`: check that a test is safe to run, get your confirmation, run it, and
    report the result.
  - `gremlin-api`: reach Gremlin API endpoints the purpose-built tools don't cover, through the
    connector's API tools.

The plugin has no hooks, commands, agents or scripts, and installs no packages.

## What it connects to and sends

Everything goes through the connector. Claude sends tool calls to `https://mcp.gremlin.com/mcp`,
which calls the Gremlin API (`https://api.gremlin.com`) with your access. Nothing is sent anywhere
else.

## Signing in

The connector signs you in to Gremlin with OAuth when you connect it, and acts with your Gremlin
user's permissions. You need a Gremlin account; running tests needs the `SERVICES_RUN` privilege
on the team. The plugin's files contain no credentials.

## Running tests

Running a reliability test starts a live chaos experiment against your service. The connector asks
you to confirm each run before it starts, and Claude cannot skip that question in a client that
can show it. See the [server's documentation](https://github.com/gremlin/mcp#readme) for how
confirmation works in each client.

## Support

Report problems at [github.com/gremlin/mcp/issues](https://github.com/gremlin/mcp/issues) or
contact [Gremlin support](https://www.gremlin.com/support).
