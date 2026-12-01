import { PassThrough, type Readable, type Writable } from 'node:stream';

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

/**
 * The stdio transport, answering every request read from stdin even after stdin ends.
 *
 * <p>The SDK's transport closes when its input ends and drops answers still in flight, so a script
 * that pipes requests in and closes stdin would lose them. It is given an input that never ends
 * instead; the process still exits once nothing is pending.
 */
export function createStdioTransport(
  stdin: Readable = process.stdin,
  stdout: Writable = process.stdout,
): StdioServerTransport {
  const input = new PassThrough();
  stdin.pipe(input, { end: false });
  const transport = new StdioServerTransport(input, stdout);
  // pipe() does not forward errors, and an unheard 'error' on stdin would crash the process.
  stdin.on('error', (error) => transport.onerror?.(error));
  return transport;
}
