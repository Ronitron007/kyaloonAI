// Node 14 Q1: the only SQL against buying_tasks. A status change is a CAS on `revision`.
// Every method is synchronous. Callers run it inside a ChatDO transaction or a handler.
import { and, asc, desc, eq, gt, isNotNull, lt, lte, notInArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  BuyingClientToolName,
  CONTRACT_MAJOR,
  FINAL_TASK_STATUSES,
  CONTRACT_NAME,
  TaskState,
  type TaskSpec,
  validateTaskState,
} from '../agent-contracts';
import { buyingTasks, toolCalls, turnRuns, type TaskRow } from '../database/schemas/chat';
import { logEvent } from '../llm/log';
import type { TokenUsage } from './hooks';
import { holdsLock, isFinalTaskStatus, transition, type TaskEvent } from './transitions';

export interface NewTask {
  task_id: string;
  chat_id: string;
  user_id: string;
  contracts_hash: string;
  spec: TaskSpec;
  source_tool_use_id: string;
  start_tool_use_id: string;
}

type DurableDb = ReturnType<typeof drizzle>;

/** The predicate of the partial unique index `buying_tasks_live_chat_unique`. */
const LIVE = notInArray(buyingTasks.status, [...FINAL_TASK_STATUSES]);

export class TaskStore {
  private readonly db: DurableDb;

  constructor(storage: DurableObjectStorage) {
    this.db = drizzle(storage);
  }

  get(task_id: string): TaskRow | undefined {
    return this.db.select().from(buyingTasks).where(eq(buyingTasks.task_id, task_id)).limit(1).all()[0];
  }

  /** The task that a run drives. It stays findable after the task goes final, for the closing steps. */
  forRun(run_id: string): TaskRow | undefined {
    return this.db.select().from(buyingTasks).where(eq(buyingTasks.active_run_id, run_id)).limit(1).all()[0];
  }

  /** The one task of this chat that holds the UserDO reservation, if any. */
  holdingLock(): TaskRow | undefined {
    return this.live().find((row) => holdsLock(row.status));
  }

  /** The partial unique index allows one live task per chat, lock-holding or not. */
  hasLiveTask(): boolean {
    return this.live().length > 0;
  }

  /** The newest task of the chat. */
  latest(): TaskRow | undefined {
    return this.db.select().from(buyingTasks).orderBy(desc(buyingTasks.created_at), desc(sql`rowid`)).limit(1).all()[0];
  }

  /** The partial unique index refuses a second live task in the chat, so a race throws and rolls back. */
  create(task: NewTask, now: number): TaskRow {
    const row: TaskRow = {
      task_id: task.task_id, chat_id: task.chat_id, user_id: task.user_id, contracts_hash: task.contracts_hash,
      status: 'created', failure_code: null, revision: 1, spec_json: JSON.stringify(task.spec), settings_json: null,
      source_tool_use_id: task.source_tool_use_id, start_tool_use_id: task.start_tool_use_id, active_run_id: null,
      grant_request_id: null, grant_digest: null, grant_target_id: null, executor_id: null, connection_id: null,
      running_since: null, step_count: 0, closing_steps: 0, input_tokens: 0, output_tokens: 0, cost_micro_usd: 0,
      reserved_micro_usd: 0, release_state: 'none', release_attempts: 0, release_next_at: null, announced_revision: 0,
      created_at: now, updated_at: now, finished_at: null, deadline_at: null,
    };
    this.db.insert(buyingTasks).values(row).run();
    return row;
  }

  /**
   * Applies one event. An illegal event or a stale revision changes nothing and returns null. It never
   * throws, because the caller can be inside a closing transaction.
   */
  apply(task_id: string, event: TaskEvent, now: number, expected_revision?: number): TaskRow | null {
    const row = this.get(task_id);
    const next = row === undefined ? null : transition(row, event, now);
    if (row === undefined || next === null) {
      logEvent('task_transition_refused', { task_id, status: row?.status ?? null, reason: event.type });
      return null;
    }
    const { task_id: _key, ...fields } = next;
    const written = this.db.update(buyingTasks).set(fields)
      .where(and(eq(buyingTasks.task_id, task_id), eq(buyingTasks.revision, expected_revision ?? row.revision)))
      .returning({ id: buyingTasks.task_id }).all().length === 1;
    if (!written) {
      logEvent('task_transition_refused', { task_id, status: row.status, reason: 'stale_revision' });
      return null;
    }
    return next;
  }

  /** Spec 10: a new connection of the bound executor takes over the task. Another executor never does. */
  bindConnection(task_id: string, executor_id: string, connection_id: string): boolean {
    return this.db.update(buyingTasks).set({ connection_id })
      .where(and(eq(buyingTasks.task_id, task_id), eq(buyingTasks.executor_id, executor_id)))
      .returning({ id: buyingTasks.task_id }).all().length === 1;
  }

  /** Charges an admitted step at its reserve. A crash before the settle leaves the reserve charged. */
  admitStep(task_id: string, kind: 'step' | 'closing', reserve_micro_usd: number, now: number): void {
    this.db.update(buyingTasks).set({
      ...(kind === 'step' ? { step_count: sql`${buyingTasks.step_count} + 1`, revision: sql`${buyingTasks.revision} + 1` } : { closing_steps: sql`${buyingTasks.closing_steps} + 1` }),
      cost_micro_usd: sql`${buyingTasks.cost_micro_usd} + ${reserve_micro_usd}`,
      reserved_micro_usd: sql`${buyingTasks.reserved_micro_usd} + ${reserve_micro_usd}`,
      updated_at: now,
    }).where(eq(buyingTasks.task_id, task_id)).run();
  }

  /** Replaces the reserve of one step with its real cost. */
  settleStep(task_id: string, reserve_micro_usd: number, actual: TokenUsage, actual_micro_usd: number, now: number): void {
    this.db.update(buyingTasks).set({
      cost_micro_usd: sql`${buyingTasks.cost_micro_usd} + ${actual_micro_usd - reserve_micro_usd}`,
      reserved_micro_usd: sql`${buyingTasks.reserved_micro_usd} - ${reserve_micro_usd}`,
      input_tokens: sql`${buyingTasks.input_tokens} + ${actual.input}`,
      output_tokens: sql`${buyingTasks.output_tokens} + ${actual.output}`,
      updated_at: now,
    }).where(eq(buyingTasks.task_id, task_id)).run();
  }

  /**
   * The grant compensation: a reservation taken for a task that no longer holds the lock goes back
   * again, even when its first release already ran.
   */
  armRelease(task_id: string, now: number): void {
    this.db.update(buyingTasks).set({ release_state: 'pending', release_attempts: 0, release_next_at: now })
      .where(and(eq(buyingTasks.task_id, task_id), eq(buyingTasks.release_state, 'done'))).run();
  }

  dueReleases(now: number): TaskRow[] {
    return this.db.select().from(buyingTasks)
      .where(and(eq(buyingTasks.release_state, 'pending'), lte(buyingTasks.release_next_at, now)))
      .all();
  }

  pendingReleases(): TaskRow[] {
    return this.db.select().from(buyingTasks).where(eq(buyingTasks.release_state, 'pending')).all();
  }

  /** The tasks whose newest revision no phone has had yet. */
  unannounced(): TaskRow[] {
    return this.db.select().from(buyingTasks).where(gt(buyingTasks.revision, buyingTasks.announced_revision)).all();
  }

  markAnnounced(task_id: string, revision: number): void {
    this.db.update(buyingTasks).set({ announced_revision: revision })
      .where(and(eq(buyingTasks.task_id, task_id), lt(buyingTasks.announced_revision, revision))).run();
  }

  /** Claims one release attempt, so a parallel wake skips it. False when another wake claimed it. */
  claimRelease(task_id: string, attempts: number, until: number): boolean {
    return this.db.update(buyingTasks).set({ release_next_at: until })
      .where(and(eq(buyingTasks.task_id, task_id), eq(buyingTasks.release_state, 'pending'), eq(buyingTasks.release_attempts, attempts)))
      .returning({ id: buyingTasks.task_id }).all().length === 1;
  }

  settleRelease(task_id: string, ok: boolean, next_at: number): void {
    const fields = ok
      ? { release_state: 'done' as const, release_next_at: null }
      : { release_attempts: sql`${buyingTasks.release_attempts} + 1`, release_next_at: next_at };
    this.db.update(buyingTasks).set(fields).where(and(eq(buyingTasks.task_id, task_id), eq(buyingTasks.release_state, 'pending'))).run();
  }

  /** N14-D47: the live tasks whose wall-clock deadline has passed. */
  pastDeadline(now: number): TaskRow[] {
    return this.db.select().from(buyingTasks).where(and(LIVE, lte(buyingTasks.deadline_at, now))).all();
  }

  /** The deadlines of the live tasks that have one. */
  liveDeadlines(): number[] {
    return this.db.select({ at: buyingTasks.deadline_at }).from(buyingTasks).where(and(LIVE, isNotNull(buyingTasks.deadline_at))).all()
      .flatMap((row) => (row.at === null ? [] : [row.at]));
  }

  private live(): TaskRow[] {
    return this.db.select().from(buyingTasks).where(LIVE).all();
  }
}

const BUYING_CLIENT_TOOLS: ReadonlySet<string> = new Set(BuyingClientToolName.options);

/** The run deadline of an open call, which is the fixed or renewed expiry of its wait. */
function openCallDeadline(db: DurableDb, run_id: string): number | null {
  return db.select({ expires_at: turnRuns.expires_at }).from(turnRuns).where(eq(turnRuns.turn_id, run_id)).limit(1).all()[0]?.expires_at ?? null;
}

function pendingOf(db: DurableDb, row: TaskRow): TaskState['pending'] {
  if (isFinalTaskStatus(row.status)) return null;
  const open = db.select().from(toolCalls)
    .where(and(eq(toolCalls.task_id, row.task_id), eq(toolCalls.status, 'open')))
    .orderBy(asc(toolCalls.assistant_seq), asc(toolCalls.tool_index))
    .all()
    .find((call) => BUYING_CLIENT_TOOLS.has(call.tool_name));
  if (open === undefined) return null;
  const name = BuyingClientToolName.parse(open.tool_name);
  const expires_at = openCallDeadline(db, open.run_id);
  if (expires_at === null) return null;
  return { tool_use_id: open.tool_use_id, name, phase: name === 'start_purchase_task' ? 'start' : 'device', expires_at };
}

function startGrantOf(db: DurableDb, row: TaskRow, pending: TaskState['pending']): TaskState['start_grant'] {
  if (row.status !== 'created' || row.grant_request_id === null || row.grant_target_id === null) return undefined;
  if (pending === null || pending.phase !== 'start') return undefined;
  return { request_id: row.grant_request_id, target_id: row.grant_target_id, expires_at: pending.expires_at };
}

/**
 * The snapshot of the newest task of the chat, or null. `pending` comes from the open ledger call of
 * the task and the deadline of its run, so no stored copy can drift. A snapshot that fails I09 never
 * leaves the store.
 */
export function currentTaskState(storage: DurableObjectStorage): TaskState | null {
  const db = drizzle(storage);
  const row = new TaskStore(storage).latest();
  if (row === undefined) return null;
  const pending = pendingOf(db, row);
  const start_grant = startGrantOf(db, row, pending);
  const candidate = {
    task_id: row.task_id,
    revision: row.revision,
    contracts: { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: row.contracts_hash },
    status: row.status,
    spec: JSON.parse(row.spec_json) as unknown,
    settings: row.settings_json === null ? null : JSON.parse(row.settings_json) as unknown,
    step_count: row.step_count,
    active_run_id: row.active_run_id,
    executor: row.executor_id === null ? null : { executor_id: row.executor_id, connection_id: row.connection_id },
    pending,
    ...(row.status === 'failed' && row.failure_code !== null ? { failure_code: row.failure_code } : {}),
    ...(start_grant === undefined ? {} : { start_grant }),
  };
  const parsed = TaskState.safeParse(candidate);
  if (!parsed.success || validateTaskState(parsed.data).length > 0) {
    logEvent('task_state_invalid', { task_id: row.task_id, status: row.status });
    return null;
  }
  return parsed.data;
}
