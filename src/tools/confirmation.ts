import { createHash } from 'node:crypto';

import z from 'zod';
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse } from '@modelcontextprotocol/server';
import type { InputRequiredResult } from '@modelcontextprotocol/server';
import { GremlinApiError } from '../client/gremlin';

/**
 * The part of a tool call's context that confirmation reads. Absent when a test calls a handler
 * directly.
 *
 * <p>Protocol revision 2026-07-28 has no server-to-client requests: the server returns its question
 * as an `input_required` result, and the client retries the call with the answer in
 * `inputResponses` and the question's `requestState` echoed back.
 */
export interface CallContext {
  mcpReq?: {
    envelope?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState?: () => unknown;
  };
}

/**
 * Escape hatch for clients that cannot show an elicitation prompt.
 *
 * <p>Worth being clear about what this is not: it is an ordinary tool parameter, so the calling
 * model sets it itself and nothing routes it past a person. It is not user consent and must not be
 * described or relied on as though it were.
 *
 * <p>What actually asks a human is the tool's own `destructiveHint`, which makes the MCP client
 * confirm the call before it is ever dispatched. The confirmation question is a second, more
 * specific prompt for calls that start experiments; this field skips it only for a client that
 * cannot show it. A client that can is asked regardless.
 */
export const CONFIRM_EXECUTION_FIELD = z
  .boolean()
  .optional()
  .describe(
    'Set to true only when your MCP client does not support interactive prompts (elicitation). ' +
      'This skips the extra confirmation for calls that can trigger live experiments; it is ' +
      'not a substitute for asking the user, and is ignored when the client can show the ' +
      'confirmation. Verify the call and its parameters first.',
  );

const CONFIRMATION_KEY = 'confirm';

/** A call that may need the user's go-ahead before it runs. */
export interface Confirmation {
  /** Why the user must agree, or undefined when this call needs no agreement. */
  reason: string | undefined;
  /** What runs, named in the error a client without prompts gets. */
  subject: string;
  /** Lines naming what runs, shown under the question. */
  details: string[];
  /**
   * Everything the answer is held to. An answer counts only for a retry carrying the same values:
   * not one sent unasked, and not one whose target or arguments have changed since the question.
   */
  binding: unknown;
  /** The tool's `confirmExecution` argument. */
  confirmExecution: boolean | undefined;
}

/**
 * Control characters, line and paragraph separators, and bidirectional formatting characters.
 * Each can make one value look like more than one line, or reorder what the user reads.
 */
const UNSAFE_IN_A_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text as the user should read it, on one line: anything in {@link UNSAFE_IN_A_LINE} becomes a
 * `\\uXXXX` escape. A backslash is doubled first, so a value that already holds the text of an
 * escape still reads differently from the character that escape names.
 */
function oneLine(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(UNSAFE_IN_A_LINE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function confirmationRequest(reason: string, details: string[]) {
  return {
    // The details carry caller-supplied values, so each is kept to the one line it occupies.
    message: `${reason} Do you want to proceed?\n\n${details.map(oneLine).join('\n')}`,
    requestedSchema: {
      type: 'object' as const,
      properties: {
        confirmed: {
          type: 'boolean' as const,
          title: 'Proceed with execution',
          description: 'Set to true to confirm you want to run this endpoint.',
          default: false,
        },
      },
      // Not required: Claude treats a required boolean differently from one surface to another.
      // A missing answer is a no, as is anything but a literal true.
    },
  };
}

/**
 * Whether the client can answer a form question, by the SDK's rule: `elicitation.form`, or a bare
 * `elicitation: {}`, which predates modes. A client that names only `url` cannot.
 */
function asksForms(capabilities: unknown): boolean {
  const elicitation = (capabilities as { elicitation?: { form?: unknown; url?: unknown } } | undefined)?.elicitation;
  if (typeof elicitation !== 'object' || elicitation === null) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

function cancelled(action: string): GremlinApiError {
  // A deliberate decline, not a bad argument: retrying with different arguments won't change the
  // human's decision.
  return new GremlinApiError(
    `Execution cancelled (action: ${action}). The request was not sent to Gremlin.`,
    { isInputError: false },
  );
}

/**
 * Decides whether a call that can start a live chaos experiment may run.
 *
 * <p>The one place every such tool asks, so what counts as a yes cannot differ between them.
 *
 * @returns the question to return as the tool's result, or undefined when the call may run
 * @throws GremlinApiError when the user declined, or the client cannot be asked
 */
export function confirmBeforeRunning(
  ctx: CallContext | undefined,
  { reason, subject, details, binding, confirmExecution }: Confirmation,
): InputRequiredResult | undefined {
  // Unsigned, since a client could as well answer yes itself; what it guards is the binding.
  const confirming = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
  const answer =
    ctx?.mcpReq?.requestState?.() === confirming
      ? inputResponse(ctx.mcpReq.inputResponses, CONFIRMATION_KEY)
      : ({ kind: 'missing' } as const);

  if (answer.kind !== 'missing') {
    // Checked whether or not this call still has a reason to ask: the spec may have loaded since
    // the question was asked, and a decline must still hold. The SDK does not check the answer
    // against the question's schema, so only a literal true is a yes.
    if (answer.kind !== 'elicit' || answer.action !== 'accept' || answer.content?.['confirmed'] !== true) {
      throw cancelled(answer.kind === 'elicit' ? answer.action : answer.kind);
    }
    return undefined;
  }

  if (!reason) return undefined;

  // The flag is the model's own say-so, so it only stands in for a person where no person can be
  // asked. Honoured for a client that can show the question, it would let a model that was told no
  // retry with it and run the call anyway.
  if (!asksForms(ctx?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY])) {
    if (confirmExecution) return undefined;
    // Fixable by the caller, but only with the user's say-so: the flag is not consent by itself.
    throw new GremlinApiError(
      `Cannot confirm execution of ${oneLine(subject)}: the MCP client does not support ` +
        `interactive prompts (elicitation). ${reason} ` +
        `Ask the user to approve this exact call. Only if they agree, call it again with ` +
        `confirmExecution: true.`,
      { isInputError: true },
    );
  }

  return inputRequired({
    inputRequests: {
      [CONFIRMATION_KEY]: inputRequired.elicit(confirmationRequest(reason, details)),
    },
    requestState: confirming,
  });
}
