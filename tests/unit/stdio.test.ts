import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { build } from 'esbuild';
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

  it('answers a call in flight when stdin closes, then exits, as a spawned process', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gremlin-mcp-stdio-'));
    const api = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ identifier: 'team-1', name: 'Alpha' }]));
      }, 300);
    });
    try {
      const entry = path.join(dir, 'main.mjs');
      await build({ entryPoints: [path.join(__dirname, '../../src/main.ts')], bundle: true, platform: 'node', format: 'esm', outfile: entry, logLevel: 'silent' });
      await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
      const { port } = api.address() as AddressInfo;

      const child = spawn(process.execPath, [entry], {
        env: { PATH: process.env.PATH, GREMLIN_API_KEY: 'test-key', GREMLIN_SERVICE_URL: `http://127.0.0.1:${port}/v1` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let written = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (written += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      // 'close' rather than 'exit': it fires only after stdout has been read to the end.
      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      child.stdin.end(
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'script', version: '1' } },
          },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_teams', arguments: {} } },
        ]
          .map((message) => JSON.stringify(message))
          .join('\n') + '\n',
      );

      const timedOut = new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), 10_000).unref());
      const code = await Promise.race([exited, timedOut]);
      if (code === 'timed out') child.kill();

      expect(code, stderr).toBe(0);
      const answered = written.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      expect(answered.map((message) => message.id)).toEqual([1, 2]);
      expect(answered[1].result.isError).toBeUndefined();
    } finally {
      api.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
