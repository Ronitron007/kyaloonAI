import { describe, expect, it } from 'vitest';
import type { BuyingHooks, CallPin, TaskFacts, TokenUsage, WaitAdmission } from '../../src/buying/hooks';
import type { ReadySocket } from '../../src/buying/start-grant';
import type { CallLedger, LedgerCall } from '../../src/database/call-ledger';
import type { ChatStore } from '../../src/database/chat-store';
import type { AgentBinding, DirectAttachment } from '../../src/direct/attachment';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import type { ClaimedRun } from '../../src/llm/tool_loop';
import type { ValidCall } from '../../src/llm/validate-call';

const USAGE: TokenUsage = { input: 1, output: 1, estimated: true };

function transactionMembersRefusePlainStore(hooks: BuyingHooks, store: ChatStore, ledger: CallLedger, run: ClaimedRun, call: ValidCall, closed: LedgerCall): void {
  // @ts-expect-error admitModelStep runs only inside ChatStore.transaction
  hooks.admitModelStep(store, run.turn_id, USAGE, 0);
  // @ts-expect-error settleModelStep runs only inside ChatStore.transaction
  hooks.settleModelStep(store, { kind: 'chat' }, USAGE, 0);
  // @ts-expect-error admitWait runs only inside ChatStore.transaction
  hooks.admitWait(store, run.turn_id, call, null, 0);
  // @ts-expect-error onCallClosed runs only inside ChatStore.transaction
  hooks.onCallClosed(store, closed, { kind: 'synthetic', cause: 'invalid_result' }, 0);
  // @ts-expect-error onRunEnded runs only inside ChatStore.transaction
  hooks.onRunEnded(store, run.turn_id, 'completed', 0);
  // @ts-expect-error rebindExecutor runs only inside ChatStore.transaction
  hooks.rebindExecutor(store, 'task', 'executor', 'connection');
  // @ts-expect-error applyRunOutcome runs only inside ChatStore.transaction
  applyRunOutcome(store, ledger, run, { status: 'completed' }, 0, hooks);
  store.transaction((tx) => hooks.admitModelStep(tx, run.turn_id, USAGE, 0));
  hooks.surface(store, run.turn_id);
  hooks.taskFacts(store, 'task');
  hooks.deadlines(store, 0);
}

function deviceAdmissionCarriesItsTask(pin: CallPin, task: TaskFacts): WaitAdmission[] {
  // @ts-expect-error an admitted device wait always carries its TaskFacts
  const bare: WaitAdmission = { ok: true, role: 'device', pin };
  const full: WaitAdmission = { ok: true, role: 'device', pin, task };
  const human: WaitAdmission = { ok: true, role: 'human', pin: null };
  return [bare, full, human];
}

function onlyReadySocketMakesTheBrand(ws: WebSocket, att: DirectAttachment, agent: AgentBinding): ReadySocket {
  // @ts-expect-error a ReadySocket comes only from readySocket(), which checks the owner, the agent and the resume
  const socket: ReadySocket = { ws, att, agent, owner: att.user_id };
  return socket;
}

describe('rules the types enforce (leftovers F1, F3, F4)', () => {
  it('a transaction-only member refuses a plain store, a device admission needs its task, and only readySocket makes a ReadySocket', () => {
    expect(transactionMembersRefusePlainStore).toBeTypeOf('function');
    expect(deviceAdmissionCarriesItsTask).toBeTypeOf('function');
    expect(onlyReadySocketMakesTheBrand).toBeTypeOf('function');
  });
});
