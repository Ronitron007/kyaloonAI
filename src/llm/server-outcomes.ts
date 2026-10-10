// Node 07 spec 8.1 with node 06 section 7.4: the server-owned outcome of a call that did not
// get a normal result. Notes are fixed copy of at most 500 units. They never hold input values.
import {
  BrowserStep,
  INVALID_RESULT_NOTE_PREFIX,
  SERVER_UNKNOWN_NOTE,
  getCapabilityContract,
  renderServerLastSection,
  type ActionResult,
  type ServerCause,
  type ServerToolResult,
} from '../agent-contracts';
import type { ContentBlock } from '../wire/frames';

export const NOTES = {
  dropped_parallel: 'Not run. Another call in the same response ran first. Call it again if you still need it.',
  not_sent: 'Not run. The call was not sent.',
  human_no_response: 'No answer arrived before the deadline.',
  human_invalid_result: 'The answer did not match the question.',
  server_no_response: 'The tool did not answer in time. It may have run. Check before you call it again.',
  server_orphan: 'The run stopped before this result was saved. The call may have run. Check before you call it again.',
  no_running_task: 'Not run. No buying task is running.',
  no_targets: 'No product can be bought here right now.',
  executor_issued: 'The phone stopped answering. The action may have run. Observe before any action.',
} as const;

const NOTE_LIMIT = 500;

export function invalidInputNote(paths: readonly string[]): string {
  const head = 'Not run. The call input is not valid';
  if (paths.length === 0) return `${head}.`;
  let note = `${head} at ${paths[0]}`;
  for (const path of paths.slice(1)) {
    if (note.length + path.length + 3 > NOTE_LIMIT) break;
    note += `, ${path}`;
  }
  return `${note}.`;
}

export interface SynthesizeInput {
  tool_use_id: string;
  tool_name: string;
  call_input: unknown;
  cause: ServerCause;
  /** True when the executor got the call, or may have got it. */
  issued: boolean;
  paths?: readonly string[];
  now: number;
}

const UNKNOWN_CAUSES: ReadonlySet<ServerCause> = new Set(['no_response', 'cancel_timeout', 'orphan_recovered', 'invalid_result']);

function noteFor(input: SynthesizeInput): string {
  const role = getCapabilityContract(input.tool_name)?.role;
  switch (input.cause) {
    case 'dropped_parallel': return NOTES.dropped_parallel;
    case 'invalid_input': return invalidInputNote(input.paths ?? []);
    case 'no_running_task': return NOTES.no_running_task;
    case 'no_targets': return NOTES.no_targets;
    case 'executor_unavailable': return input.issued ? NOTES.executor_issued : NOTES.not_sent;
    default:
      if (role === 'device') {
        return input.cause === 'invalid_result' ? `${INVALID_RESULT_NOTE_PREFIX} ${SERVER_UNKNOWN_NOTE}` : SERVER_UNKNOWN_NOTE;
      }
      if (role === 'human') return input.cause === 'invalid_result' ? NOTES.human_invalid_result : input.cause === 'no_response' ? NOTES.human_no_response : NOTES.server_orphan;
      return input.cause === 'no_response' ? NOTES.server_no_response : NOTES.server_orphan;
  }
}

function actionResults(input: SynthesizeInput): ActionResult[] | undefined {
  if (input.tool_name !== 'browser_step' || input.cause === 'invalid_input' || input.cause === 'no_targets') return undefined;
  const step = BrowserStep.safeParse(input.call_input);
  if (!step.success) return undefined;
  const unknown = UNKNOWN_CAUSES.has(input.cause) || (input.cause === 'executor_unavailable' && input.issued);
  const reason = UNKNOWN_CAUSES.has(input.cause) ? input.cause : 'no_response';
  return step.data.actions.map((action, index) => {
    const base = {
      index,
      type: action.type,
      ...('ref' in action ? { ref: action.ref } : {}),
      ...(action.type === 'navigate' && 'target_id' in action ? { target_id: action.target_id } : {}),
    };
    return (unknown ? { ...base, status: 'outcome_unknown', reason } : { ...base, status: 'not_run', reason: 'not_sent' }) as ActionResult;
  });
}

export function synthesizeResult(input: SynthesizeInput): ServerToolResult {
  const results = actionResults(input);
  return {
    source: 'server',
    tool_use_id: input.tool_use_id,
    cause: input.cause,
    ...(results === undefined ? {} : { results }),
    note: noteFor(input),
    created_at: new Date(input.now).toISOString(),
  };
}

export function isServerToolResultJson(value: unknown): value is ServerToolResult {
  return value !== null && typeof value === 'object' && (value as Record<string, unknown>)['source'] === 'server';
}

/** The model text of a synthetic outcome. */
export function renderSyntheticForModel(result: ServerToolResult, toolName: string): string {
  return toolName === 'browser_step' ? renderServerLastSection(result) : result.note;
}

/** The stored tool_result block of a synthetic outcome. Public projection drops it. */
export function syntheticResultBlock(result: ServerToolResult): ContentBlock {
  return { type: 'tool_result', tool_use_id: result.tool_use_id, is_error: true, content: [{ type: 'json', json: result }] };
}
