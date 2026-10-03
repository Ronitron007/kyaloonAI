// Spec 1 section 7: ChatDO has one alarm. Turn work and direct socket deadlines share it.
import { ChatStore } from '../database/chat-store';
import { isHumanInputTool } from '../llm/tool_specs';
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
 * Sets the alarm only when the new time is earlier than the current alarm. A later deadline
 * therefore never hides runnable turn work. Each alarm run calls this again at its end.
 */
export async function scheduleNextAlarm(ctx: DurableObjectState): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  const deadlines = directDeadlines(ctx);
  // A turn that a reset left running needs a wake at its recovery time (spec 1 section 7).
  const recoveryAt = store.nextStaleRecoveryAt();
  if (recoveryAt !== undefined) deadlines.push(recoveryAt);
  const next = nextAlarmAt({
    now,
    runnable: store.hasPendingTurnRuns() && !store.hasBlockingToolWait(isHumanInputTool),
    deadlines,
  });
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
