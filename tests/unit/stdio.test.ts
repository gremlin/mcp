import { PassThrough } from 'node:stream';

import { describe, it, expect } from 'vitest';

import { createStdioTransport } from '../../src/stdio';
import { gatedServer } from './gated-server';

describe('stdio transport', () => {
  it('answers a request still in flight when stdin ends, as newline-delimited JSON', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = '';
    stdout.on('data', (chunk) => (written += chunk));

    const gated = gatedServer();
    await gated.server.connect(createStdioTransport(stdin, stdout));

    const send = (message: unknown) => stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'script', version: '1' } },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: {} } });
    stdin.end();

    await gated.started;
    if (!stdin.readableEnded) await new Promise((resolve) => stdin.once('end', resolve));
    gated.release();
    for (let i = 0; i < 100 && written.split('\n').length < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await gated.server.close();

    const lines = written.split('\n');
    expect(lines[lines.length - 1]).toBe('');
    const [initialized, called] = lines.slice(0, -1).map((line) => JSON.parse(line));
    expect(initialized).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18' } });
    expect(called).toEqual({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'done' }] } });
  });

  it('reports a stdin read error rather than crashing', async () => {
    const stdin = new PassThrough();
    const gated = gatedServer();
    const errors: string[] = [];
    gated.server.server.onerror = (error) => errors.push(error.message);
    await gated.server.connect(createStdioTransport(stdin, new PassThrough()));

    stdin.destroy(new Error('read EIO'));
    await new Promise((resolve) => setImmediate(resolve));
    await gated.server.close();

    expect(errors).toContain('read EIO');
  });
});
