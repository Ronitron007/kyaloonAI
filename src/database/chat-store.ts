import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  chatIndexSync,
  chatMeta,
  messages,
  turnRuns,
  type ChatIndexSyncRow,
  type ChatMeta,
  type Message,
  type TurnRun,
} from './schemas/chat';
import type { ContentBlock } from '../wire/frames';
import type { CallLedger } from './call-ledger';
import { isHumanInputTool } from '../llm/tool_specs';

type DurableDb = ReturnType<typeof drizzle>;
export const RUN_LEASE_MS = 5 * 60 * 1000;
/** A row from before migration 6 has no lease. Its lease ends this long after updated_at. */
export const STALE_RUNNING_MS = RUN_LEASE_MS;
export const MAX_CONSECUTIVE_FAILURES = 3;

export type FailureVerdict = 'retry' | 'failed' | 'stale' | 'stopped';
export type WaitKind = 'human' | 'device' | 'legacy_human' | 'legacy_data' | 'legacy_unknown';

const RUN_COLUMNS = `turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, last_error,
  created_at, started_at, updated_at, expires_at, last_heartbeat_at, failure_count, lease_generation, lease_expires_at,
  failure_recorded_generation, model_steps, cancel_requested_at, cancel_deadline_at`;
const LEASE_END = `COALESCE(lease_expires_at, updated_at + ${STALE_RUNNING_MS})`;
/** A flagged run's lease ends at the earlier of the normal lease and cancel_deadline_at. */
const EFFECTIVE_LEASE_END =
  `CASE WHEN (cancel_requested_at IS NOT NULL OR cancel_deadline_at IS NOT NULL) AND cancel_deadline_at IS NOT NULL THEN MIN(${LEASE_END}, cancel_deadline_at) ELSE ${LEASE_END} END`;

export type TurnRunStatus = TurnRun['status'];

export interface InsertUserMessageInput {
  turn_id: string;
  content_json: string;
  created_at: number;
}

export interface InsertMessageInput {
  seq: number;
  role: 'user' | 'assistant';
  content_json: string;
  created_at: number;
  turn_id?: string | null;
}

export interface CloneMessage {
  seq: number;
  role: 'user' | 'assistant';
  content_json: string;
  created_at: number;
  turn_id: string | null;
}

export interface CloneSnapshot {
  chat_id: string;
  owner_user_id: string;
  state_json: string;
  created_at: number;
  last_msg_at: number;
  messages: CloneMessage[];
}

export interface LoadCloneInput {
  chat_id: string;
  owner_user_id: string;
  state_json: string;
  created_at: number;
  last_msg_at: number;
  messages: CloneMessage[];
}

declare const IN_TRANSACTION: unique symbol;

/** A store that `ChatStore.transaction` handed out, so the code that holds it runs inside transactionSync. */
export type TxChatStore = ChatStore & { readonly [IN_TRANSACTION]: true };

/** transactionSync commits when the callback returns, so a callback that returns a promise does not type-check. */
type SyncResult<T> = T & ([T] extends [PromiseLike<unknown>] ? never : unknown);

export class ChatStore {
  private readonly storage: DurableObjectStorage;
  private readonly db: DurableDb;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.db = drizzle(storage);
  }

  transaction<T>(fn: (tx: TxChatStore) => SyncResult<T>): T {
    const store: ChatStore = this;
    return this.storage.transactionSync(() => fn(store as TxChatStore));
  }

  initChatMeta(chat_id: string, owner_user_id: string, now: number): void {
    this.db
      .insert(chatMeta)
      .values({
        id: 1,
        chat_id,
        owner_user_id,
        created_at: now,
        last_msg_at: now,
      })
      .onConflictDoNothing({ target: chatMeta.id })
      .run();
  }

  getMeta(): ChatMeta | undefined {
    return this.db.select().from(chatMeta).where(eq(chatMeta.id, 1)).limit(1).all()[0];
  }

  getCloneSnapshot(): CloneSnapshot | undefined {
    const meta = this.getMeta();
    if (meta === undefined) return undefined;

    const rows = this.db
      .select({
        seq: messages.seq,
        role: messages.role,
        content_json: messages.content_json,
        created_at: messages.created_at,
        turn_id: messages.turn_id,
      })
      .from(messages)
      .where(sql`${messages.content_json} != '[]'`)
      .orderBy(messages.seq)
      .all();

    return {
      chat_id: meta.chat_id,
      owner_user_id: meta.owner_user_id,
      state_json: meta.state_json,
      created_at: meta.created_at,
      last_msg_at: meta.last_msg_at,
      messages: rows,
    };
  }

  loadFromClone(input: LoadCloneInput): boolean {
    if (this.getMeta() !== undefined) return false;

    this.db
      .insert(chatMeta)
      .values({
        id: 1,
        chat_id: input.chat_id,
        owner_user_id: input.owner_user_id,
        state_json: input.state_json,
        created_at: input.created_at,
        last_msg_at: input.last_msg_at,
      })
      .run();

    for (const message of input.messages) {
      this.insertMessage(message);
    }

    return true;
  }

  updateLastMessageAt(last_msg_at: number): void {
    this.db
      .update(chatMeta)
      .set({ last_msg_at })
      .where(eq(chatMeta.id, 1))
      .run();
  }

  getStateJson(): string | undefined {
    return this.db
      .select({ state_json: chatMeta.state_json })
      .from(chatMeta)
      .where(eq(chatMeta.id, 1))
      .limit(1)
      .all()[0]?.state_json;
  }

  listMessages(): Message[] {
    return this.db
      .select()
      .from(messages)
      .where(sql`${messages.content_json} != '[]'`)
      .orderBy(messages.seq)
      .all();
  }

  getTriggerRow(turn_id: string): Pick<Message, 'seq' | 'role' | 'content_json'> | undefined {
    return this.db
      .select({
        seq: messages.seq,
        role: messages.role,
        content_json: messages.content_json,
      })
      .from(messages)
      .where(eq(messages.turn_id, turn_id))
      .limit(1)
      .all()[0];
  }

  /**
   * Spec 1 section 8: the trigger row of the oldest unfinished turn. A turn that waits for a tool
   * also counts, because its rows can still change. The stable resume_seq is this seq minus one.
   */
  firstUnfinishedTriggerSeq(): number | undefined {
    const row = this.storage.sql.exec<{ seq: number | null }>(
      `SELECT MIN(m.seq) AS seq
       FROM turn_runs r
       JOIN messages m ON m.turn_id = r.turn_id
       WHERE r.status IN ('pending', 'running', 'waiting_frontend_tool')`,
    ).toArray()[0];
    return row === undefined || row.seq === null ? undefined : Number(row.seq);
  }

  replayAfter(last_seq: number): Array<Pick<Message, 'seq' | 'role' | 'content_json'>> {
    return this.db
      .select({
        seq: messages.seq,
        role: messages.role,
        content_json: messages.content_json,
      })
      .from(messages)
      .where(and(gt(messages.seq, last_seq), sql`${messages.content_json} != '[]'`))
      .orderBy(messages.seq)
      .all();
  }

  getMessageByTurnId(turn_id: string): Array<Pick<Message, 'seq' | 'content_json'>> {
    return this.db
      .select({
        seq: messages.seq,
        content_json: messages.content_json,
      })
      .from(messages)
      .where(eq(messages.turn_id, turn_id))
      .all();
  }

  insertUserMessage(input: InsertUserMessageInput): Array<Pick<Message, 'seq' | 'content_json'>> {
    return this.db
      .insert(messages)
      .values({
        seq: this.nextSeqExpression(),
        role: 'user',
        content_json: input.content_json,
        created_at: input.created_at,
        turn_id: input.turn_id,
      })
      .onConflictDoNothing({ target: messages.turn_id })
      .returning({
        seq: messages.seq,
        content_json: messages.content_json,
      })
      .all();
  }

  insertMessage(input: InsertMessageInput): void {
    this.db
      .insert(messages)
      .values({
        seq: input.seq,
        role: input.role,
        content_json: input.content_json,
        created_at: input.created_at,
        turn_id: input.turn_id ?? null,
      })
      .run();
  }

  reserveAssistantRow(now: number): Pick<Message, 'seq'> {
    const inserted = this.db
      .insert(messages)
      .values({
        seq: this.nextSeqExpression(),
        role: 'assistant',
        content_json: '[]',
        created_at: now,
        turn_id: null,
      })
      .returning({ seq: messages.seq })
      .all();
    return { seq: inserted[0]!.seq };
  }

  fillAssistantContent(seq: number, content_json: string): void {
    this.updateMessageContentBySeq(seq, content_json);
  }

  /** Stop-chat: fill a reserved assistant row once. A row that already has content stays as it is. */
  writePartialAssistant(seq: number, content_json: string): boolean {
    return this.db
      .update(messages)
      .set({ content_json })
      .where(and(eq(messages.seq, seq), eq(messages.content_json, '[]')))
      .returning({ seq: messages.seq })
      .all().length === 1;
  }

  updateMessageContentBySeq(seq: number, content_json: string): void {
    this.db
      .update(messages)
      .set({ content_json })
      .where(eq(messages.seq, seq))
      .run();
  }

  maxSeq(): number {
    return this.maxReplayableSeq();
  }

  maxAllocatedSeq(): number {
    const row = this.db
      .select({
        seq: sql<number>`COALESCE(MAX(${messages.seq}), 0)`.as('seq'),
      })
      .from(messages)
      .all()[0];
    return Number(row?.seq ?? 0);
  }

  maxReplayableSeq(): number {
    const row = this.db
      .select({
        seq: sql<number>`COALESCE(MAX(${messages.seq}), 0)`.as('seq'),
      })
      .from(messages)
      .where(sql`${messages.content_json} != '[]'`)
      .all()[0];
    return Number(row?.seq ?? 0);
  }

  nextSeq(): number {
    const row = this.db
      .select({
        seq: sql<number>`COALESCE(MAX(${messages.seq}), 0) + 1`.as('seq'),
      })
      .from(messages)
      .all()[0];
    return Number(row?.seq ?? 1);
  }

  private nextSeqExpression() {
    return sql<number>`COALESCE((SELECT MAX(${messages.seq}) FROM ${messages}), 0) + 1`;
  }

  createPendingTurnRun(input: {
    turn_id: string;
    user_id: string;
    chat_id: string;
    now: number;
  }): boolean {
    const inserted = this.db
      .insert(turnRuns)
      .values({
        turn_id: input.turn_id,
        user_id: input.user_id,
        chat_id: input.chat_id,
        status: 'pending',
        // Vestigial NOT NULL column; ThinkingStrategy machinery removed (Kimi
        // reasoning is a binary env flag now). Drop the column in a later migration.
        thinking_strategy: 'none',
        pending_tool_use_id: null,
        attempt_count: 0,
        last_error: null,
        created_at: input.now,
        started_at: null,
        updated_at: input.now,
      })
      .onConflictDoNothing({ target: turnRuns.turn_id })
      .returning({ turn_id: turnRuns.turn_id })
      .all();
    return inserted.length > 0;
  }

  getTurnRun(turn_id: string): TurnRun | undefined {
    return this.db
      .select()
      .from(turnRuns)
      .where(eq(turnRuns.turn_id, turn_id))
      .limit(1)
      .all()[0];
  }

  /** The turn_id of a run that is 'pending' or 'running', if any (one live run per chat). */
  liveRunId(): string | undefined {
    return this.db
      .select({ turn_id: turnRuns.turn_id })
      .from(turnRuns)
      .where(inArray(turnRuns.status, ['pending', 'running']))
      .limit(1)
      .all()[0]?.turn_id;
  }

  hasPendingTurnRuns(): boolean {
    return this.db
      .select({ turn_id: turnRuns.turn_id })
      .from(turnRuns)
      .where(eq(turnRuns.status, 'pending'))
      .limit(1)
      .all().length > 0;
  }

  findToolUseName(tool_use_id: string): string | undefined {
    const rows = this.db
      .select({ content_json: messages.content_json })
      .from(messages)
      .orderBy(messages.seq)
      .all();

    for (const row of rows) {
      const parsed = JSON.parse(row.content_json) as ContentBlock[];
      for (const block of parsed) {
        if (block.type === 'tool_use' && block.id === tool_use_id) {
          return block.name;
        }
      }
    }

    return undefined;
  }

  /**
   * Spec 4.2 and 9.2: the claim is one statement. It takes the oldest pending run only when no
   * run executes or waits, adds one to the generation and starts a new lease.
   * A pending run with cancel_requested_at set is not claimable.
   */
  claimNextRunnable(now: number): TurnRun | undefined {
    return this.storage.sql.exec<TurnRun>(
      `UPDATE turn_runs
       SET status = 'running', started_at = ?, updated_at = ?, attempt_count = attempt_count + 1, last_error = NULL,
           lease_generation = lease_generation + 1, lease_expires_at = ?
       WHERE turn_id = (SELECT turn_id FROM turn_runs WHERE status = 'pending' AND cancel_requested_at IS NULL ORDER BY created_at ASC, turn_id ASC LIMIT 1)
         AND status = 'pending'
         AND cancel_requested_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM turn_runs WHERE status IN ('running', 'waiting_frontend_tool'))
       RETURNING ${RUN_COLUMNS}`,
      now, now, now + RUN_LEASE_MS,
    ).toArray()[0];
  }

  /** The persisted cancel stamp, or null when the run is missing or not flagged. */
  cancellation(turn_id: string): number | null {
    return this.getTurnRun(turn_id)?.cancel_requested_at ?? null;
  }

  /** First write wins. A run that is not running, or already flagged, is left unchanged. */
  requestCancel(turn_id: string, now: number, deadlineMs: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET cancel_requested_at = ?, cancel_deadline_at = ?
       WHERE turn_id = ? AND status = 'running' AND cancel_requested_at IS NULL
       RETURNING turn_id`,
      now, now + deadlineMs, turn_id,
    ).toArray().length === 1;
  }

  /** Spec R-S13: records the stop on a run that a Stop already ended (a closed human wait). */
  markCancelRequested(turn_id: string, now: number): void {
    this.storage.sql.exec('UPDATE turn_runs SET cancel_requested_at = ? WHERE turn_id = ? AND cancel_requested_at IS NULL', now, turn_id);
  }

  isLeaseCurrent(turn_id: string, generation: number): boolean {
    return this.storage.sql.exec(
      `SELECT 1 FROM turn_runs WHERE turn_id = ? AND status = 'running' AND lease_generation = ?`, turn_id, generation,
    ).toArray().length === 1;
  }

  /** Renew at a durable phase boundary, before external work. */
  renewLease(turn_id: string, generation: number, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs SET lease_expires_at = ?, updated_at = ?
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ? RETURNING turn_id`,
      now + RUN_LEASE_MS, now, turn_id, generation,
    ).toArray().length === 1;
  }

  /** Persist the step before the model call, so a restart cannot reset the budget. */
  bumpModelSteps(turn_id: string, generation: number): number | undefined {
    const row = this.storage.sql.exec<{ model_steps: number }>(
      `UPDATE turn_runs SET model_steps = model_steps + 1
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ? RETURNING model_steps`,
      turn_id, generation,
    ).toArray()[0];
    return row === undefined ? undefined : Number(row.model_steps);
  }

  /** A flagged running lease ends completed. The cancel stamp stays. */
  finishStopped(turn_id: string, generation: number, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = 'completed', last_error = 'stopped', pending_tool_use_id = NULL, expires_at = NULL,
           lease_expires_at = NULL, updated_at = ?
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ? AND cancel_requested_at IS NOT NULL
       RETURNING turn_id`,
      now, turn_id, generation,
    ).toArray().length === 1;
  }

  /** A pending run ends completed and stopped, and is stamped so a later claim skips it. */
  stopPending(turn_id: string, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = 'completed', last_error = 'stopped', cancel_requested_at = ?, updated_at = ?
       WHERE turn_id = ? AND status = 'pending'
       RETURNING turn_id`,
      now, now, turn_id,
    ).toArray().length === 1;
  }

  finishRun(turn_id: string, generation: number, status: 'completed' | 'failed', error: string | null, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = ?, last_error = ?, pending_tool_use_id = NULL, expires_at = NULL, lease_expires_at = NULL,
           failure_count = CASE WHEN ? = 'completed' THEN 0 ELSE failure_count END, updated_at = ?
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ? RETURNING turn_id`,
      status, error, status, now, turn_id, generation,
    ).toArray().length === 1;
  }

  /** Spec 9.4: a valid wait is a successful segment, so the failure count resets. */
  enterWait(turn_id: string, generation: number, tool_use_id: string, expires_at: number, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = 'waiting_frontend_tool', pending_tool_use_id = ?, expires_at = ?, last_heartbeat_at = NULL,
           lease_expires_at = NULL, failure_count = 0, updated_at = ?
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ? RETURNING turn_id`,
      tool_use_id, expires_at, now, turn_id, generation,
    ).toArray().length === 1;
  }

  /** The waiting run of one call goes back to the queue (device), completes, or fails. */
  leaveWait(turn_id: string, tool_use_id: string, next: 'pending' | 'completed' | 'failed', error: string | null, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = ?, pending_tool_use_id = NULL, expires_at = NULL, last_heartbeat_at = NULL, last_error = ?,
           failure_count = CASE WHEN ? = 'pending' THEN 0 ELSE failure_count END,
           started_at = CASE WHEN ? = 'pending' THEN NULL ELSE started_at END, updated_at = ?
       WHERE turn_id = ? AND status = 'waiting_frontend_tool' AND pending_tool_use_id = ? RETURNING turn_id`,
      next, error, next, next, now, turn_id, tool_use_id,
    ).toArray().length === 1;
  }

  /** A waiting run that recovery cannot keep (spec 14). */
  failWaitingRun(turn_id: string, error: string, now: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs SET status = 'failed', last_error = ?, pending_tool_use_id = NULL, expires_at = NULL, updated_at = ?
       WHERE turn_id = ? AND status = 'waiting_frontend_tool' RETURNING turn_id`,
      error, now, turn_id,
    ).toArray().length === 1;
  }

  /**
   * Spec 9.4: one failed generation counts once. Under the limit the run goes back to the queue.
   * A flagged run ends completed and stopped, and the failure count stays.
   * Call inside the transaction that also repairs the open calls of the run.
   */
  recordFailure(turn_id: string, generation: number, code: string, now: number): FailureVerdict {
    const run = this.getTurnRun(turn_id);
    if (run === undefined || run.status !== 'running' || run.lease_generation !== generation) return 'stale';
    if (run.cancel_requested_at !== null) return this.finishStopped(turn_id, generation, now) ? 'stopped' : 'stale';
    // A row from before migration 6 has generation 0. The status check above stops a second count for it.
    if (generation > 0 && run.failure_recorded_generation >= generation) return 'stale';
    const count = run.failure_count + 1;
    const failed = count >= MAX_CONSECUTIVE_FAILURES;
    this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = ?, failure_count = ?, failure_recorded_generation = ?, last_error = ?, lease_expires_at = NULL,
           started_at = CASE WHEN ? = 'pending' THEN NULL ELSE started_at END, updated_at = ?
       WHERE turn_id = ? AND status = 'running' AND lease_generation = ?`,
      failed ? 'failed' : 'pending', count, generation, code, failed ? 'failed' : 'pending', now, turn_id, generation,
    );
    return failed ? 'failed' : 'retry';
  }

  /** Spec 10: max(existing, now + extendMs), at most one persisted renewal in minGapMs. */
  renewWait(turn_id: string, tool_use_id: string, now: number, extendMs: number, minGapMs: number): 'renewed' | 'throttled' | 'not_waiting' {
    const run = this.getTurnRun(turn_id);
    if (run === undefined || run.status !== 'waiting_frontend_tool' || run.pending_tool_use_id !== tool_use_id) return 'not_waiting';
    if (run.last_heartbeat_at !== null && now - run.last_heartbeat_at < minGapMs) return 'throttled';
    const expires = Math.max(run.expires_at ?? 0, now + extendMs);
    this.storage.sql.exec(
      `UPDATE turn_runs SET expires_at = ?, last_heartbeat_at = ?
       WHERE turn_id = ? AND status = 'waiting_frontend_tool' AND pending_tool_use_id = ?`,
      expires, now, turn_id, tool_use_id,
    );
    return 'renewed';
  }

  listExpiredLeases(now: number): TurnRun[] {
    return this.storage.sql.exec<TurnRun>(
      `SELECT ${RUN_COLUMNS} FROM turn_runs WHERE status = 'running' AND ${EFFECTIVE_LEASE_END} <= ? ORDER BY created_at, turn_id`, now,
    ).toArray();
  }

  listExpiredWaits(now: number): TurnRun[] {
    return this.storage.sql.exec<TurnRun>(
      `SELECT ${RUN_COLUMNS} FROM turn_runs
       WHERE status = 'waiting_frontend_tool' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at, turn_id`, now,
    ).toArray();
  }

  listWaitingRuns(): TurnRun[] {
    return this.storage.sql.exec<TurnRun>(
      `SELECT ${RUN_COLUMNS} FROM turn_runs WHERE status = 'waiting_frontend_tool' ORDER BY created_at, turn_id`,
    ).toArray();
  }

  nextLeaseExpiry(): number | undefined {
    const row = this.storage.sql.exec<{ at: number | null }>(`SELECT MIN(${EFFECTIVE_LEASE_END}) AS at FROM turn_runs WHERE status = 'running'`).toArray()[0];
    return row === undefined || row.at === null ? undefined : Number(row.at);
  }

  nextWaitExpiry(): number | undefined {
    const row = this.storage.sql.exec<{ at: number | null }>(
      `SELECT MIN(expires_at) AS at FROM turn_runs WHERE status = 'waiting_frontend_tool'`,
    ).toArray()[0];
    return row === undefined || row.at === null ? undefined : Number(row.at);
  }

  hasPendingRun(): boolean {
    return this.storage.sql.exec(`SELECT 1 FROM turn_runs WHERE status = 'pending' LIMIT 1`).toArray().length === 1;
  }

  hasActiveOrWaitingRun(): boolean {
    return this.storage.sql.exec(
      `SELECT 1 FROM turn_runs WHERE status IN ('running', 'waiting_frontend_tool') LIMIT 1`,
    ).toArray().length === 1;
  }

  /**
   * Spec 6: one capability-aware wait predicate. The ledger decides. A wait from before migration 6
   * has no ledger row, so its tool name decides, as before.
   */
  waitKind(run: TurnRun, ledger: CallLedger): WaitKind | null {
    if (run.status !== 'waiting_frontend_tool') return null;
    if (run.pending_tool_use_id === null) return 'legacy_unknown';
    const call = ledger.get(run.pending_tool_use_id);
    if (call !== undefined) {
      if (call.capability_kind === 'human' || call.capability_kind === 'device') return call.capability_kind;
      return 'legacy_data';
    }
    const name = this.findToolUseName(run.pending_tool_use_id);
    if (name === undefined) return 'legacy_unknown';
    return isHumanInputTool(name) ? 'legacy_human' : 'legacy_data';
  }

  /** A wait that blocks a new message and a claim. A leftover data-tool wait does not block: recovery fails it. */
  blockingWaitRun(ledger: CallLedger): TurnRun | undefined {
    return this.listWaitingRuns().find((run) => this.waitKind(run, ledger) !== 'legacy_data');
  }

  /** A user-role row for a tool result or a late note. A clash on turn_id throws, so the transaction rolls back. */
  insertResultRow(input: { content_json: string; turn_id: string | null; created_at: number }): number {
    const row = this.db
      .insert(messages)
      .values({ seq: this.nextSeqExpression(), role: 'user', content_json: input.content_json, created_at: input.created_at, turn_id: input.turn_id })
      .returning({ seq: messages.seq })
      .all()[0];
    if (row === undefined) throw new Error('the result row insert returned no row');
    return row.seq;
  }

  getContentJson(seq: number): string | undefined {
    return this.db.select({ content_json: messages.content_json }).from(messages).where(eq(messages.seq, seq)).limit(1).all()[0]?.content_json;
  }

  /** The stored input of one call, read from its assistant row. Undefined when the row has no such block. */
  findToolUseInput(assistant_seq: number, tool_use_id: string): unknown {
    const row = this.db.select({ content_json: messages.content_json }).from(messages).where(eq(messages.seq, assistant_seq)).limit(1).all()[0];
    if (row === undefined) return undefined;
    const blocks = JSON.parse(row.content_json) as ContentBlock[];
    const block = blocks.find((b) => b.type === 'tool_use' && b.id === tool_use_id);
    return block?.type === 'tool_use' ? block.input : undefined;
  }

  /** Adds activity blocks to a saved assistant row. Call inside the transaction that also checks the fence. */
  appendBlocks(seq: number, blocks: ContentBlock[]): void {
    const row = this.db.select({ content_json: messages.content_json }).from(messages).where(eq(messages.seq, seq)).limit(1).all()[0];
    if (row === undefined) return;
    const current = JSON.parse(row.content_json) as ContentBlock[];
    this.updateMessageContentBySeq(seq, JSON.stringify([...current, ...blocks]));
  }

  /** Every stored tool_use block with this ID, with its row and its position among the calls of that row. */
  findToolUses(tool_use_id: string): Array<{ seq: number; tool_index: number; name: string; input: unknown }> {
    const out: Array<{ seq: number; tool_index: number; name: string; input: unknown }> = [];
    for (const row of this.listMessages()) {
      if (row.role !== 'assistant') continue;
      const blocks = JSON.parse(row.content_json) as ContentBlock[];
      let index = 0;
      for (const block of blocks) {
        if (block.type !== 'tool_use') continue;
        if (block.id === tool_use_id) out.push({ seq: row.seq, tool_index: index, name: block.name, input: block.input });
        index += 1;
      }
    }
    return out;
  }

  hasToolResultFor(tool_use_id: string): boolean {
    return this.listMessages().some((row) => (JSON.parse(row.content_json) as ContentBlock[])
      .some((block) => block.type === 'tool_result' && block.tool_use_id === tool_use_id));
  }

  /** Sets the deadline of an adopted legacy wait once. */
  setWaitDeadline(turn_id: string, tool_use_id: string, expires_at: number): boolean {
    return this.storage.sql.exec(
      `UPDATE turn_runs SET expires_at = ?
       WHERE turn_id = ? AND status = 'waiting_frontend_tool' AND pending_tool_use_id = ? AND expires_at IS NULL RETURNING turn_id`,
      expires_at, turn_id, tool_use_id,
    ).toArray().length === 1;
  }

  getIndexIntent(): ChatIndexSyncRow | undefined {
    return this.db.select().from(chatIndexSync).where(eq(chatIndexSync.id, 1)).limit(1).all()[0];
  }

  /** Keeps only the latest update. A title stays when the new message has none. */
  upsertIndexIntent(input: { last_msg_at: number; title: string | null }, now: number): void {
    const current = this.getIndexIntent();
    const values = {
      id: 1,
      last_msg_at: input.last_msg_at,
      title: input.title ?? current?.title ?? null,
      version: (current?.version ?? 0) + 1,
      attempts: 0,
      next_attempt_at: now,
    };
    this.db.insert(chatIndexSync).values(values).onConflictDoUpdate({ target: chatIndexSync.id, set: values }).run();
  }

  clearIndexIntent(version: number): boolean {
    return this.db.delete(chatIndexSync).where(and(eq(chatIndexSync.id, 1), eq(chatIndexSync.version, version)))
      .returning({ id: chatIndexSync.id }).all().length === 1;
  }

  /** Moves the next attempt of this intent version. The attempt count does not change. */
  scheduleIndexRetry(version: number, next_attempt_at: number): boolean {
    return this.db.update(chatIndexSync)
      .set({ next_attempt_at })
      .where(and(eq(chatIndexSync.id, 1), eq(chatIndexSync.version, version)))
      .returning({ id: chatIndexSync.id }).all().length === 1;
  }

  deferIndexIntent(version: number, next_attempt_at: number): boolean {
    return this.db.update(chatIndexSync)
      .set({ attempts: sql`${chatIndexSync.attempts} + 1`, next_attempt_at })
      .where(and(eq(chatIndexSync.id, 1), eq(chatIndexSync.version, version)))
      .returning({ id: chatIndexSync.id }).all().length === 1;
  }
}
