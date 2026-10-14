// Node 14 Q2 and Q4: the work outside the hook transactions. The sweep and the task_state sends
// run before the claim. The release RPCs run after the claim, so a slow UserDO never delays a run.
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import type { TaskRow } from '../database/schemas/chat';
import type { TaskReservation } from '../database/schemas/user';
import { UserStore } from '../database/user-store';
import { sendTo } from '../direct/broadcast';
import { readAttachment, type DirectAttachment } from '../direct/attachment';
import { boundedAwait } from '../llm/bounded';
import { logEvent } from '../llm/log';
import { TaskStore, currentTaskState } from './task-store';
import { holdsLock } from './transitions';

export const RELEASE_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 300_000] as const;
export const RELEASE_CALL_TIMEOUT_MS = 3_000;
export const PROBE_TIMEOUT_MS = 3_000;

export interface ReserveRequest {
  task_id: string;
  chat_id: string;
  request_id: string;
}

export type ReserveResult = { kind: 'reserved' } | { kind: 'busy' };

/** Pure. `already` is the idempotent retry of the holding task. `probe` asks the holder ChatDO. */
export function decideReserve(holder: Pick<TaskReservation, 'task_id'> | undefined, task_id: string): 'take' | 'already' | 'probe' {
  if (holder === undefined) return 'take';
  return holder.task_id === task_id ? 'already' : 'probe';
}

/**
 * The UserDO side of a grant. The decision runs in a transaction. The probe runs outside any
 * transaction, with a bound. A probe that times out or fails answers busy. A takeover is a CAS on
 * the holder that the probe saw.
 */
export async function reserveFor(
  ctx: DurableObjectState,
  req: ReserveRequest,
  probe: (holder: TaskReservation) => Promise<boolean>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ReserveResult> {
  const store = new UserStore(ctx.storage);
  const first = ctx.storage.transactionSync((): { kind: 'reserved' } | { kind: 'probe'; holder: TaskReservation } => {
    const holder = store.getReservation();
    if (holder === undefined) {
      store.takeReservation(req, Date.now());
      return { kind: 'reserved' };
    }
    return decideReserve(holder, req.task_id) === 'already' ? { kind: 'reserved' } : { kind: 'probe', holder };
  });
  if (first.kind === 'reserved') return first;
  const { holder } = first;
  const held = await boundedAwait(probe(holder).catch(() => true), { timeoutMs });
  if (held.kind !== 'value' || held.value) return { kind: 'busy' };
  const replaced = ctx.storage.transactionSync(() => store.replaceReservation(holder.task_id, req, Date.now()));
  logEvent('task_reservation_takeover', { task_id: req.task_id, outcome: replaced ? 'taken' : 'lost_race' });
  return replaced ? { kind: 'reserved' } : { kind: 'busy' };
}

function isTerminalRun(store: ChatStore, run_id: string): boolean {
  const status = store.getTurnRun(run_id)?.status;
  return status === undefined || status === 'completed' || status === 'failed';
}

/** A hook site that missed its event leaves a task that can never move again. */
function isStranded(store: ChatStore, ledger: CallLedger, task: TaskRow): boolean {
  if (!holdsLock(task.status)) return false;
  if (task.active_run_id !== null) return isTerminalRun(store, task.active_run_id);
  return task.status === 'created' && ledger.get(task.start_tool_use_id)?.status !== 'open';
}

export function hasStrandedTask(ctx: DurableObjectState): boolean {
  const task = new TaskStore(ctx.storage).holdingLock();
  return task !== undefined && isStranded(new ChatStore(ctx.storage), new CallLedger(ctx.storage), task);
}

/** The backstop of the hooks: a lock-holding task with a terminal run, or a created task with a closed Start call, fails. */
export function sweepTasks(ctx: DurableObjectState, now: number): void {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const tasks = new TaskStore(ctx.storage);
  ctx.storage.transactionSync(() => {
    const task = tasks.holdingLock();
    if (task === undefined || !isStranded(store, ledger, task)) return;
    if (tasks.apply(task.task_id, { type: 'run_failed' }, now) !== null) logEvent('task_swept', { task_id: task.task_id, status: task.status });
  });
}

/** The direct sockets that negotiated the buying contract. Only they get buying frames. */
export function buyingReadySockets(ctx: DurableObjectState): Array<{ ws: WebSocket; att: DirectAttachment }> {
  return ctx.getWebSockets().flatMap((ws) => {
    const att = readAttachment(ws.deserializeAttachment());
    return att !== null && att.mode === 'direct' && att.agent?.ready === true ? [{ ws, att }] : [];
  });
}

/** Sends the newest snapshot to each buying-ready socket of the owner, then marks every revision sent. */
export function announceTaskStates(ctx: DurableObjectState, now: number): void {
  const tasks = new TaskStore(ctx.storage);
  const due = tasks.unannounced();
  if (due.length === 0) return;
  const state = currentTaskState(ctx.storage);
  if (state !== null) {
    const owner = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
    for (const { ws, att } of buyingReadySockets(ctx)) sendTo(ws, att, { type: 'task_state', task: state }, 'live', owner, now);
  }
  ctx.storage.transactionSync(() => {
    for (const task of due) tasks.markAnnounced(task.task_id, task.revision);
  });
}

function retryDelay(attempts: number): number {
  return RELEASE_RETRY_DELAYS_MS[Math.min(attempts, RELEASE_RETRY_DELAYS_MS.length - 1)] ?? 300_000;
}

/** The release outbox. `releaseTask` deletes by task_id, so a repeat is harmless. */
export async function drainReleases(ctx: DurableObjectState, env: Env, now: number): Promise<void> {
  const tasks = new TaskStore(ctx.storage);
  for (const task of tasks.dueReleases(now)) {
    const claimed = ctx.storage.transactionSync(() => tasks.claimRelease(task.task_id, task.release_attempts, now + RELEASE_CALL_TIMEOUT_MS));
    if (!claimed) continue;
    const call = env.USER_DO.get(env.USER_DO.idFromName(task.user_id)).releaseTask(task.task_id).then(() => true, () => false);
    const result = await boundedAwait(call, { timeoutMs: RELEASE_CALL_TIMEOUT_MS });
    const ok = result.kind === 'value' && result.value;
    ctx.storage.transactionSync(() => tasks.settleRelease(task.task_id, ok, now + retryDelay(task.release_attempts)));
    logEvent('task_release', { task_id: task.task_id, outcome: ok ? 'released' : 'retry', attempt: task.release_attempts + 1 });
  }
}
