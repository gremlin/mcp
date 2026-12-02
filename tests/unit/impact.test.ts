import { describe, it, expect } from 'vitest';
import { assessImpact, getSentImpactFields } from '../../src/openapi/impact';
import type { OpenApiSpec } from '../../src/openapi/spec-loader';

const SPEC: OpenApiSpec = {
  paths: {
    '/reliability-tests/{id}/runs': {
      post: { security: [{ ApiKeyAuth: ['RELIABILITY_TESTS_RUN', 'RELIABILITY_TESTS_READ'] }] },
    },
    '/multi-run': {
      post: { security: [{ ApiKeyAuth: ['FOO_RUN', 'BAR_RUN', 'BAZ_READ'] }] },
    },
    '/teams': {
      get: { security: [{ ApiKeyAuth: ['TEAMS_READ'] }] },
      post: { security: [{ ApiKeyAuth: ['TEAMS_WRITE'] }] },
    },
    '/scenarios/{guid}': {
      put: { security: [{ ApiKeyAuth: ['SCENARIOS_WRITE'] }], 'x-gremlin-can-cause-impact': true },
    },
    '/scenarios/shared': {
      put: { security: [{ ApiKeyAuth: ['SCENARIOS_WRITE'] }] },
    },
    '/services/{serviceId}': {
      patch: {
        'x-gremlin-can-cause-impact': true,
        'x-gremlin-can-cause-impact-fields': ['scheduleSettings'],
      },
    },
    '/companies/{id}': {
      patch: {
        'x-gremlin-can-cause-impact': true,
        'x-gremlin-can-cause-impact-fields': ['prefs.haltAllMoratorium'],
      },
    },
    '/companies/{id}/batch': {
      patch: {
        'x-gremlin-can-cause-impact': true,
        'x-gremlin-can-cause-impact-fields': 'scheduleSettings',
      },
    },
    '/marked-run/{id}': {
      post: {
        security: [{ ApiKeyAuth: ['ATTACKS_RUN'] }],
        'x-gremlin-can-cause-impact': true,
        'x-gremlin-can-cause-impact-fields': ['scheduleSettings'],
      },
    },
    '/fields-unmarked/{id}': {
      patch: { 'x-gremlin-can-cause-impact-fields': ['scheduleSettings'] },
    },
  },
};

describe('assessImpact', () => {
  it('reports the _RUN privileges of an operation', () => {
    expect(assessImpact(SPEC, 'POST', 'multi-run', undefined)).toEqual({
      kind: 'runPrivilege',
      privileges: ['FOO_RUN', 'BAR_RUN'],
    });
  });

  it('matches a concrete path against the template', () => {
    expect(assessImpact(SPEC, 'POST', 'reliability-tests/rt-1/runs', undefined)).toEqual({
      kind: 'runPrivilege',
      privileges: ['RELIABILITY_TESTS_RUN'],
    });
  });

  it('ignores the method case', () => {
    expect(assessImpact(SPEC, 'post', 'multi-run', undefined).kind).toBe('runPrivilege');
  });

  it('a _RUN operation causes impact whatever its fields say', () => {
    expect(assessImpact(SPEC, 'POST', 'marked-run/x', { name: 'n' }).kind).toBe('runPrivilege');
  });

  it('reports a marked operation without fields as impact for any body', () => {
    expect(assessImpact(SPEC, 'PUT', 'scenarios/s-1', undefined)).toEqual({ kind: 'operation' });
  });

  it('reports the impact fields a body sends', () => {
    expect(assessImpact(SPEC, 'PATCH', 'services/svc-1', { scheduleSettings: {} })).toEqual({
      kind: 'fields',
      fields: ['scheduleSettings'],
    });
  });

  it('reports nothing for a body that sends none of the impact fields', () => {
    expect(assessImpact(SPEC, 'PATCH', 'services/svc-1', { name: 'n' })).toEqual({ kind: 'none' });
    expect(assessImpact(SPEC, 'PATCH', 'services/svc-1', undefined)).toEqual({ kind: 'none' });
  });

  it('treats a malformed field list as impact for any body', () => {
    expect(assessImpact(SPEC, 'PATCH', 'companies/c-1/batch', undefined)).toEqual({
      kind: 'operation',
    });
  });

  it('ignores a field list without the marker', () => {
    expect(assessImpact(SPEC, 'PATCH', 'fields-unmarked/x', { scheduleSettings: {} })).toEqual({
      kind: 'none',
    });
  });

  it('combines every template the path matches', () => {
    // scenarios/shared matches both /scenarios/shared and /scenarios/{guid}.
    expect(assessImpact(SPEC, 'PUT', 'scenarios/shared', undefined)).toEqual({ kind: 'operation' });
  });

  it('reports nothing for an unmarked operation', () => {
    expect(assessImpact(SPEC, 'POST', 'teams', {})).toEqual({ kind: 'none' });
  });

  it('reports an unmatched write as unmatched', () => {
    expect(assessImpact(SPEC, 'POST', 'no/such/path', undefined)).toEqual({ kind: 'unmatched' });
    expect(assessImpact(SPEC, 'DELETE', 'teams', undefined)).toEqual({ kind: 'unmatched' });
  });

  it('reports nothing for an unmatched read', () => {
    expect(assessImpact(SPEC, 'GET', 'no/such/path', undefined)).toEqual({ kind: 'none' });
  });

  it('does not match an empty segment', () => {
    expect(assessImpact(SPEC, 'POST', 'reliability-tests//runs', undefined)).toEqual({
      kind: 'unmatched',
    });
    expect(assessImpact(SPEC, 'POST', 'teams/', {})).toEqual({ kind: 'unmatched' });
  });

  it('matches a literal segment written percent-encoded, as control decodes it', () => {
    expect(assessImpact(SPEC, 'POST', 'reliability-tests/rt-1/%72uns', undefined)).toEqual({
      kind: 'runPrivilege',
      privileges: ['RELIABILITY_TESTS_RUN'],
    });
  });

  it('matches an encoded literal against the literal template, not only a variable', () => {
    const spec: OpenApiSpec = {
      paths: {
        '/scenarios/{guid}': { put: {} },
        '/scenarios/shared': { put: { 'x-gremlin-can-cause-impact': true } },
      },
    };
    expect(assessImpact(spec, 'PUT', 'scenarios/%73hared', undefined)).toEqual({
      kind: 'operation',
    });
  });

  it('does not match a segment that cannot be decoded', () => {
    expect(assessImpact(SPEC, 'POST', 'reliability-tests/%zz/runs', undefined)).toEqual({
      kind: 'unmatched',
    });
  });

  it('matches a variable that is part of a segment', () => {
    const spec: OpenApiSpec = {
      paths: { '/runs/{runNumber}.md': { post: { 'x-gremlin-can-cause-impact': true } } },
    };
    expect(assessImpact(spec, 'POST', 'runs/3.md', undefined)).toEqual({ kind: 'operation' });
    expect(assessImpact(spec, 'POST', 'runs/.md', undefined)).toEqual({ kind: 'unmatched' });
    // The template's `.` is literal, not a regex wildcard.
    expect(assessImpact(spec, 'POST', 'runs/3xmd', undefined)).toEqual({ kind: 'unmatched' });
  });

  it('does not match a path with a different number of segments', () => {
    expect(assessImpact(SPEC, 'PUT', 'scenarios/s-1/extra', undefined)).toEqual({
      kind: 'unmatched',
    });
  });
});

describe('getSentImpactFields', () => {
  const PREFS = ['prefs.haltAllMoratorium', 'prefs.testCooldownDuration'];
  const BATCH = ['services[].scheduleSettings'];

  it('reports a top-level field the body sends', () => {
    expect(getSentImpactFields({ scheduleSettings: {} }, ['scheduleSettings'])).toEqual([
      'scheduleSettings',
    ]);
  });

  it('counts a field sent as null', () => {
    expect(getSentImpactFields({ scheduleSettings: null }, ['scheduleSettings'])).toEqual([
      'scheduleSettings',
    ]);
  });

  it('reports nothing for an absent body', () => {
    expect(getSentImpactFields(undefined, ['scheduleSettings'])).toEqual([]);
    expect(getSentImpactFields(null, ['scheduleSettings'])).toEqual([]);
  });

  it('matches field names case-sensitively, as control does', () => {
    expect(getSentImpactFields({ ScheduleSettings: {} }, ['scheduleSettings'])).toEqual([]);
  });

  it('reports only the fields the body sends', () => {
    expect(getSentImpactFields({ prefs: { haltAllMoratorium: false } }, PREFS)).toEqual([
      'prefs.haltAllMoratorium',
    ]);
    expect(getSentImpactFields({ prefs: { llmAccess: true } }, PREFS)).toEqual([]);
  });

  it('counts every field under a null parent, which replaces them', () => {
    expect(getSentImpactFields({ prefs: null }, PREFS)).toEqual(PREFS);
  });

  it('does not count an inherited key', () => {
    expect(getSentImpactFields({}, ['toString'])).toEqual([]);
  });

  it('steps into every element of an array', () => {
    expect(
      getSentImpactFields({ services: [{ name: 'a' }, { name: 'b', scheduleSettings: {} }] }, BATCH),
    ).toEqual(BATCH);
    expect(getSentImpactFields({ services: [{ name: 'a' }] }, BATCH)).toEqual([]);
    expect(getSentImpactFields({ services: [] }, BATCH)).toEqual([]);
  });

  it('counts a null array, or a null element, as sending the fields beneath it', () => {
    expect(getSentImpactFields({ services: null }, BATCH)).toEqual(BATCH);
    expect(getSentImpactFields({ services: [{ name: 'a' }, null] }, BATCH)).toEqual(BATCH);
  });

  describe('counts as sent what it cannot evaluate', () => {
    it.each([
      ['an array', [{ scheduleSettings: {} }]],
      ['a string', 'scheduleSettings'],
    ])('a body that is %s', (_label, body) => {
      expect(getSentImpactFields(body, ['scheduleSettings'])).toEqual(['scheduleSettings']);
    });

    it('a parent that is not an object', () => {
      expect(getSentImpactFields({ prefs: 'x' }, PREFS)).toEqual(PREFS);
    });

    it('an array path whose value is not an array', () => {
      expect(getSentImpactFields({ services: { scheduleSettings: {} } }, BATCH)).toEqual(BATCH);
    });

    it('an array element that is not an object', () => {
      expect(getSentImpactFields({ services: ['svc'] }, BATCH)).toEqual(BATCH);
    });

    it.each(['', 'prefs.', '.prefs', 'prefs..haltAllMoratorium', '[]'])(
      'the malformed path %j',
      field => {
        expect(getSentImpactFields({ name: 'n' }, [field])).toEqual([field]);
      },
    );
  });
});
