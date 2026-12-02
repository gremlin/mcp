import type { OpenApiSpec, Operation } from './spec-loader';

export const CAN_CAUSE_IMPACT_EXTENSION = 'x-gremlin-can-cause-impact';
export const CAN_CAUSE_IMPACT_FIELDS_EXTENSION = 'x-gremlin-can-cause-impact-fields';

const ARRAY_SUFFIX = '[]';

/**
 * Whether a request can start a chaos experiment, now or later through a schedule, and why.
 *
 * <p>`unmatched` means the spec loaded but no operation matches the request, so whether it causes
 * impact is unknown.
 */
export type Impact =
  | { kind: 'none' }
  | { kind: 'unmatched' }
  | { kind: 'runPrivilege'; privileges: string[] }
  | { kind: 'operation' }
  | { kind: 'fields'; fields: string[] };

const TEMPLATE_VARIABLE = /\{[^}]+\}/;

// A variable matches any non-empty text, including a `/` decoded from `%2F`: matching more
// templates only adds reasons to prompt.
function doesSegmentMatch(templateSegment: string, requestSegment: string): boolean {
  const pattern = templateSegment
    .split(TEMPLATE_VARIABLE)
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\S]+');
  return new RegExp(`^${pattern}$`).test(requestSegment);
}

// Control routes on the decoded path. A segment that cannot be decoded matches nothing.
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

// An empty request segment matches nothing, since `a//b` and `a/b/` are different routes.
function doesPathMatchTemplate(
  requestSegments: (string | undefined)[],
  templatePath: string,
): boolean {
  const templateSegments = templatePath.replace(/^\//, '').split('/');
  return (
    templateSegments.length === requestSegments.length &&
    templateSegments.every((segment, index) => {
      const requestSegment = requestSegments[index];
      return requestSegment !== undefined && doesSegmentMatch(segment, requestSegment);
    })
  );
}

function getRunPrivileges(operation: Operation): string[] {
  return (operation.security ?? []).flatMap(requirement =>
    Object.values(requirement).flatMap(privileges => privileges.filter(p => p.endsWith('_RUN'))),
  );
}

/** The listed fields, or undefined when the list is missing, empty or malformed. */
function getImpactFields(operation: Operation): string[] | undefined {
  const fields = operation[CAN_CAUSE_IMPACT_FIELDS_EXTENSION];
  return Array.isArray(fields) &&
    fields.length > 0 &&
    fields.every(field => typeof field === 'string')
    ? fields
    : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getSegmentKey(segment: string): string {
  return segment.endsWith(ARRAY_SUFFIX) ? segment.slice(0, -ARRAY_SUFFIX.length) : segment;
}

// Only an absent key sends nothing. A null replaces everything beneath it, and a value the path
// cannot step into counts as sent.
function doesValueSendPath(value: unknown, segments: string[]): boolean {
  if (!isPlainObject(value)) return true;

  const [segment, ...rest] = segments;
  const key = getSegmentKey(segment);
  if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
  if (rest.length === 0) return true;

  const child = value[key];
  if (!segment.endsWith(ARRAY_SUFFIX)) return doesValueSendPath(child, rest);
  if (!Array.isArray(child)) return true;

  return child.some(element => doesValueSendPath(element, rest));
}

/**
 * The fields among `fields` that `body` sends. A field is sent when a key along its path is
 * present, whatever its value. A malformed path counts as sent.
 */
export function getSentImpactFields(body: unknown, fields: string[]): string[] {
  if (body === undefined || body === null) return [];
  return fields.filter(field => {
    const segments = field.split('.');
    return segments.some(segment => !getSegmentKey(segment)) || doesValueSendPath(body, segments);
  });
}

/**
 * Assesses a request against every operation the spec declares for its method and path.
 *
 * <p>`requestPath` is the path the request is sent to, relative to the service URL, as
 * `resolveRequestPath` gives it. When several templates match, the strongest reason across them
 * wins.
 */
export function assessImpact(
  spec: OpenApiSpec,
  method: string,
  requestPath: string,
  body: unknown,
): Impact {
  const methodLower = method.toLowerCase();
  const requestSegments = requestPath.split('/').map(decodeSegment);
  let hasMatch = false;
  let isOperationImpact = false;
  const runPrivileges = new Set<string>();
  const sentFields = new Set<string>();

  for (const [templatePath, pathItem] of Object.entries(spec.paths)) {
    if (!doesPathMatchTemplate(requestSegments, templatePath)) continue;
    const operation = pathItem[methodLower];
    if (!operation) continue;
    hasMatch = true;

    const privileges = getRunPrivileges(operation);
    privileges.forEach(privilege => runPrivileges.add(privilege));
    if (privileges.length > 0 || operation[CAN_CAUSE_IMPACT_EXTENSION] !== true) continue;

    const fields = getImpactFields(operation);
    if (fields) getSentImpactFields(body, fields).forEach(field => sentFields.add(field));
    else isOperationImpact = true;
  }

  if (runPrivileges.size > 0) return { kind: 'runPrivilege', privileges: [...runPrivileges] };
  if (isOperationImpact) return { kind: 'operation' };
  if (sentFields.size > 0) return { kind: 'fields', fields: [...sentFields] };
  if (!hasMatch && methodLower !== 'get') return { kind: 'unmatched' };
  return { kind: 'none' };
}
