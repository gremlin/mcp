# Gremlin MCP Server

A Model Context Protocol (MCP) server for interacting with Gremlin's reliability management APIs.

## Overview

This MCP server provides access to Gremlin's reliability testing and management capabilities, including:
- Service reliability management and monitoring
- Service dependency tracking
- Reliability experiments and testing
- Reliability reporting
- Usage and pricing reports
- Client (agent) and attack summaries
- Reliability test execution and queued run inspection
- Direct access to the Gremlin API

## Installation

### Prerequisites
- Node.js 22.15 or higher
- For the stdio server: a valid [Gremlin API key](https://app.gremlin.com/settings/api-keys)
- For the hosted server: an OAuth client registered with the authorization server, see
  [Deploying the hosted server](#deploying-the-hosted-server)

### Two deployments

There are two entrypoints, with different authentication models, and they are deliberately separate
programs rather than two modes of one:

| | `src/main.ts` (`build/main.mjs`) | `src/http.ts` (`build/http.mjs`) |
| --- | --- | --- |
| Transport | stdio | Streamable HTTP |
| Runs | Locally, next to your client | Hosted, Gremlin-operated |
| Users | One | Many, concurrently |
| Credential | A static API key from the environment | Each user's own OAuth 2.0 access token |

Both serve MCP protocol revision 2026-07-28 only, which is stateless: every request carries its
protocol version and client capabilities, and there is no `initialize` handshake or session. A
client that opens with a 2025-era `initialize` is refused with error `-32022`, whose `data.supported`
names `2026-07-28`. Claude Code negotiates the revision by default (HTTP servers from 2.1.274,
stdio servers from 2.1.292). Other clients may need it turned on, such as Codex's
`mcp_2026_07_28` feature flag, or may not support it yet.

This is the deployment customers run themselves, and the one Private Edition uses. It is
unaffected by the hosted server: the hosted path never falls back to a process-wide credential,
because the hosted config has no field for `GREMLIN_API_KEY`.

### Environment Variables

Grouped by which entrypoint reads them. Nothing in the stdio column is read by the hosted
server, and nothing in the hosted column is read by the stdio server.

**Both**

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GREMLIN_SERVICE_URL` | No | `https://api.gremlin.com/v1` | Base URL for the Gremlin API, including the version prefix. Override to target a staging or self-hosted environment. |
| `GREMLIN_MCP_ENABLE_TELEMETRY` | No | *(off)* | `1` turns on OpenTelemetry metrics. See [docs/telemetry.md](docs/telemetry.md). |

**stdio — API key** (`build/main.mjs`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GREMLIN_API_KEY` | **Yes** | — | Your Gremlin API key. The server exits immediately if this is missing. Ignored, with a warning, by the hosted server. |

**Hosted — OAuth** (`build/http.mjs`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `GREMLIN_MCP_RESOURCE_URL` | **Yes** | — | This server's own public origin — `https://mcp.gremlin.com` in production, host-only with no path. Its RFC 8707 resource identifier, compared as an exact string, so it must match the `resource` a client sends and what the authorization server audiences tokens for. No default: a wrong guess surfaces as an authentication failure with no obvious cause, so the server refuses to start without it. |
| `GREMLIN_MCP_OAUTH_CLIENT_ID` | **Yes** | — | This server's own OAuth client id, for authenticating at the token endpoint during exchange. Issued by registering the server as a client with the authorization server; see [Deploying the hosted server](#deploying-the-hosted-server). |
| `GREMLIN_MCP_OAUTH_CLIENT_SECRET` | **Yes** | — | The matching secret. Belongs in a secret store, not in a manifest. Printed once at registration and not recoverable afterwards. |
| `GREMLIN_API_RESOURCE_URL` | No | `https://api.gremlin.com` | The audience this server asks for when exchanging — the Gremlin API. Distinct from `GREMLIN_MCP_RESOURCE_URL`, which is this server: tokens arrive audienced for this server and are exchanged for one audienced at the API. |
| `GREMLIN_AUTHORIZATION_SERVER` | No | `https://api.gremlin.com` | The authorization server that issues tokens for this resource. |
| `PORT` | No | `8080` | HTTP listen port. |
| `GREMLIN_MCP_KEEP_ALIVE_TIMEOUT_SECONDS` | No | *(Node's default)* | Idle keep-alive timeout. Set above the idle timeout of any load balancer or proxy in front, or it can return `502`. |
| `GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE` | No | `60` | Per-source cap on credential validations that go to the authorization server; excess gets `429` before any upstream call. Only an unknown credential counts: one that validated in the last hour never does, so each active user's once-a-minute re-check is not throttled. Source is the rightmost globally-routable `X-Forwarded-For` hop, so a private load-balancer hop does not collapse every caller into one bucket. |
| `GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE_TRUSTED` | No | `3000` | The same cap for a trusted source. Kept below the authorization server's per-client bound, so no single source can spend all of it. |
| `GREMLIN_MCP_TRUSTED_SOURCE_CIDRS` | No | *(none)* | Comma-separated CIDR ranges or addresses whose traffic is many users rather than one caller — an LLM vendor's egress, such as Anthropic's `160.79.104.0/21` for Claude's hosted surfaces. They get the `_TRUSTED` bounds. Unset trusts nothing; an entry that does not parse stops startup. |
| `GREMLIN_MCP_ALLOWED_ORIGINS` | No | *(none)* | Comma-separated browser origins permitted to call `/mcp`. Requests with no `Origin` are allowed — the legitimate caller is a server, not a browser — and any present value must be listed. Only needed for local development against a browser-based MCP client. |

### Deploying the hosted server

The hosted server authenticates as itself to exchange a user's token (RFC 8693), so it needs
an OAuth client identity of its own. That identity is issued by the authorization server, not
configured here, which makes registration a prerequisite rather than a setting.

1. **Register this server as a client** with the authorization server. Against a Gremlin
   `service` deployment that is a migration, run by whoever operates it:

   ```bash
   MIGRATION_CLASS=com.gremlininc.oauth.RegisterOAuthExchangeClientMigration \
   MIGRATION_RUN_ARGS="Gremlin MCP Server https://mcp.gremlin.com https://api.gremlin.com" \
   make migration_up
   ```

   The arguments are the display name, the audience an incoming token must carry (this
   server), and the audiences it may request (the API). The client id and secret are printed
   **once**; only a hash is stored, so a lost secret means re-registering.

2. **Set the environment** from the hosted table above. `GREMLIN_MCP_OAUTH_CLIENT_ID` and
   `GREMLIN_MCP_OAUTH_CLIENT_SECRET` are the values from step 1.

3. **Check the identifiers agree with the authorization server.** They are compared as exact
   strings, per RFC 8707 — a trailing slash or a scheme difference is a mismatch, and it
   surfaces as an authorization failure a long way from its cause.

   | Here | Must equal, on the authorization server |
   | --- | --- |
   | `GREMLIN_MCP_RESOURCE_URL` | an entry in its `GREMLIN_OAUTH_RESOURCES` |
   | `GREMLIN_API_RESOURCE_URL` | its `GREMLIN_API_URL` |
   | `GREMLIN_AUTHORIZATION_SERVER` | the origin serving `/.well-known/oauth-authorization-server` |

4. **Serve this origin over TLS**, and leave
   `/.well-known/oauth-protected-resource` reachable unauthenticated. Clients read it before
   they hold any credential, so a WAF rule or auth proxy in front of it breaks discovery.

Running against your own Gremlin deployment rather than Gremlin's? Steps 1 and 3 are the parts
that need coordinating with whoever operates that authorization server; everything else is
local to this repo.

### Running the hosted server in a container

```bash
make docker-build
make docker-run
```

`docker-build` builds `gremlin/mcp-server` for your machine's architecture, tagged with the
commit's timestamp (override with `IMAGE` and `IMAGE_TAG`). The image contains only the bundled
`build/http.mjs`. `docker-run` serves it on port `8080`, reading the hosted variables above from
`.env` except `PORT`, which it fixes at `8080` to match the published port. Point liveness and
readiness probes at `/healthz`.

The runtime base defaults to `gremlin/node:24`, which is not publicly pullable. Outside Gremlin,
pass any image whose entrypoint is `node`:

```bash
make docker-build BASE_IMAGE=cgr.dev/chainguard/node:latest
```

### Why the resource identifier is the MCP server, not the API

`GREMLIN_MCP_RESOURCE_URL` is this server's own origin, and the access tokens Claude obtains are
audienced for it (RFC 8707). That is required rather than chosen: Anthropic's connector
requirements state that the protected resource metadata document's `resource` field must match the
MCP server URL exactly as the user enters it in Claude, and Claude requests tokens for whatever that
field says.

Those tokens are never forwarded. `api.gremlin.com` refuses a token audienced for
`mcp.gremlin.com` -- it accepts only its own identifier, or a token with no audience at all -- so a
token minted for this server is useless if replayed directly at the API. Instead, on each request
this server:

1. exchanges the user's token at the authorization server (RFC 8693), authenticating as itself
   with `GREMLIN_MCP_OAUTH_CLIENT_ID` and `GREMLIN_MCP_OAUTH_CLIENT_SECRET`;
2. receives a separate, short-lived token audienced for `GREMLIN_API_RESOURCE_URL`, carrying the
   same user and scopes and recorded against the same grant, so revoking the grant ends both;
3. calls the API with that exchanged token only. The token Claude sent is never placed in an
   `Authorization` header to anything upstream.

The authorization server refuses an exchange unless the subject token's audience is this server's
registered resource, so a token minted for anything else cannot be walked through here into an API
credential. A successful exchange is also the validation: an expired, revoked or wrongly audienced
token fails it and is answered with a `401` challenge.

`GREMLIN_OAUTH_RESOURCES` on the service side lists both hosts, and that is correct: it is the set of
audiences the authorization server will *issue* tokens for, not the set the API will *accept*. The
API accepts only its own.

### Hosted server endpoints

| Path | Auth | Purpose |
| --- | --- | --- |
| `/.well-known/oauth-protected-resource` | None | RFC 9728 metadata. Public by definition — it is how a client discovers where to authenticate, so requiring a token to read it would be circular. |
| `/mcp` | `Authorization: Bearer <access token>` | The MCP endpoint. A request with no token gets `401` plus a `WWW-Authenticate` header naming the metadata document; that exchange is the entry point to the whole OAuth flow. |
| `/healthz` | None | Liveness. |

Every request is authenticated on its own and served by an `McpServer` and a `GremlinApi` built for
it alone, then discarded. Nothing about a user outlives their request, so any replica can serve any
request. A server per user is a requirement, not an optimisation: the API client's response cache
is keyed on URL alone, so a shared instance would answer one user's request with another user's
teams, services and reports for the full cache TTL, and every response would look valid. Each
request is served with the token it presented, so a refreshed token takes effect at once.

Validation outcomes are cached for a minute; a token revoked at the authorization server stops working when the token exchanged for it expires, which the authorization server allows at most five minutes. `GREMLIN_MCP_MAX_VALIDATIONS_PER_MINUTE` (default 60) caps how many unknown
credentials one source can have validated. Each is a token exchange at the authorization server,
and every exchange leaves this server under the same client identity, so without it one caller
sending distinct junk tokens could spend the budget all users' exchanges share there. The bounds
are per source, so one caller's traffic does not throttle another's. A source listed in
`GREMLIN_MCP_TRUSTED_SOURCE_CIDRS` — an LLM vendor whose whole user base arrives from a few
addresses — gets raised `_TRUSTED` bounds instead of the ordinary ones. None of this stops a flood
spread across many addresses; that needs protection in front of the application. A bearer that is not one of our
`gremlin_oat_` access tokens is refused before anything is allocated — notably including an
internal Gremlin session token, which the API would otherwise accept under the same Bearer
scheme.

### Claude Desktop

Go to Claude Settings > Developer and add the following to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gremlin": {
      "command": "npx",
      "args": ["-y", "@gremlin/mcp-server"],
      "env": {
        "GREMLIN_API_KEY": "your_gremlin_api_key_here"
      }
    }
  }
}
```

### VS Code / Cursor

> Requires [VS Code 1.99](https://code.visualstudio.com/updates/v1_99) or higher (MCP support was added in the March 2025 release). See also: [Cursor MCP docs](https://cursor.com/docs/mcp).

Open your MCP Settings:
 - Cursor: `Cmd+Shift+P` → search "Cursor Settings" → Tools & Integrations → Add Custom MCP
 - VSCode: `Cmd+Shift+P` → type "MCP: Open User Configuration"

Or directly edit them:
 - Cursor (Mac/Linux): `~/.cursor/mcp.json`
 - Cursor (Win): `%USERPROFILE%\.cursor\mcp.json`
 - VSCode (Mac): `~/Library/Application Support/Code/User/mcp.json`
 - VSCode (Win): `%APPDATA%\Code\User\mcp.json`
 - VSCode (Linux): `~/.config/Code/User/mcp.json`

Add the following to your MCP settings:

```json
{
  "servers": {
    "gremlin": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@gremlin/mcp-server"],
      "env": {
        "GREMLIN_API_KEY": "${input:gremlin-api-key}"
      }
    }
  },
  "inputs": [
    {
      "type": "promptString",
      "id": "gremlin-api-key",
      "description": "Gremlin API Key",
      "password": true
    }
  ]
}
```

### Claude plugin

[`plugin/`](plugin) is the Gremlin plugin for Claude's directory. It references the hosted server
at `https://mcp.gremlin.com/mcp`, the same URL as the Gremlin connector, and adds skills that
tell Claude how to use its tools: reviewing a service's reliability, running a reliability test,
and calling the API tools. Its version follows the server's; see [Version Bumps](#version-bumps).
Check it with `claude plugin validate ./plugin`.


## Available Tools

### Teams

#### `list_teams`
Lists all teams you have access to. Nearly every other tool requires a `teamId`, and this is how to find one. Returns a summary per team: `identifier`, `name`, `production`, `created_at`.

#### `get_team`
Fetches the full details of a single team (state, preferences, client versions, certificate metadata, etc.).
- **Parameters:** `teamId` (required)

### Service Management

#### `list_services`
Lists all available reliability management (RM) services with their descriptions, scores, and targeting information.

#### `get_service_dependencies`
Retrieves dependencies for a specific service.
- **Parameters:** `teamId` (required), `serviceId` (required)

#### `get_service_status_checks`
Gets status checks configured for a service.
- **Parameters:** `teamId` (required), `serviceId` (required)

#### `list_service_risks`
Lists identified risks associated with a service.
- **Parameters:** `teamId` (required), `serviceId` (required)

### Reliability Reports & Analytics

#### `get_reliability_report`
Generates a reliability report for a service on a specific date.
- **Parameters:** `teamId` (required), `serviceId` (required), `date` (optional, defaults to today, format: YYYY-MM-DD)

#### `get_reliability_experiments`
Retrieves recent reliability experiments for a service.
- **Parameters:** `teamId` (required), `serviceId` (required), `dependencyId` (optional), `testId` (optional), `limit` (optional, default: 100), `includeScenarioRun` (optional, default: false, full step-by-step scenario run graph data)

### Usage & Billing

#### `get_pricing_report`
Fetches the pricing usage report for the company over a specified date range. Returns usage broken down by tracking period including active agents, targetable applications, and unique targets by type.
- **Parameters:** `startDate` (required, yyyy-mm-dd), `endDate` (required, yyyy-mm-dd), `trackingPeriod` (optional: `Daily`, `Weekly`, or `Monthly`, defaults to the company's configured period)

#### `get_client_summary`
Loads the client (agent) summary for a team over a specified time period. Shows agent activity and status.
- **Parameters:** `teamId` (required), `start` (required, yyyy-mm-dd), `end` (required, yyyy-mm-dd), `period` (required: `MONTHS`, `WEEKS`, or `DAYS`)

#### `get_attack_summary`
Loads the attack summary for a team over a specified time period. Shows attack activity and results.
- **Parameters:** `teamId` (required), `start` (required, yyyy-mm-dd), `end` (required, yyyy-mm-dd), `period` (required: `MONTHS`, `WEEKS`, or `DAYS`)

### Testing & Experiments

#### `run_reliability_test`
Triggers a reliability test run for a service. Requires the `SERVICES_RUN` privilege. Returns HTTP 400 if a test is already running or scheduled for the service.
Every run starts a live chaos experiment, so it always asks the user to confirm first, through the
same experiment prompt as the API tools (see [Direct API Access](#direct-api-access)).
- **Parameters:** `teamId` (required), `serviceId` (required), `reliabilityTestId` (required), `dependencyId` (optional), `failureFlagName` (optional), `includeScenarioRun` (optional, default: false)

#### `get_pending_test_runs`
Retrieves pending or queued test runs for a service, ordered by expected trigger time. Useful for diagnosing a 400 from `run_reliability_test`.
- **Parameters:** `teamId` (required), `serviceId` (required)

#### `get_recent_reliability_tests`
Gets recent reliability tests for a team.
- **Parameters:** `teamId` (required), `pageSize` (optional, default: 5), `pageToken` (optional)

#### `get_current_test_suite`
Retrieves the current test suite for a team or all teams.
- **Parameters:** `teamId` (optional)

### Container Targeting

#### `get_container`
Fetches a single container by its ID — a quick point lookup, not a search. Returns `id`, `clientId`, `name`, and `labels`.
- **Parameters:** `teamId` (required), `containerId` (required)

#### `match_containers`
Previews which containers a targeting selector would match, using the same matching logic a real Service's targeting strategy uses. Returns `matchedContainers` (each with `id`, `clientId`, `name`, `labels`) plus `totalContainerCount` (the full team container count, so you can report e.g. "12 of 340 matched").
- **Parameters:** `teamId` (required), and exactly one of `isAll` (boolean), `ids` (list of container IDs), or `multiSelectLabels` (map of label key → list of acceptable values; keys are combined with AND, values within a key with OR)

#### `list_container_label_keys`
Lists the distinct label keys observed across all of the team's containers (keys only — no values or counts). Use this to discover valid keys before building a `multiSelectLabels` selector for `match_containers`.
- **Parameters:** `teamId` (required)

### Direct API Access

#### `search_gremlin_api`
Searches the Gremlin OpenAPI spec for endpoints, returning method, path, parameters, and request body schema for each match.
- **Parameters:** `query` (required), `tag` (optional, partial/case-insensitive match), `limit` (optional, default: 10, max: 50). There is no method filter: every result carries its `method`, so write endpoints turn up alongside reads and the method tells you which API tool calls it.

The API tools are split by HTTP safety class rather than taking a `method` parameter. A single tool
spanning `GET` and `DELETE` cannot carry an honest `readOnlyHint`/`destructiveHint`, and those
annotations are what decide whether Claude confirms a call. All four share one implementation, so
path templating, the experiment prompt, and error handling behave identically whichever you call.

The experiment prompt asks the user to confirm a call that can start a chaos experiment, now or
later through a schedule. The tool returns the question as an `input_required` result; the client
shows it and retries the call with the answer, and the answer counts only for the request it was given for.

Only a client that declares form `elicitation` can confirm such a call. Any other client gets a
tool error and the call is not sent: nothing a tool call carries can stand in for the user's answer,
since the model writes it. Use a client that shows the prompt, or the Gremlin web app.

The API tools read the OpenAPI spec and ask when the matched operation:
- requires a `*_RUN` privilege;
- is marked `x-gremlin-can-cause-impact`, unless it also lists `x-gremlin-can-cause-impact-fields`
  and the request body sends none of them.

It also asks for any non-`GET` call when the spec cannot be loaded or no operation in it matches the
request.

#### `read_gremlin_api`
Reads any Gremlin API endpoint with a `GET`. The only API tool marked `readOnlyHint`, so it runs
without per-call confirmation — it earns that by fixing the method rather than accepting one.
- **Parameters:** `path` (required, OpenAPI template syntax, leading slash optional), `pathParams` (optional), `queryParams` (optional)

#### `create_gremlin_api`
Sends a `POST`, to create a resource or start a run. Marked `destructiveHint` despite creating
rather than destroying: in Gremlin a `POST` is how a chaos experiment starts, so the call adds a
record and takes down a production dependency. Claude prompting each time is correct.
- **Parameters:** `path` (required), `pathParams` (optional), `queryParams` (optional), `body` (optional)

#### `update_gremlin_api`
Modifies an existing resource with `PUT` (replace) or `PATCH` (partial).
- **Parameters:** `path` (required), `method` (required, enum: `PUT`, `PATCH`), `pathParams` (optional), `queryParams` (optional), `body` (optional)

#### `delete_gremlin_api`
Deletes a resource, or halts a running experiment.
- **Parameters:** `path` (required), `pathParams` (optional), `queryParams` (optional)

## Usage Notes

- All date parameters should use YYYY-MM-DD format
- Team and service IDs are required for most service-specific operations
- Optional parameters have sensible defaults where applicable
- Team IDs can be discovered with `list_teams`
- Operations that trigger tests require the corresponding `*_RUN` privilege

## Example Queries

1. **List all services:**
> "What reliability management services are available?"

2. **Identify Critical Dependency for Coverage:**
> "I'm trying to find which are my most critical dependencies. Can you pull all my RM services, identify shared dependencies, ignoring ignored dependencies, create a list of them and then use the policy reports to understand what my coverage currently is for these dependencies. Finally; I want you to create a quick page with some graphics to help me understand the state of the world"

3. **Identify gaps in Scheduling:**
> "I think my schedule for tests is misconfigured for my RM services. I think this because I'm seeing a lot of expired policy evaluations in my RM Reports. It takes about 6 weeks to expire a policy evaluation and I should be testing every week. Now given my scheduling window it's possible that I'm not running every test every week, but across 6 weeks it seems less likely. Now, it's expected that for policy evaluations on a dependency which is marked as a SPOF it's expected for the policy evaluation to get to EXPIRED state. So can you go check all my RM services and figure out how many policy evaluations (excluding those on ignored or SPOF dependencies) are expired as a percentage of total? I'd like to see that on a per service basis"

## Troubleshooting

### Authentication Errors
Ensure your `GREMLIN_API_KEY` is valid and has the necessary permissions. The server will exit immediately with an error message if the key is missing.

### Server Not Starting
Check your MCP client's logs for error output from the server process. For Claude Desktop:
```
less ~/Library/Logs/Claude/mcp-server-gremlin.log
```

### Node.js Version
If you have multiple Node.js versions on your PATH, you may need to specify it explicitly:

```json
{
  "mcpServers": {
    "gremlin": {
      "command": "npx",
      "args": ["-y", "@gremlin/mcp-server"],
      "env": {
        "GREMLIN_API_KEY": "your_gremlin_api_key_here",
        "PATH": "/path/to/node/bin:/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```

## Development

### Setup

```bash
git clone git@github.com:gremlin/mcp.git gremlin-mcp
cd gremlin-mcp
make
```

### Testing

Tests run against the live Gremlin API. Create a `.env` file with your key:

```
GREMLIN_API_KEY=your_gremlin_api_key_here
```

Then run:

```bash
env $(cat .env | xargs) make test
```

### Inspector

```bash
make inspector
```

### Version Bumps

```bash
make bump VERSION=patch   # or minor / major
```

Updates the version everywhere it's hardcoded (`package.json`, `package-lock.json`, `src/server.ts`, `src/client/gremlin.ts`, `plugin/.claude-plugin/plugin.json`). Bump once per release, not on every PR. The release pipeline rejects a tag that doesn't match `package.json` or a version that's already on npm.

### Publishing

```bash
make publish
```

## Support

For issues or questions, please [create a support ticket](https://support-site.gremlin.com/support/tickets/new) or contact support.
