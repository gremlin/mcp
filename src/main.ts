import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';

import { apiKeyCredential } from './auth/credential';
import { loadOrExit, loadStdioConfig } from './config';
import { createMcpMetrics } from './metrics';
import { createGremlinMcpServer } from './server';
import { startTelemetry } from './telemetry';
import { isRegisteredTool } from './tools/index';

/**
 * The locally-run server: one process, one person, one static API key.
 *
 * <p>This is the deployment customers run themselves and the one Private Edition uses, and it is
 * deliberately left alone. The hosted, OAuth-authenticated server is a separate entrypoint
 * (`src/http.ts`) rather than a mode of this one, so that neither can quietly acquire the other's
 * authentication model.
 */
const config = loadOrExit(loadStdioConfig);
startTelemetry(config.telemetry);

const credential = apiKeyCredential(config.apiKey);
const transport = new StdioServerTransport();
// Protocol revision 2026-07-28 only: a 2025-era initialize is answered with the revisions served.
serveStdio(() => createGremlinMcpServer(credential, config.serviceUrl), { transport, legacy: 'reject' });
// Wraps the handlers serveStdio has just installed, so every message on the wire is seen.
createMcpMetrics('stdio').observeOperations(transport, isRegisteredTool);
