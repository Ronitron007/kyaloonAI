import {
  CONTRACT_MAJOR,
  CONTRACT_NAME,
  TaskSettings,
  TaskSpec,
  canonicalJson,
  isEligibleTarget,
  normalizeUuid,
  type BuyingErrorFrame,
  type TaskStartGranted,
  type TaskStartRequest,
} from '../agent-contracts';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import type { TaskRow } from '../database/schemas/chat';
import type { AgentBinding, DirectAttachment } from '../direct/attachment';
import { sendTo } from '../direct/broadcast';
import { scheduleNextAlarm } from '../direct/scheduler';
import { boundedAwait } from '../llm/bounded';
import { sha256Tagged } from '../llm/hashing';
import { logEvent } from '../llm/log';
import { PROBE_TIMEOUT_MS, drainReleases } from './effects';
import type { BuyingHooks } from './hooks';
import { TaskStore } from './task-store';
import { holdsLock, type GrantRecord } from './transitions';

export type GrantErrorCode = 'task_busy' | 'request_conflict' | 'task_not_running' | 'executor_mismatch' | 'contract_mismatch' | 'invalid_frame';

export type GrantDecision =
  | { kind: 'grant'; grant: GrantRecord; expires_at: number }
  | { kind: 'replay'; granted: TaskStartGranted }
  | { kind: 'error'; code: GrantErrorCode };

export interface StartFacts {
  open: boolean;
  expires_at: number | null;
}

declare const READY: unique symbol;

export interface ReadySocket {
  readonly ws: WebSocket;
  readonly att: DirectAttachment;
  readonly agent: AgentBinding;
  readonly owner: string;
  readonly [READY]: true;
}

export function readySocket(ctx: DurableObjectState, ws: WebSocket, att: DirectAttachment): ReadySocket | null {
  const owner = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const agent = att.agent;
  if (owner !== att.user_id || agent?.ready !== true || att.resume_pending) return null;
  const socket: Omit<ReadySocket, typeof READY> = { ws, att, agent, owner };
  return socket as ReadySocket;
}

const COPY: Readonly<Record<GrantErrorCode, string>> = {
  task_busy: 'Another purchase task holds this account.',
  request_conflict: 'This request id holds other content.',
  task_not_running: 'This task cannot start now.',
  executor_mismatch: 'This phone does not run this task.',
  contract_mismatch: 'Update the app to use buying.',
  invalid_frame: 'The store or the settings are not allowed for this task.',
};

function error(code: GrantErrorCode): GrantDecision {
  return { kind: 'error', code };
}

function grantedFrame(row: TaskRow, expires_at: number, replayed: boolean): TaskStartGranted | null {
  const { grant_request_id, executor_id, connection_id, grant_target_id, settings_json } = row;
  if (grant_request_id === null || executor_id === null || connection_id === null || grant_target_id === null || settings_json === null) return null;
  return {
    type: 'task_start_granted',
    request_id: grant_request_id,
    task_id: row.task_id,
    tool_use_id: row.start_tool_use_id,
    executor_id,
    connection_id,
    contracts: { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: row.contracts_hash },
    target_id: grant_target_id,
    settings: TaskSettings.parse(JSON.parse(settings_json)),
    expires_at,
    replayed,
  };
}

export function decideGrant(row: TaskRow | undefined, start: StartFacts, req: TaskStartRequest, socket: ReadySocket, digest: string, now: number): GrantDecision {
  if (row === undefined || row.start_tool_use_id !== req.tool_use_id) return error('task_not_running');
  if (normalizeUuid(req.executor_id) !== normalizeUuid(socket.agent.executor_id)) return error('executor_mismatch');
  if (req.contracts.hash !== socket.agent.contracts_hash || req.contracts.hash !== row.contracts_hash) return error('contract_mismatch');
  const open = row.status === 'created' && start.open && start.expires_at !== null && start.expires_at > now;
  if (row.grant_request_id !== null) {
    if (row.grant_request_id !== normalizeUuid(req.request_id)) return error('task_busy');
    if (row.grant_digest !== digest) return error('request_conflict');
    const granted = open && start.expires_at !== null ? grantedFrame(row, start.expires_at, true) : null;
    return granted === null ? error('task_not_running') : { kind: 'replay', granted };
  }
  if (!open || start.expires_at === null) return error('task_not_running');
  const spec = TaskSpec.parse(JSON.parse(row.spec_json));
  const target = spec.targets.find((candidate) => candidate.targetId === req.target_id);
  if (target === undefined || !isEligibleTarget(target) || req.settings.max_total_inr > spec.caps.max_total_inr) return error('invalid_frame');
  return {
    kind: 'grant',
    expires_at: start.expires_at,
    grant: {
      request_id: normalizeUuid(req.request_id), digest, target_id: req.target_id,
      executor_id: normalizeUuid(socket.agent.executor_id), connection_id: socket.att.connection_id, settings: req.settings,
    },
  };
}

function startFacts(store: ChatStore, ledger: CallLedger, row: TaskRow | undefined): StartFacts {
  const call = row === undefined ? undefined : ledger.get(row.start_tool_use_id);
  if (call === undefined || call.status !== 'open') return { open: false, expires_at: null };
  const run = store.getTurnRun(call.run_id);
  return { open: run?.pending_tool_use_id === call.tool_use_id, expires_at: run?.expires_at ?? null };
}

async function reserve(env: Env, att: DirectAttachment, req: TaskStartRequest): Promise<boolean> {
  const call = env.USER_DO.get(env.USER_DO.idFromName(att.user_id))
    .reserveTask({ task_id: req.task_id, chat_id: att.chat_id, request_id: normalizeUuid(req.request_id) })
    .then((result) => result.kind === 'reserved', () => false);
  const out = await boundedAwait(call, { timeoutMs: PROBE_TIMEOUT_MS });
  return out.kind === 'value' && out.value;
}

function errorFrame(code: GrantErrorCode, req: TaskStartRequest, row: TaskRow | undefined): BuyingErrorFrame {
  const owned = row !== undefined && row.start_tool_use_id === req.tool_use_id;
  return {
    type: 'error', code, message: COPY[code], request_id: normalizeUuid(req.request_id),
    ...(owned ? { task_id: row.task_id, tool_use_id: row.start_tool_use_id } : {}),
  };
}

/**
 * A resume during the reserve await finds no executor to rebind, so the grant names the old connection.
 * The replay moves the task to the asking connection of the same executor, and names it.
 */
function rebindReplay(
  ctx: DurableObjectState, tasks: TaskStore, decide: () => { row: TaskRow | undefined; decision: GrantDecision }, socket: ReadySocket,
): { row: TaskRow | undefined; decision: GrantDecision } {
  return ctx.storage.transactionSync(() => {
    const again = decide();
    if (again.decision.kind !== 'replay' || again.row === undefined || again.row.connection_id === socket.att.connection_id) return again;
    if (!tasks.bindConnection(again.row.task_id, normalizeUuid(socket.agent.executor_id), socket.att.connection_id)) return again;
    return decide();
  });
}

/** Arms the alarm on every outcome: a grant sends task_state, and a compensation can arm a release again. */
export async function handleTaskStart(ctx: DurableObjectState, env: Env, socket: ReadySocket, req: TaskStartRequest, hooks: BuyingHooks): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const ledger = new CallLedger(ctx.storage);
  const tasks = new TaskStore(ctx.storage);
  const { ws, att, owner } = socket;
  const digest = await sha256Tagged(canonicalJson(req));
  await drainReleases(ctx, env, Date.now());
  const decide = (): { row: TaskRow | undefined; decision: GrantDecision } => {
    const row = tasks.get(req.task_id);
    return { row, decision: decideGrant(row, startFacts(store, ledger, row), req, socket, digest, Date.now()) };
  };
  const first = decide();
  const reserved = first.decision.kind === 'grant' && await reserve(env, att, req);
  const final = first.decision.kind === 'replay' ? rebindReplay(ctx, tasks, decide, socket) : first.decision.kind !== 'grant' ? first : ctx.storage.transactionSync(() => {
    const again = decide();
    const decision = reserved ? again.decision : error('task_busy');
    if (decision.kind === 'grant' && again.row !== undefined) {
      tasks.apply(again.row.task_id, { type: 'grant', grant: decision.grant }, Date.now());
      ledger.setGrant(again.row.start_tool_use_id, decision.grant.request_id, decision.grant.executor_id);
    } else if (reserved && again.row !== undefined && !holdsLock(again.row.status)) {
      tasks.rearmFinishedRelease(again.row.task_id, Date.now());
    }
    return again.row === undefined ? again : { row: tasks.get(again.row.task_id), decision };
  });
  const { row, decision } = final;
  const now = Date.now();
  logEvent('task_start', { chat_id: att.chat_id, task_id: row?.task_id ?? null, outcome: decision.kind === 'error' ? decision.code : decision.kind });
  if (decision.kind === 'error') sendTo(ws, att, errorFrame(decision.code, req, row), 'control', owner, now);
  else if (decision.kind === 'replay') sendTo(ws, att, decision.granted, 'control', owner, now);
  else {
    const granted = row === undefined ? null : grantedFrame(row, decision.expires_at, false);
    if (granted !== null) sendTo(ws, att, granted, 'control', owner, now);
  }
  await scheduleNextAlarm(ctx, hooks);
}
