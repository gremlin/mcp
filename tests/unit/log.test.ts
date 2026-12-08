import { describe, expect, it } from 'vitest';

import { GremlinApiError } from '../../src/client/gremlin';
import { formatRecord } from '../../src/log';

const NOW = new Date('2026-12-08T12:00:00.000Z');

describe('formatRecord', () => {
  it('writes one line of JSON led by time, level and message', () => {
    const line = formatRecord('warn', 'disk\nfull', { path: '/tmp' }, NOW);

    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    expect(Object.entries(JSON.parse(line))).toEqual([
      ['time', '2026-12-08T12:00:00.000Z'],
      ['level', 'warn'],
      ['msg', 'disk\nfull'],
      ['path', '/tmp'],
    ]);
  });

  it('does not let a field replace time, level or message', () => {
    const record = JSON.parse(formatRecord('info', 'real', { time: 'x', level: 'error', msg: 'fake' }, NOW));

    expect(record).toMatchObject({ time: '2026-12-08T12:00:00.000Z', level: 'info', msg: 'real' });
  });

  it('writes an error, wherever it sits, as data with its stack on the same line', () => {
    const error = new GremlinApiError('upstream said no', { isInputError: false, statusCode: 503 });
    const line = formatRecord('error', 'request failed', { error, nested: { error } }, NOW);
    const record = JSON.parse(line);

    expect(line.slice(0, -1)).not.toContain('\n');
    for (const written of [record.error, record.nested.error]) {
      expect(written).toMatchObject({ type: 'GremlinApiError', message: 'upstream said no', statusCode: 503 });
      expect(written.stack).toContain('upstream said no');
    }
  });
});
