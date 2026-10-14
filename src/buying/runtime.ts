// Node 14: the BuyingHooks that node 07 calls. The object keeps no state. Each member reads SQLite.
import { TaskSpec } from '../agent-contracts';
import { CallLedger } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import { buyingReadySockets, hasStrandedTask } from './effects';
import { logEvent } from '../llm/log';
import { NO_BUYING, NO_SURFACE, type BuyingHooks, type BuyingSurface, type RunEndKind, type StepAdmission, type TokenUsage } from './hooks';
import { activeMs, decideStep, priceMicroUsd } from './meter';
import { BUYING_SECTION, taskBlock } from './prompt';
import { TaskStore } from './task-store';
import { START_TOOLS, TASK_TOOLS } from './tools';
import { holdsLock, type TaskEvent } from './transitions';

const RUN_END_EVENTS: Readonly<Record<RunEndKind, TaskEvent>> = {
  completed: { type: 'run_completed' },
  limit: { type: 'run_limit' },
  failed: { type: 'run_failed' },
  stopped: { type: 'stopped' },
};

export function createBuyingHooks(ctx: DurableObjectState, _env: Env): BuyingHooks {
  const tasks = new TaskStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  return {
    ...NO_BUYING,

    /** Node 14 Q7: the five task tools for the driving run of a running task, Start while nothing holds the reservation. */
    surface(_store: ChatStore, run_id: string): BuyingSurface {
      const driven = tasks.forRun(run_id);
      if (driven?.status === 'running') {
        const spec = TaskSpec.parse(JSON.parse(driven.spec_json));
        return { tools: [...TASK_TOOLS], systemSuffix: `\n\n${BUYING_SECTION}\n\n${taskBlock(spec)}`, task_id: driven.task_id, compaction: null };
      }
      if (tasks.holdingLock() !== undefined || buyingReadySockets(ctx).length === 0) return NO_SURFACE;
      return { tools: [...START_TOOLS], systemSuffix: `\n\n${BUYING_SECTION}`, task_id: null, compaction: null };
    },

    admitModelStep(_store: ChatStore, run_id: string, projected: TokenUsage, now: number): StepAdmission {
      const task = tasks.forRun(run_id);
      if (task === undefined) return { kind: 'chat' };
      const reserve = priceMicroUsd(projected);
      const active = task.running_since === null ? 0 : activeMs(task.running_since, ledger.deviceIntervals(task.task_id), now);
      const decision = decideStep(task, active, reserve);
      if ('refuse' in decision) {
        logEvent('task_step_refused', { task_id: task.task_id, run_id, status: task.status, reason: decision.refuse });
        return { kind: 'refused', task_id: task.task_id, reason: decision.refuse };
      }
      tasks.admitStep(task.task_id, decision.admit, reserve, now);
      return { kind: decision.admit === 'step' ? 'task' : 'closing', task_id: task.task_id, reserve_micro_usd: reserve };
    },

    settleModelStep(_store: ChatStore, admission: StepAdmission, usage: TokenUsage, now: number): void {
      if (admission.kind !== 'task' && admission.kind !== 'closing') return;
      tasks.settleStep(admission.task_id, admission.reserve_micro_usd, usage, priceMicroUsd(usage), now);
    },

    /** A due release, a due task_state send or a stranded task wakes the alarm now. A release in backoff wakes it later. */
    deadlines(_store: ChatStore): number[] {
      const now = Date.now();
      const out = tasks.pendingReleases().map((task) => Math.max(now, task.release_next_at ?? now));
      if (tasks.unannounced().length > 0 || hasStrandedTask(ctx)) out.push(now);
      return out;
    },

    onRunEnded(_store: ChatStore, run_id: string, end: RunEndKind, now: number): void {
      const task = tasks.forRun(run_id);
      // A task that already left its lock-holding status needs nothing from the end of its run.
      if (task === undefined || !holdsLock(task.status)) return;
      tasks.apply(task.task_id, RUN_END_EVENTS[end], now);
    },
  };
}
