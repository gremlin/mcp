import { describe, expect, it } from 'vitest';

import { GremlinApiError } from '../../src/client/gremlin';
import { formatRecord } from '../../src/log';

const NOW = new Date('2026-12-08T12:00:00.000Z');

describe('formatRecord', () => {
  it('writes one line of JSON led by the Logback envelope', () => {
    const line = formatRecord('gremlin-mcp', 'warn', 'disk\nfull', { path: '/tmp' }, NOW);

    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    expect(Object.entries(JSON.parse(line))).toEqual([
      ['@timestamp', '2026-12-08T12:00:00.000Z'],
      ['@version', '1'],
      ['level', 'WARN'],
      ['logger', 'gremlin-mcp'],
      ['message', 'disk\nfull'],
      ['path', '/tmp'],
    ]);
  });

  it('does not let a field replace the envelope', () => {
    const fake = { '@timestamp': 'x', '@version': '2', level: 'ERROR', logger: 'other', message: 'fake' };
    const record = JSON.parse(formatRecord('gremlin-mcp', 'info', 'real', fake, NOW));

    expect(record).toEqual({
      '@timestamp': '2026-12-08T12:00:00.000Z',
      '@version': '1',
      level: 'INFO',
      logger: 'gremlin-mcp',
      message: 'real',
    });
  });

  it('writes an error, wherever it sits, as data with its stack on the same line', () => {
    const error = new GremlinApiError('upstream said no', { isInputError: false, statusCode: 503 });
    const line = formatRecord('gremlin-mcp', 'error', 'request failed', { error, nested: { error } }, NOW);
    const record = JSON.parse(line);

    expect(line.slice(0, -1)).not.toContain('\n');
    for (const written of [record.error, record.nested.error]) {
      expect(written).toMatchObject({ name: 'GremlinApiError', message: 'upstream said no', statusCode: 503 });
      expect(written.stack).toContain('upstream said no');
    }
  });

  it("writes an error's cause", () => {
    const error = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.gremlin.com') });
    const record = JSON.parse(formatRecord('gremlin-mcp', 'error', 'request failed', { error }, NOW));

    expect(record.error.cause).toMatchObject({ message: 'getaddrinfo ENOTFOUND api.gremlin.com' });
  });

  it('still writes the record when a field cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    for (const fields of [{ circular }, { count: BigInt(1) }]) {
      const record = JSON.parse(formatRecord('gremlin-mcp', 'error', 'request failed', fields, NOW));
      expect(record).toMatchObject({ level: 'ERROR', logger: 'gremlin-mcp', message: 'request failed' });
      expect(record.log_format_error).toEqual(expect.any(String));
    }
  });
});
