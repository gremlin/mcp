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
| `mcp.server.operation.duration` | Histogram | `s` | `mcp.method.name`, `mcp.protocol.version`, `gen_ai.tool.name`, `gen_ai.operation.name`, `error.type`, `rpc.response.status_code`, `network.transport`, `network.protocol.name` | Time from receiving a request to sending its response |
| `mcp.server.session.duration` | Histogram | `s` | `gremlin.mcp.session.end_reason`, `network.transport`, `network.protocol.name` | How long a session lasted. Hosted only |
| `gremlin.mcp.sessions.active` | UpDownCounter | `{session}` | | Open sessions. Hosted only |
| `gremlin.mcp.requests.rejected` | Counter | `{request}` | `gremlin.mcp.rejection.reason`, `gremlin.mcp.source.trusted` | Requests refused before reaching a session. Hosted only |

- **`network.transport`:** `pipe` for stdio; `tcp` for hosted, with `network.protocol.name=http`.
- **`error.type`:** `tool_error` when a tool returns `isError` or the call names an unknown tool, with no `rpc.response.status_code` either way. Any other JSON-RPC error records its code in both `error.type` and `rpc.response.status_code`. A request that gets no response is `cancelled` (by the client), `session_closed` (its session ended first) or `transport_error` (the response could not be sent).
- **`gremlin.mcp.session.end_reason`:** `closed`, `reaped` (idle) or `shutdown`.
- **`gremlin.mcp.rejection.reason`:** `no_token`, `invalid_token`, `subject_mismatch`, `forbidden`, `origin_rejected`, `session_not_found`, `throttled_validation`, `throttled_session`, `at_capacity` or `auth_unavailable`. `no_token` is the normal first step of OAuth discovery.
- Unknown tool and method names are recorded as `_OTHER`.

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

```json
{"time":"2026-12-08T22:42:28.107Z","level":"info","msg":"listening","port":8080,"resource":"https://mcp.gremlin.com"}
```

Every record starts with `time` (ISO 8601, UTC), `level` (`debug`, `info`, `warn` or `error`) and
`msg`. Other fields depend on the record. An error is written as an object with `type`, `message`,
`stack` and any properties of its own, such as `statusCode`, so a stack trace never spans lines.
OpenTelemetry's own diagnostics carry `"logger":"opentelemetry"` and follow `OTEL_LOG_LEVEL`.

### Access log

The hosted server writes one `info` record with `"msg":"request"` per HTTP request, when its
response closes. It is always on and does not depend on `GREMLIN_MCP_ENABLE_TELEMETRY`. `/healthz` is
not logged.

```json
{"time":"2026-12-08T22:42:28.278Z","level":"info","msg":"request","method":"POST","path":"/mcp","status":200,"duration_ms":5,"source":"203.0.113.9","subject":"1a2b:3c4d","session":"59576058-bcc8-4fd1-841f-1b031b225ef6","protocol_version":"2025-06-18","user_agent":"claude-user"}
```

| Field | Description |
| --- | --- |
| `method`, `path`, `status`, `duration_ms` | The request. `path` has no query string. `duration_ms` covers the whole response, so a stream's record arrives when the stream ends |
| `aborted` | `true` when the response closed before it was fully sent, e.g. the client hung up |
| `source` | The caller's address, as used for rate limiting: the rightmost globally-routable `X-Forwarded-For` hop, else the socket address, else `unattributed` |
| `subject` | `<company id>:<user id>` once the credential is validated, or a credential fingerprint if the API could not say who it is |
| `session` | The MCP session id, presented or newly created |
| `rejection` | Why the request was refused, from the `gremlin.mcp.rejection.reason` values above |
| `protocol_version`, `user_agent` | From the `MCP-Protocol-Version` and `User-Agent` headers |

Absent fields are omitted. Tokens are never logged.
