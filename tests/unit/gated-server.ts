import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** A server whose one tool, `wait`, runs until the test releases it. */
export function gatedServer() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const server = new McpServer({ name: 'gated', version: '1' });
  server.registerTool('wait', { title: 'wait', description: 'Waits for the test', inputSchema: {} }, async () => {
    entered();
    await gate;
    return { content: [{ type: 'text' as const, text: 'done' }] };
  });
  return { server, started, release };
}
