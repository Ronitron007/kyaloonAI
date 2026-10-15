// Spec 1 section 7: ChatDO has one alarm. Turn work and direct socket deadlines share it.
import { NO_BUYING, type BuyingHooks } from '../buying/hooks';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { readAttachment } from './attachment';
import { safeClose } from './broadcast';
import { CLOSE_AUTH_EXPIRED, CLOSE_RESUME_TIMEOUT } from './frames';

const OPEN = 1;

export function nextAlarmAt(input: { now: number; runnable: boolean; deadlines: readonly number[] }): number | null {
  let next: number | null = input.runnable ? input.now : null;
  for (const deadline of input.deadlines) {
    if (next === null || deadline < next) next = deadline;
  }
  return next;
}

export function directDeadlines(ctx: DurableObjectState): number[] {
  const deadlines: number[] = [];
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct') continue;
    deadlines.push(att.expires_at * 1000);
    if (att.resume_pending) deadlines.push(att.resume_deadline_at);
  }
  return deadlines;
}

/**
 * Spec 9.1: every persisted deadline in one list. A claimable run is due now. A wait, a lease and
 * a legacy wait that recovery must adopt each give a time. The hooks add task and Stop deadlines.
 */
export function workDeadlines(store: ChatStore, ledger: CallLedger, hooks: BuyingHooks, now: number): number[] {
  const deadlines: number[] = [];
  if (store.hasPendingRun() && !store.hasActiveOrWaitingRun()) deadlines.push(now);
  const legacyWait = store.listWaitingRuns().some((run) => run.pending_tool_use_id === null || ledger.get(run.pending_tool_use_id) === undefined);
  if (legacyWait) deadlines.push(now);
  const lease = store.nextLeaseExpiry();
  if (lease !== undefined) deadlines.push(lease);
  const wait = store.nextWaitExpiry();
  if (wait !== undefined) deadlines.push(wait);
  const index = store.getIndexIntent();
  if (index !== undefined) deadlines.push(index.next_attempt_at);
  deadlines.push(...hooks.deadlines(store, now));
  return deadlines;
}

/**
 * One helper sets the alarm. It recomputes from persisted state and only moves the alarm earlier,
 * so a later calculation never hides an earlier deadline. Each handler calls it in its finally path.
 */
export async function scheduleNextAlarm(ctx: DurableObjectState, hooks: BuyingHooks = NO_BUYING): Promise<void> {
  const now = Date.now();
  const deadlines = [...directDeadlines(ctx), ...workDeadlines(new ChatStore(ctx.storage), new CallLedger(ctx.storage), hooks, now)];
  const next = nextAlarmAt({ now, runnable: false, deadlines });
  if (next === null) return;
  const current = await ctx.storage.getAlarm();
  if (current === null || next < current) await ctx.storage.setAlarm(next);
}

/** Closes each direct socket whose token expired, or whose first resume did not finish in time. */
export function closeLapsedDirectSockets(ctx: DurableObjectState, now: number): void {
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct') continue;
    if (now >= att.expires_at * 1000) safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    else if (att.resume_pending && now >= att.resume_deadline_at) safeClose(ws, CLOSE_RESUME_TIMEOUT, 'resume_timeout');
  }
}
