import type { MockInstance } from 'vitest';

/** The log records written through a spied `process.stderr.write`, parsed. */
export function stderrRecords(stderr: MockInstance): Record<string, unknown>[] {
  return stderr.mock.calls.map(([line]) => JSON.parse(String(line)));
}
