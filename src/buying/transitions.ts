// Node 14 Q2: the task transition table. Pure. TaskStore applies it.
import { FINAL_TASK_STATUSES, TaskSettings, type AbortTaskCode, type TaskFailureCode, type TaskStatus } from '../agent-contracts';
import type { TaskRow } from '../database/schemas/chat';
import type { CallClosure } from './hooks';

export interface GrantRecord {
  request_id: string;
  digest: string;
  target_id: string;
  executor_id: string;
  connection_id: string;
  settings: TaskSettings;
}

export type TaskEvent =
  | { type: 'grant'; grant: GrantRecord }
  | { type: 'started'; run_id: string; settings: TaskSettings }
  | { type: 'model_aborted'; code: AbortTaskCode }
  | {
      type: 'user_cancelled' | 'payment_abandoned' | 'start_mismatch' | 'start_invalid' | 'expired'
        | 'user_turn' | 'payment_opened' | 'device_returned' | 'payment_claimed' | 'payment_started'
        | 'device_lost' | 'stopped' | 'run_completed' | 'run_limit' | 'run_failed' | 'deadline';
    };
export type TaskEventType = TaskEvent['type'];

type Edge =
  | { to: Exclude<TaskStatus, 'failed'> }
  | { to: 'failed'; failure: TaskFailureCode | 'from_event' };

const ABANDONED: Edge = { to: 'abandoned' };
const ABORTED: Edge = { to: 'aborted' };
const EXPIRED: Edge = { to: 'expired' };
const RUNNING: Edge = { to: 'running' };
const LIMIT: Edge = { to: 'failed', failure: 'limit' };
const INTERNAL: Edge = { to: 'failed', failure: 'internal_error' };
const CANNOT_PROCEED: Edge = { to: 'failed', failure: 'cannot_proceed' };

/** N14-D47: the wall-clock bound of a task from its grant. Heartbeats renew device waits, so active time alone never ends a hold. */
export const TASK_WALL_MS = 60 * 60_000;
/** N14-D47: how long a claimed payment waits for node 23 before the task expires and frees the chat. */
export const CONFIRMATION_WAIT_MS = 15 * 60_000;

export const TRANSITIONS: { readonly [S in TaskStatus]: Readonly<Partial<Record<TaskEventType, Edge>>> } = {
  created: {
    grant: { to: 'created' },
    started: RUNNING,
    user_cancelled: ABANDONED,
    start_mismatch: { to: 'failed', failure: 'contract_mismatch' },
    start_invalid: INTERNAL,
    expired: EXPIRED,
    stopped: ABORTED,
    run_limit: LIMIT,
    run_failed: INTERNAL,
    deadline: EXPIRED,
  },
  running: {
    user_cancelled: ABANDONED,
    user_turn: { to: 'needs_user' },
    payment_opened: { to: 'at_payment' },
    device_returned: RUNNING,
    device_lost: EXPIRED,
    stopped: ABORTED,
    model_aborted: { to: 'failed', failure: 'from_event' },
    run_completed: CANNOT_PROCEED,
    run_limit: LIMIT,
    run_failed: INTERNAL,
    deadline: EXPIRED,
  },
  needs_user: {
    user_cancelled: ABANDONED,
    device_returned: RUNNING,
    device_lost: EXPIRED,
    stopped: ABORTED,
    run_completed: CANNOT_PROCEED,
    run_limit: LIMIT,
    run_failed: INTERNAL,
    deadline: EXPIRED,
  },
  at_payment: {
    user_cancelled: ABANDONED,
    payment_abandoned: ABANDONED,
    device_returned: RUNNING,
    payment_claimed: { to: 'awaiting_confirmation' },
    payment_started: { to: 'user_paying' },
    device_lost: EXPIRED,
    stopped: ABORTED,
    model_aborted: { to: 'failed', failure: 'from_event' },
    run_completed: CANNOT_PROCEED,
    run_limit: LIMIT,
    run_failed: INTERNAL,
    deadline: EXPIRED,
  },
  user_paying: {
    user_cancelled: ABANDONED,
    payment_abandoned: ABANDONED,
    payment_claimed: { to: 'awaiting_confirmation' },
    device_lost: EXPIRED,
    stopped: ABORTED,
    run_limit: LIMIT,
    run_failed: INTERNAL,
    deadline: EXPIRED,
  },
  // Node 23 moves it to `ordered` after the capture. Until then the deadline ends the wait.
  awaiting_confirmation: { deadline: EXPIRED },
  ordered: {},
  abandoned: {},
  aborted: {},
  expired: {},
  failed: {},
};

const LOCK_HOLDING: ReadonlySet<TaskStatus> = new Set(['created', 'running', 'needs_user', 'at_payment', 'user_paying']);

/** The statuses that hold the UserDO reservation. `awaiting_confirmation` gives it back (N14-D8). */
export function holdsLock(status: TaskStatus): boolean {
  return LOCK_HOLDING.has(status);
}

export function isFinalTaskStatus(status: TaskStatus): boolean {
  return FINAL_TASK_STATUSES.includes(status);
}

/** The next row, or null when the event is illegal in the current status. */
export function transition(row: TaskRow, event: TaskEvent, now: number): TaskRow | null {
  const edge = TRANSITIONS[row.status][event.type];
  if (edge === undefined) return null;
  const granted = row.grant_request_id !== null;
  if (event.type === 'grant' && granted) return null;
  if (event.type === 'started' && !granted) return null;
  const leavesLock = holdsLock(row.status) && !holdsLock(edge.to);
  return {
    ...row,
    ...(event.type === 'grant' ? { ...grantFields(event.grant), deadline_at: now + TASK_WALL_MS } : {}),
    ...(event.type === 'payment_claimed' ? { deadline_at: now + CONFIRMATION_WAIT_MS } : {}),
    ...(event.type === 'started' ? { active_run_id: event.run_id, settings_json: JSON.stringify(event.settings), running_since: now } : {}),
    ...(leavesLock ? { release_state: 'pending', release_attempts: 0, release_next_at: now } as const : {}),
    status: edge.to,
    failure_code: failureCode(edge, event),
    revision: row.revision + 1,
    updated_at: now,
    finished_at: isFinalTaskStatus(edge.to) ? now : null,
  };
}

function grantFields(grant: GrantRecord): Partial<TaskRow> {
  return {
    grant_request_id: grant.request_id,
    grant_digest: grant.digest,
    grant_target_id: grant.target_id,
    executor_id: grant.executor_id,
    connection_id: grant.connection_id,
    settings_json: JSON.stringify(grant.settings),
  };
}

function failureCode(edge: Edge, event: TaskEvent): TaskFailureCode | null {
  if (edge.to !== 'failed') return null;
  if (edge.failure !== 'from_event') return edge.failure;
  return event.type === 'model_aborted' ? event.code : 'internal_error';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function field(payload: unknown, key: string): unknown {
  return isRecord(payload) ? payload[key] : undefined;
}

/** The event of a device call at issue. `admitWait` applies it in the issue transaction. */
export function eventForIssue(tool_name: string, input: unknown): 'user_turn' | 'payment_opened' | null {
  if (tool_name === 'request_handoff') return 'user_turn';
  if (tool_name === 'confirm_listing') return field(input, 'verdict') === 'exact' ? null : 'user_turn';
  if (tool_name === 'stop_at_payment') return 'payment_opened';
  return null;
}

const DEVICE_TOOLS: ReadonlySet<string> = new Set(['browser_step', 'confirm_listing', 'request_handoff', 'stop_at_payment']);

/** The event of a closed Start or device call. The payload is already validated. */
export function eventForClosure(tool_name: string, closure: CallClosure): TaskEvent | null {
  if (tool_name === 'start_purchase_task') return startEvent(closure);
  if (DEVICE_TOOLS.has(tool_name)) return deviceEvent(tool_name, closure);
  return null;
}

function syntheticEvent(cause: string, invalid: TaskEvent, lapsed: TaskEvent): TaskEvent | null {
  if (cause === 'invalid_result') return invalid;
  if (cause === 'no_response') return lapsed;
  if (cause === 'cancel_timeout') return { type: 'stopped' };
  // Every other cause closes a call that never reached the phone.
  return null;
}

function startEvent(closure: CallClosure): TaskEvent | null {
  if (closure.kind === 'synthetic') return syntheticEvent(closure.cause, { type: 'start_invalid' }, { type: 'expired' });
  const status = field(closure.payload, 'status');
  if (status === 'cancelled') return { type: 'user_cancelled' };
  if (status === 'contract_mismatch') return { type: 'start_mismatch' };
  if (status !== 'started' || closure.continuation_run_id === null) return null;
  const settings = TaskSettings.safeParse(field(closure.payload, 'settings'));
  return settings.success ? { type: 'started', run_id: closure.continuation_run_id, settings: settings.data } : null;
}

function deviceEvent(tool_name: string, closure: CallClosure): TaskEvent | null {
  if (closure.kind === 'synthetic') {
    // N14-D49: an invalid payment result keeps the task at_payment. The resumed run can only ask again or abort.
    if (tool_name === 'stop_at_payment' && closure.cause === 'invalid_result') return null;
    return syntheticEvent(closure.cause, { type: 'device_returned' }, { type: 'device_lost' });
  }
  const answer = field(closure.payload, tool_name === 'confirm_listing' ? 'decision' : 'outcome');
  if (answer === 'cancelled') return { type: 'user_cancelled' };
  if (tool_name !== 'stop_at_payment') return { type: 'device_returned' };
  if (answer === 'confirmation_seen' || answer === 'user_says_ordered') return { type: 'payment_claimed' };
  if (answer === 'user_says_not_ordered' || answer === 'abandoned') return { type: 'payment_abandoned' };
  return { type: 'device_returned' };
}
