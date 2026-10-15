import { describe, expect, it } from 'vitest';
import { FINAL_TASK_STATUSES, TaskStatus } from '../../src/agent-contracts';
import { CONFIRMATION_WAIT_MS, TASK_WALL_MS, eventForClosure, eventForIssue, holdsLock, transition, type TaskEvent } from '../../src/buying/transitions';
import { GRANT, grantedRow, taskRow } from './fixtures';
import { SETTINGS } from '../contracts/samples';

const LOCK = ['created', 'running', 'needs_user', 'at_payment', 'user_paying'] as const;

const EXPECTED: Record<TaskEvent['type'], Partial<Record<TaskStatus, string>>> = {
  grant: { created: 'created' },
  started: { created: 'running' },
  user_cancelled: { created: 'abandoned', running: 'abandoned', needs_user: 'abandoned', at_payment: 'abandoned', user_paying: 'abandoned' },
  payment_abandoned: { at_payment: 'abandoned', user_paying: 'abandoned' },
  start_mismatch: { created: 'failed/contract_mismatch' },
  start_invalid: { created: 'failed/internal_error' },
  expired: { created: 'expired' },
  user_turn: { running: 'needs_user' },
  payment_opened: { running: 'at_payment' },
  device_returned: { running: 'running', needs_user: 'running', at_payment: 'running' },
  run_continued: { running: 'running', at_payment: 'at_payment' },
  payment_claimed: { at_payment: 'awaiting_confirmation', user_paying: 'awaiting_confirmation' },
  payment_started: { at_payment: 'user_paying' },
  device_lost: { running: 'expired', needs_user: 'expired', at_payment: 'expired', user_paying: 'expired' },
  stopped: Object.fromEntries(LOCK.map((s) => [s, 'aborted'])),
  model_aborted: { running: 'failed/site_blocked', at_payment: 'failed/site_blocked' },
  run_completed: { running: 'failed/cannot_proceed', needs_user: 'failed/cannot_proceed', at_payment: 'failed/cannot_proceed' },
  run_limit: Object.fromEntries(LOCK.map((s) => [s, 'failed/limit'])),
  run_failed: Object.fromEntries(LOCK.map((s) => [s, 'failed/internal_error'])),
  deadline: { ...Object.fromEntries(LOCK.map((s) => [s, 'expired'])), awaiting_confirmation: 'expired' },
};

const EVENT_TYPES = Object.keys(EXPECTED) as Array<TaskEvent['type']>;

function event(type: TaskEvent['type']): TaskEvent {
  switch (type) {
    case 'grant': return { type, grant: GRANT };
    case 'started': return { type, run_id: 'run-2', settings: SETTINGS };
    case 'run_continued': return { type, run_id: 'run-3' };
    case 'model_aborted': return { type, code: 'site_blocked' };
    default: return { type };
  }
}

function rowFor(status: TaskStatus, type: TaskEvent['type']) {
  return type === 'grant' ? taskRow({ status }) : grantedRow({ status, active_run_id: status === 'created' ? null : 'run-2' });
}

function label(row: { status: string; failure_code: string | null } | null): string | null {
  if (row === null) return null;
  return row.failure_code === null ? row.status : `${row.status}/${row.failure_code}`;
}

describe('the task transition table (node 14 Q2)', () => {
  it('every status and event pair matches the spec table (exhaustive)', () => {
    const mismatches: string[] = [];
    for (const type of EVENT_TYPES) {
      for (const status of TaskStatus.options) {
        const got = label(transition(rowFor(status, type), event(type), 50));
        const want = EXPECTED[type][status] ?? null;
        if (got !== want) mismatches.push(`${status} + ${type}: got ${got}, want ${want}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('a final status accepts no event', () => {
    for (const status of FINAL_TASK_STATUSES) {
      for (const type of EVENT_TYPES) expect(transition(rowFor(status, type), event(type), 50)).toBeNull();
    }
  });

  it('a user cancel gives abandoned and Stop gives aborted', () => {
    const running = grantedRow({ status: 'running', active_run_id: 'run-2' });
    expect(transition(running, { type: 'user_cancelled' }, 50)).toMatchObject({ status: 'abandoned', failure_code: null });
    expect(transition(running, { type: 'stopped' }, 50)).toMatchObject({ status: 'aborted', failure_code: null });
  });

  it('a legal event raises the revision by one and stamps the final time only on a final status', () => {
    const running = grantedRow({ status: 'running', revision: 4 });
    expect(transition(running, { type: 'user_turn' }, 50)).toMatchObject({ revision: 5, updated_at: 50, finished_at: null });
    expect(transition(running, { type: 'run_failed' }, 60)).toMatchObject({ revision: 5, finished_at: 60 });
  });

  it('leaving a lock-holding status arms the release', () => {
    const running = grantedRow({ status: 'running' });
    expect(transition(running, { type: 'run_failed' }, 70)).toMatchObject({ release_state: 'pending', release_attempts: 0, release_next_at: 70 });
    expect(transition(running, { type: 'user_turn' }, 70)).toMatchObject({ release_state: 'none', release_next_at: null });
    expect(transition(taskRow(), { type: 'expired' }, 70)).toMatchObject({ status: 'expired', release_state: 'pending' });
  });

  it('awaiting_confirmation gives back the reservation and no event reaches ordered', () => {
    expect(holdsLock('awaiting_confirmation')).toBe(false);
    const claimed = transition(grantedRow({ status: 'at_payment' }), { type: 'payment_claimed' }, 80);
    expect(claimed).toMatchObject({ status: 'awaiting_confirmation', release_state: 'pending', finished_at: null });
    for (const status of TaskStatus.options) {
      for (const type of EVENT_TYPES) expect(transition(rowFor(status, type), event(type), 50)?.status).not.toBe('ordered');
    }
  });

  it('holdsLock is true exactly for the five lock-holding statuses', () => {
    expect(TaskStatus.options.filter(holdsLock)).toEqual([...LOCK]);
  });

  it('a grant records the grant fields once, and started needs a grant', () => {
    const granted = transition(taskRow(), { type: 'grant', grant: GRANT }, 90);
    expect(granted).toMatchObject({
      status: 'created', grant_request_id: GRANT.request_id, grant_digest: GRANT.digest, grant_target_id: GRANT.target_id,
      executor_id: GRANT.executor_id, connection_id: GRANT.connection_id, settings_json: JSON.stringify(GRANT.settings),
    });
    expect(transition(granted!, { type: 'grant', grant: GRANT }, 91)).toBeNull();
    expect(transition(taskRow(), { type: 'started', run_id: 'run-2', settings: SETTINGS }, 91)).toBeNull();
    expect(transition(granted!, { type: 'started', run_id: 'run-2', settings: SETTINGS }, 92))
      .toMatchObject({ status: 'running', active_run_id: 'run-2', running_since: 92, settings_json: JSON.stringify(SETTINGS) });
  });
});

describe('the wall-clock deadline (N14-D47)', () => {
  it('the grant sets the task deadline, and payment_claimed sets the confirmation deadline', () => {
    const granted = transition(taskRow(), { type: 'grant', grant: GRANT }, 1_000);
    expect(granted?.deadline_at).toBe(1_000 + TASK_WALL_MS);
    const claimed = transition(grantedRow({ status: 'at_payment', deadline_at: 5 }), { type: 'payment_claimed' }, 2_000);
    expect(claimed?.deadline_at).toBe(2_000 + CONFIRMATION_WAIT_MS);
    expect(TASK_WALL_MS).toBe(60 * 60_000);
    expect(CONFIRMATION_WAIT_MS).toBe(15 * 60_000);
  });

  it('the deadline event expires a lock-holding task and arms the release', () => {
    expect(transition(grantedRow({ status: 'needs_user' }), { type: 'deadline' }, 70)).toMatchObject({ status: 'expired', release_state: 'pending', finished_at: 70 });
    expect(transition(grantedRow({ status: 'awaiting_confirmation' }), { type: 'deadline' }, 70)).toMatchObject({ status: 'expired', release_state: 'none', finished_at: 70 });
  });
});

describe('the event mapping functions (node 14 Q2)', () => {
  it('eventForIssue moves a handoff, a doubtful listing and the payment review out of running', () => {
    expect(eventForIssue('request_handoff', { kind: 'login' })).toBe('user_turn');
    expect(eventForIssue('confirm_listing', { verdict: 'unsure' })).toBe('user_turn');
    expect(eventForIssue('confirm_listing', { verdict: 'exact' })).toBeNull();
    expect(eventForIssue('stop_at_payment', {})).toBe('payment_opened');
    expect(eventForIssue('browser_step', {})).toBeNull();
  });

  it('eventForClosure maps the Start results and causes', () => {
    const started = { source: 'phone', status: 'started', settings: SETTINGS };
    expect(eventForClosure('start_purchase_task', { kind: 'accepted', payload: started, continuation_run_id: 'run-2' }))
      .toEqual({ type: 'started', run_id: 'run-2', settings: SETTINGS });
    expect(eventForClosure('start_purchase_task', { kind: 'accepted', payload: started, continuation_run_id: null })).toBeNull();
    expect(eventForClosure('start_purchase_task', { kind: 'accepted', payload: { status: 'cancelled' }, continuation_run_id: null })).toEqual({ type: 'user_cancelled' });
    expect(eventForClosure('start_purchase_task', { kind: 'accepted', payload: { status: 'contract_mismatch' }, continuation_run_id: null })).toEqual({ type: 'start_mismatch' });
    expect(eventForClosure('start_purchase_task', { kind: 'synthetic', cause: 'invalid_result' })).toEqual({ type: 'start_invalid' });
    expect(eventForClosure('start_purchase_task', { kind: 'synthetic', cause: 'no_response' })).toEqual({ type: 'expired' });
    expect(eventForClosure('start_purchase_task', { kind: 'synthetic', cause: 'cancel_timeout' })).toEqual({ type: 'stopped' });
  });

  it('eventForClosure maps the device results and causes', () => {
    const accepted = (name: string, payload: unknown) => eventForClosure(name, { kind: 'accepted', payload, continuation_run_id: 'run-2' });
    expect(accepted('browser_step', { actions: [] })).toEqual({ type: 'device_returned' });
    expect(accepted('confirm_listing', { decision: 'user_rejected' })).toEqual({ type: 'device_returned' });
    expect(accepted('confirm_listing', { decision: 'cancelled' })).toEqual({ type: 'user_cancelled' });
    expect(accepted('request_handoff', { outcome: 'declined' })).toEqual({ type: 'device_returned' });
    expect(accepted('request_handoff', { outcome: 'cancelled' })).toEqual({ type: 'user_cancelled' });
    expect(accepted('stop_at_payment', { outcome: 'confirmation_seen' })).toEqual({ type: 'payment_claimed' });
    expect(accepted('stop_at_payment', { outcome: 'user_says_ordered' })).toEqual({ type: 'payment_claimed' });
    expect(accepted('stop_at_payment', { outcome: 'user_says_not_ordered' })).toEqual({ type: 'payment_abandoned' });
    expect(accepted('stop_at_payment', { outcome: 'abandoned' })).toEqual({ type: 'payment_abandoned' });
    expect(accepted('stop_at_payment', { outcome: 'cancelled' })).toEqual({ type: 'user_cancelled' });
    expect(eventForClosure('browser_step', { kind: 'synthetic', cause: 'invalid_result' })).toEqual({ type: 'device_returned' });
    expect(eventForClosure('stop_at_payment', { kind: 'synthetic', cause: 'invalid_result' })).toBeNull();
    expect(eventForClosure('browser_step', { kind: 'synthetic', cause: 'no_response' })).toEqual({ type: 'device_lost' });
    expect(eventForClosure('browser_step', { kind: 'synthetic', cause: 'cancel_timeout' })).toEqual({ type: 'stopped' });
    expect(eventForClosure('browser_step', { kind: 'synthetic', cause: 'no_running_task' })).toBeNull();
    expect(eventForClosure('search_products', { kind: 'synthetic', cause: 'no_response' })).toBeNull();
  });
});

describe('run_continued (review 2026-10-15 item 1)', () => {
  it('moves the driving run and keeps the status and the meters', () => {
    const running = grantedRow({ status: 'running', active_run_id: 'run-2', step_count: 3, revision: 4 });
    expect(transition(running, { type: 'run_continued', run_id: 'run-3' }, 50)).toMatchObject({ status: 'running', active_run_id: 'run-3', step_count: 3, revision: 5, release_state: 'none' });
  });
});
