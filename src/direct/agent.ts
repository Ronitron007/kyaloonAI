// Node 07 spec 6 and 10, node 06 sections 9.1 and 9.3: the buying parts of the direct socket.
// Raw device input goes only to the bound connection. Observers get activity only.
import lock from '../contracts/contracts.lock.json';
import {
  CONTRACT_MAJOR,
  CONTRACT_NAME,
  DEVICE_WAIT_MS,
  FINAL_TASK_STATUSES,
  HEARTBEAT_MIN_GAP_MS,
  decideAgentAgreement,
  normalizeUuid,
  type AgentAgreement,
  type AgentHello,
  type CancelStepFrame,
  type ContractId,
  type DeviceDelivery,
  type JsonValue,
  type TaskState,
} from '../agent-contracts';
import type { BuyingHooks, TaskFacts } from '../buying/hooks';
import { CallLedger, type LedgerCall } from '../database/call-ledger';
import { ChatStore, type TxChatStore } from '../database/chat-store';
import { closeCall } from '../llm/closure';
import { synthesizeResult } from '../llm/server-outcomes';
import type { ToolUseBlock } from '../wire/frames';
import { readAttachment, type AgentBinding, type DirectAttachment } from './attachment';
import { sendTo } from './broadcast';

export interface DeviceTarget {
  task_id: string;
  executor_id: string;
  connection_id: string;
  contracts_hash: string;
}

/** Spec 6: a dedicated send path. Generic owner broadcast never carries raw device input. */
export function sendDeviceCall(
  ctx: DurableObjectState,
  target: DeviceTarget,
  seq: number,
  block: ToolUseBlock,
  pending: boolean,
  now: number,
): boolean {
  const owner = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const frame: DeviceDelivery = {
    type: 'tool_use',
    seq,
    block: { type: 'tool_use', id: block.id, name: block.name, input: block.input as Record<string, JsonValue> },
    agent: {
      task_id: target.task_id,
      executor_id: target.executor_id,
      connection_id: target.connection_id,
      contracts: { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: target.contracts_hash },
    },
    ...(pending ? { pending: true as const } : {}),
  };
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct' || att.resume_pending) continue;
    if (att.connection_id !== target.connection_id) continue;
    if (att.agent?.ready !== true || att.agent.executor_id.toLowerCase() !== target.executor_id.toLowerCase()) continue;
    const sent = sendTo(ws, att, frame, 'live', owner, now);
    if (sent) new CallLedger(ctx.storage).markSent(block.id, now);
    return sent;
  }
  return false;
}

/** The contract of this build, read from the lock of the node 06 release. */
export function agentContract(): ContractId {
  return { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: (lock as { hash: string }).hash };
}

/** Node 06 I11: the agreement, and the binding the socket keeps. A mismatch keeps ordinary chat. */
export function bindingFor(gate: boolean, hello: AgentHello): { agreement: AgentAgreement | null; binding: AgentBinding | null } {
  const decision = decideAgentAgreement({ server: { buying_enabled: gate, contracts: agentContract() }, hello });
  if (decision.agreement === null) return { agreement: null, binding: null };
  return {
    agreement: decision.agreement,
    binding: { executor_id: normalizeUuid(hello.executor_id), contracts_hash: hello.contracts.hash, ready: decision.device_calls },
  };
}

const OPEN = 1;

/** A clone of the install (an iCloud restore) shares the executor ID. It never takes a task from a socket that is still open. */
function heldByOpenSocket(ctx: DurableObjectState, connection_id: string | null, mine: string): boolean {
  if (connection_id === null || connection_id === mine) return false;
  return ctx.getWebSockets().some((ws) => {
    const att = readAttachment(ws.deserializeAttachment());
    return ws.readyState === OPEN && att?.mode === 'direct' && att.connection_id === connection_id;
  });
}

export function rebindOnResume(ctx: DurableObjectState, att: DirectAttachment, task: TaskState | null, hooks: BuyingHooks): boolean {
  const agent = att.agent;
  if (agent?.ready !== true || task === null) return false;
  if (FINAL_TASK_STATUSES.includes(task.status) || task.executor === null) return false;
  if (normalizeUuid(task.executor.executor_id) !== agent.executor_id) return false;
  if (task.executor.connection_id === att.connection_id) return false;
  if (heldByOpenSocket(ctx, task.executor.connection_id, att.connection_id)) return false;
  const taskId = task.task_id;
  return new ChatStore(ctx.storage).transaction((tx) => hooks.rebindExecutor(tx, taskId, agent.executor_id, att.connection_id));
}

/**
 * Spec 10: after the resume barrier, an open device call goes again to its own executor, with
 * pending: true. The client cursor does not decide. A new executor ID never takes over.
 */
export function redispatchPending(ctx: DurableObjectState, att: DirectAttachment, hooks: BuyingHooks, now: number): number {
  const agent = att.agent;
  if (agent?.ready !== true) return 0;
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  let sent = 0;
  for (const call of ledger.listOpenDevice()) {
    if (call.dispatch_state !== 'issued' || call.guard_verdict !== 'allow' || call.task_id === null || call.executor_id === null) continue;
    if (normalizeUuid(call.executor_id) !== agent.executor_id) continue;
    const task = hooks.taskFacts(store, call.task_id);
    if (task === null || FINAL_TASK_STATUSES.includes(task.status)) continue;
    if (heldByOpenSocket(ctx, task.connection_id, att.connection_id)) continue;
    const taskId = call.task_id;
    const rebound = store.transaction((tx) => hooks.rebindExecutor(tx, taskId, agent.executor_id, att.connection_id));
    if (!rebound) continue;
    const input = store.findToolUseInput(call.assistant_seq, call.tool_use_id) ?? {};
    const target = { task_id: taskId, executor_id: agent.executor_id, connection_id: att.connection_id, contracts_hash: call.contracts_hash ?? task.contracts_hash };
    if (sendDeviceCall(ctx, target, call.assistant_seq, { type: 'tool_use', id: call.tool_use_id, name: call.tool_name, input: input as object }, call.sent_at !== null, now)) sent += 1;
  }
  return sent;
}

/** Spec 10: only the bound executor renews an eligible device wait. A Start wait never renews. */
export function heartbeat(
  ctx: DurableObjectState, att: DirectAttachment, task_id: string, hooks: BuyingHooks, now: number,
): { error: { code: 'task_not_running' | 'executor_mismatch'; message: string } | null; renewed: boolean } {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const task = hooks.taskFacts(store, task_id);
  if (task === null || FINAL_TASK_STATUSES.includes(task.status)) {
    return { error: { code: 'task_not_running', message: 'This task is not running.' }, renewed: false };
  }
  const agent = att.agent;
  if (agent?.ready !== true || task.executor_id === null || normalizeUuid(task.executor_id) !== agent.executor_id || task.connection_id !== att.connection_id) {
    return { error: { code: 'executor_mismatch', message: 'This phone does not run this task.' }, renewed: false };
  }
  let renewed = false;
  for (const call of ledger.listOpenDevice()) {
    if (call.task_id !== task.task_id) continue;
    const out = ctx.storage.transactionSync(() => store.renewWait(call.run_id, call.tool_use_id, now, DEVICE_WAIT_MS, HEARTBEAT_MIN_GAP_MS));
    if (out === 'renewed') renewed = true;
  }
  return { error: null, renewed };
}

/**
 * Node 10 calls this when its five-second cancel deadline passes with no conclusive outcome.
 * Stop wins: the run completes with no continuation, and the actions stay unknown.
 */
export function closeForCancelTimeout(store: TxChatStore, ledger: CallLedger, run_id: string, now: number, hooks: BuyingHooks): boolean {
  const run = store.getTurnRun(run_id);
  if (run?.status !== 'waiting_frontend_tool' || run.pending_tool_use_id === null) return false;
  const call = ledger.get(run.pending_tool_use_id);
  if (call === undefined || call.capability_kind !== 'device' || call.status !== 'open') return false;
  const result = synthesizeResult({
    tool_use_id: call.tool_use_id, tool_name: call.tool_name,
    call_input: store.findToolUseInput(call.assistant_seq, call.tool_use_id), cause: 'cancel_timeout', issued: true, now,
  });
  const out = closeCall(store, ledger, { tool_use_id: call.tool_use_id, outcome: { kind: 'synthetic', result }, result_turn_id: null, continuation: { kind: 'complete_run', run_id }, now });
  const closed = ledger.get(call.tool_use_id);
  if (out.closed && closed !== undefined) hooks.onCallClosed(store, closed, { kind: 'synthetic', cause: 'cancel_timeout' }, now);
  return out.closed;
}

/** Node 06 section 9.3: cancel_step goes to the bound executor only. */
export function sendCancelStep(ctx: DurableObjectState, call: LedgerCall, task: TaskFacts, now: number): boolean {
  if (task.executor_id === null || task.connection_id === null) return false;
  const owner = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const frame: CancelStepFrame = { type: 'cancel_step', task_id: task.task_id, tool_use_id: call.tool_use_id };
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct' || att.connection_id !== task.connection_id) continue;
    if (att.agent?.ready !== true || att.agent.executor_id !== normalizeUuid(task.executor_id)) continue;
    return sendTo(ws, att, frame, 'live', owner, now);
  }
  return false;
}
