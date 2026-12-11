# Telemetry

The stdio and hosted servers export OpenTelemetry metrics when `GREMLIN_MCP_ENABLE_TELEMETRY` is set.

## Quick start

```bash
# 1. Turn telemetry on
export GREMLIN_MCP_ENABLE_TELEMETRY=1

# 2. Point it at your collector (default: http://localhost:4318)
export OTEL_EXPORTER_OTLP_ENDPOINT=http://collector.example.com:4318

# 3. Optional: delta temporality, which Datadog recommends
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
```

For the stdio server, set these in the `env` of its entry in your MCP client's config.

## Configuration

| Variable | Description | Default | Example values |
| --- | --- | --- | --- |
| `GREMLIN_MCP_ENABLE_TELEMETRY` | Turns telemetry on (required) | *(off)* | `1`, `true` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL; `/v1/metrics` is appended | `http://localhost:4318` | `http://collector:4318` |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full metrics URL; overrides the base URL | | `http://collector:4318/v1/metrics` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | OTLP protocol. `grpc` is not supported and falls back to `http/protobuf` | `http/protobuf` | `http/protobuf`, `http/json` |
| `OTEL_EXPORTER_OTLP_HEADERS` | Headers sent with each export | | `Authorization=Bearer token` |
| `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` | Metric temporality | `cumulative` | `cumulative`, `delta`, `lowmemory` |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds between exports | `60000` | `10000` |
| `OTEL_METRIC_EXPORT_TIMEOUT` | Milliseconds an export may take; capped at the interval | `30000` | `5000` |
| `OTEL_METRICS_EXPORTER` | Metrics exporter | `otlp` | `otlp`, `none` |
| `OTEL_SERVICE_NAME` | Service name on every metric | `gremlin-mcp` | `gremlin-mcp-staging` |
| `OTEL_RESOURCE_ATTRIBUTES` | Extra resource attributes | | `deployment.environment.name=staging` |
| `OTEL_LOG_LEVEL` | SDK log level; logs go to stderr | `info` | `debug`, `warn` |
| `OTEL_SDK_DISABLED` | Turns telemetry off, even with the flag set | `false` | `true` |

Other [OTLP exporter variables](https://opentelemetry.io/docs/specs/otel/protocol/exporter/) also
work, such as TLS certificates, compression and timeout.

A misconfigured SDK disables telemetry with an error on stderr.

## Metrics

All carry the `service.name`, `service.version` and `service.instance.id` (random per process)
resource attributes.

### MCP

`mcp.*` metrics follow the
[MCP semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md).

| Metric | Type | Unit | Attributes | Description |
| --- | --- | --- | --- | --- |
| `mcp.server.operation.duration` | Histogram | `s` | `mcp.method.name`, `mcp.protocol.version`, `gen_ai.tool.name`, `gen_ai.operation.name`, `error.type`, `rpc.response.status_code`, `network.transport`, `network.protocol.name`, `user_agent.name` | Time from receiving a request to sending its response |
| `gremlin.mcp.requests.rejected` | Counter | `{request}` | `gremlin.mcp.rejection.reason`, `gremlin.mcp.source.trusted` | Requests refused before reaching an MCP server. Hosted only |

- **`network.transport`:** `pipe` for stdio; `tcp` for hosted, with `network.protocol.name=http`.
- **`error.type`:** `tool_error` when a tool returns `isError` or the server answers a call to an unknown tool with `-32602`, with no `rpc.response.status_code` either way. Any other JSON-RPC error records its code in both `error.type` and `rpc.response.status_code`. A request that gets no response is `cancelled` (by the client), `session_closed` (the stdio connection closed first) or `transport_error` (the client went away, or the response could not be sent).
- **`gremlin.mcp.rejection.reason`:** `no_token`, `invalid_token`, `forbidden`, `origin_rejected`, `throttled_validation` or `auth_unavailable`. `no_token` is the normal first step of OAuth discovery. A user whose re-check failed during an authorization-server outage counts as a new credential again, so `throttled_validation` can rise with `auth_unavailable` rather than from a flood of new tokens.
- **`mcp.protocol.version`:** the revision each request names in its `_meta` envelope, `2026-07-28`; a value the SDK does not know is `_OTHER`, since the client chose it.
- **`user_agent.name`:** the `name` from the client's `clientInfo` in each request's `_meta`, cut to 64 characters. Self-reported, so not allowlisted.
- Unknown tool and method names are recorded as `_OTHER`. The method list is SDK v1's, so the 2026-07-28 methods `server/discover` and `subscriptions/listen` are `_OTHER` too.

### Gremlin API

Calls to the Gremlin API and the token exchange, under the
[HTTP semantic conventions](https://opentelemetry.io/docs/specs/semconv/http/http-metrics/).

| Metric | Type | Unit | Attributes | Description |
| --- | --- | --- | --- | --- |
| `http.client.request.duration` | Histogram | `s` | `http.request.method`, `server.address`, `server.port`, `http.response.status_code`, `error.type`, `url.template` | Time until the response headers arrive, per attempt, so each retry counts |

- **`error.type`:** the status code for 4xx and 5xx. A request that got no response records the system error code (`ECONNRESET`, `ENOTFOUND`), or the error's name if there is none.
- **`url.template`:** `/v1/oauth2/token` for the token exchange (hosted only). API calls have none, since their paths carry ids.
- Buckets extend the advised ones past 10s, up to 300s.

### Runtime

Under their
[semantic-convention](https://opentelemetry.io/docs/specs/semconv/runtime/nodejs-metrics/) names.

| Metric | Type | Unit | Attributes | Description |
| --- | --- | --- | --- | --- |
| `nodejs.eventloop.delay.p50` | Gauge | `s` | | Event loop delay, 50th percentile, since the previous export |
| `nodejs.eventloop.delay.p90` | Gauge | `s` | | Event loop delay, 90th percentile, since the previous export |
| `nodejs.eventloop.delay.p99` | Gauge | `s` | | Event loop delay, 99th percentile, since the previous export |
| `nodejs.eventloop.delay.max` | Gauge | `s` | | Maximum event loop delay since the previous export |
| `nodejs.eventloop.utilization` | Gauge | `1` | | Share of time the event loop was busy since the previous export, 0 to 1 |
| `v8js.memory.heap.used` | UpDownCounter | `By` | `v8js.heap.space.name` | Heap used, per V8 heap space |

## Logs

Both servers write every log line to stderr as one JSON object. Stdout is left alone, since the
stdio server speaks MCP over it.

Records use the Logstash Logback envelope that Gremlin's other services log in:

```json
{"@timestamp":"2026-12-08T23:34:47.054Z","@version":"1","level":"INFO","logger":"gremlin-mcp","message":"listening","port":8080,"resource":"https://mcp.gremlin.com"}
```

`level` is `DEBUG`, `INFO`, `WARN` or `ERROR`. `logger` is `gremlin-mcp`, `gremlin-mcp.access` for
the access log, or `opentelemetry` for the SDK's own diagnostics, which follow `OTEL_LOG_LEVEL`. An
error is written as an object with `name`, `message`, `stack` and any properties of its own, such as
`statusCode`, so a stack trace never spans lines.

### Access log

The hosted server writes one `INFO` record per HTTP request, when its response closes. It is always
on and does not depend on `GREMLIN_MCP_ENABLE_TELEMETRY`. `/healthz` is not logged.

```json
{"@timestamp":"2026-12-08T23:34:47.325Z","@version":"1","level":"INFO","logger":"gremlin-mcp.access","message":"POST /mcp 200","request":{"method":"POST","path":"/mcp","status_code":200,"latency":19,"start_time":"2026-12-08T23:34:47.306Z","source":"MCP_SERVER","source_version":"3.0.0","request_headers":{"user-agent":["Claude-User"],"x-forwarded-for":["198.51.100.23"]},"auth_type":"OAUTH_TOKEN","company_id":"c0ffee12","user_id":"u-4417","remote_address":"198.51.100.23"}}
```

`request` uses the Gremlin API access log's key names wherever the meaning matches.

| Field | Description |
| --- | --- |
| `method`, `path`, `status_code` | The request. `path` has no query string |
| `latency` | Milliseconds until the response closed, so a stream's record arrives when the stream ends |
| `start_time` | When the request arrived |
| `source`, `source_version` | Always `MCP_SERVER`, and the server's version |
| `request_headers` | `user-agent`, `mcp-protocol-version`, `origin` and `x-forwarded-for`, each as an array. No other header is logged |
| `auth_type` | `OAUTH_TOKEN` when the request presented an access token |
| `company_id`, `user_id` | Who the credential belongs to, once validated. Looked up once per credential per minute, with the validation |
| `credential_fingerprint` | Instead of the two above, when the request presented a token but the API did not say who it belongs to (including tokens that were refused) |
| `access_denied_reason` | Why the request was refused, from the `gremlin.mcp.rejection.reason` values above |
| `remote_address` | The caller's address, as used for rate limiting: the rightmost globally-routable `X-Forwarded-For` hop, else the socket address, else `unattributed` |
| `aborted` | `true` when the response closed before it was fully sent, e.g. the client hung up |

Absent fields are omitted. Tokens are never logged.
