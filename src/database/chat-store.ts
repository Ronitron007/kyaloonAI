import { and, eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  chatMeta,
  messages,
  turnRuns,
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

export type FailureVerdict = 'retry' | 'failed' | 'stale';
export type WaitKind = 'human' | 'device' | 'legacy_human' | 'legacy_data' | 'legacy_unknown';

const RUN_COLUMNS = `turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, last_error,
  created_at, started_at, updated_at, expires_at, last_heartbeat_at, failure_count, lease_generation, lease_expires_at,
  failure_recorded_generation, model_steps`;
const LEASE_END = `COALESCE(lease_expires_at, updated_at + ${STALE_RUNNING_MS})`;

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

export class ChatStore {
  private readonly storage: DurableObjectStorage;
  private readonly db: DurableDb;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.db = drizzle(storage);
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

  insertSyntheticUserMessage(content_json: string, created_at: number): void {
    this.insertUserRoleMessageAtNextSeq({ content_json, created_at });
  }

  insertToolResultMessage(input: InsertUserMessageInput): Array<Pick<Message, 'seq'>> {
    return this.insertUserRoleMessageAtNextSeq(input);
  }

  private insertUserRoleMessageAtNextSeq(
    input: { content_json: string; created_at: number; turn_id?: string },
  ): Array<Pick<Message, 'seq'>> {
    return this.db
      .insert(messages)
      .values({
        seq: this.nextSeqExpression(),
        role: 'user',
        content_json: input.content_json,
        created_at: input.created_at,
        turn_id: input.turn_id ?? null,
      })
      .onConflictDoNothing({ target: messages.turn_id })
      .returning({ seq: messages.seq })
      .all();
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

  claimNextPendingTurnRun(now: number): TurnRun | undefined {
    return this.storage.sql.exec<TurnRun>(
      `UPDATE turn_runs
       SET status = 'running',
           started_at = ?,
           updated_at = ?,
           attempt_count = attempt_count + 1,
           last_error = NULL
       WHERE turn_id = (
         SELECT turn_id FROM turn_runs
         WHERE status = 'pending'
         ORDER BY created_at ASC, turn_id ASC
         LIMIT 1
       )
       AND status = 'pending'
       RETURNING turn_id, user_id, chat_id, status, thinking_strategy,
         pending_tool_use_id, attempt_count, last_error, created_at,
         started_at, updated_at`,
      now,
      now,
    ).toArray()[0];
  }

  hasPendingTurnRuns(): boolean {
    return this.db
      .select({ turn_id: turnRuns.turn_id })
      .from(turnRuns)
      .where(eq(turnRuns.status, 'pending'))
      .limit(1)
      .all().length > 0;
  }

  hasRunnableTurnRuns(now: number): boolean {
    const staleCutoff = now - STALE_RUNNING_MS;
    const row = this.storage.sql.exec<{ turn_id: string }>(
      `SELECT turn_id FROM turn_runs
       WHERE status = 'pending'
          OR (status = 'running' AND updated_at < ?)
       LIMIT 1`,
      staleCutoff,
    ).toArray()[0];
    return row !== undefined;
  }

  markTurnRunWaitingForFrontendTool(turn_id: string, tool_use_id: string, now: number): void {
    this.db
      .update(turnRuns)
      .set({
        status: 'waiting_frontend_tool',
        pending_tool_use_id: tool_use_id,
        updated_at: now,
      })
      .where(eq(turnRuns.turn_id, turn_id))
      .run();
  }

  getWaitingFrontendToolRun(): TurnRun | undefined {
    return this.db
      .select()
      .from(turnRuns)
      .where(eq(turnRuns.status, 'waiting_frontend_tool'))
      .limit(1)
      .all()[0];
  }

  hasWaitingFrontendToolRun(): boolean {
    return this.getWaitingFrontendToolRun() !== undefined;
  }

  completeWaitingFrontendToolRun(tool_use_id: string, now: number): TurnRun | undefined {
    return this.storage.sql.exec<TurnRun>(
      `UPDATE turn_runs
       SET status = 'completed',
           pending_tool_use_id = NULL,
           updated_at = ?
       WHERE status = 'waiting_frontend_tool'
         AND pending_tool_use_id = ?
       RETURNING turn_id, user_id, chat_id, status, thinking_strategy,
         pending_tool_use_id, attempt_count, last_error, created_at,
         started_at, updated_at`,
      now,
      tool_use_id,
    ).toArray()[0];
  }

  // Self-heal for runs the WebSocket relay left waiting before Phase 1 (spec
  // 2026-10-03 §11.3): the pending tool is a data tool, and its tool_result
  // never arrives. A wait on a human-input tool, or on a tool_use this chat
  // cannot find, is left alone, as handleUserMsg treats it.
  failLegacyToolWaits(now: number, isHumanInput: (name: string) => boolean): number {
    const waiting = this.db
      .select({ turn_id: turnRuns.turn_id, pending_tool_use_id: turnRuns.pending_tool_use_id })
      .from(turnRuns)
      .where(eq(turnRuns.status, 'waiting_frontend_tool'))
      .all();

    let failed = 0;
    for (const run of waiting) {
      if (run.pending_tool_use_id === null) continue;
      const name = this.findToolUseName(run.pending_tool_use_id);
      if (name === undefined || isHumanInput(name)) continue;
      this.db
        .update(turnRuns)
        .set({ status: 'failed', last_error: 'legacy proxy tool wait', pending_tool_use_id: null, updated_at: now })
        .where(eq(turnRuns.turn_id, run.turn_id))
        .run();
      failed += 1;
    }
    return failed;
  }

  /**
   * Spec 1 section 7: a wait that blocks new turns. It is a human-input question, or a wait
   * that failLegacyToolWaits leaves alone. Every other wait fails on the next alarm.
   */
  hasBlockingToolWait(isHumanInput: (name: string) => boolean): boolean {
    const waiting = this.db
      .select({ pending_tool_use_id: turnRuns.pending_tool_use_id })
      .from(turnRuns)
      .where(eq(turnRuns.status, 'waiting_frontend_tool'))
      .all();
    return waiting.some((run) => {
      if (run.pending_tool_use_id === null) return true;
      const name = this.findToolUseName(run.pending_tool_use_id);
      return name === undefined || isHumanInput(name);
    });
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

  completeTurnRun(turn_id: string, now: number): void {
    this.db
      .update(turnRuns)
      .set({
        status: 'completed',
        pending_tool_use_id: null,
        updated_at: now,
      })
      .where(eq(turnRuns.turn_id, turn_id))
      .run();
  }

  failTurnRun(turn_id: string, err: unknown, now: number): void {
    const message = err instanceof Error ? err.message : String(err);
    this.db
      .update(turnRuns)
      .set({
        status: 'failed',
        last_error: message,
        pending_tool_use_id: null,
        updated_at: now,
      })
      .where(eq(turnRuns.turn_id, turn_id))
      .run();
  }

  /** The first time that recoverStaleRunningTurnRuns can take back a running run. */
  nextStaleRecoveryAt(): number | undefined {
    const row = this.storage.sql.exec<{ updated_at: number | null }>(
      `SELECT MIN(updated_at) AS updated_at FROM turn_runs WHERE status = 'running'`,
    ).toArray()[0];
    return row === undefined || row.updated_at === null ? undefined : Number(row.updated_at) + STALE_RUNNING_MS + 1;
  }

  recoverStaleRunningTurnRuns(now: number): void {
    const cutoff = now - STALE_RUNNING_MS;
    this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = 'failed',
           last_error = 'stale running turn exceeded retry budget',
           updated_at = ?
       WHERE status = 'running'
         AND updated_at < ?
         AND attempt_count >= 3`,
      now,
      cutoff,
    );
    this.storage.sql.exec(
      `UPDATE turn_runs
       SET status = 'pending',
           started_at = NULL,
           updated_at = ?
       WHERE status = 'running'
         AND updated_at < ?
         AND attempt_count < 3`,
      now,
      cutoff,
    );
  }

  /**
   * Spec 4.2 and 9.2: the claim is one statement. It takes the oldest pending run only when no
   * run executes or waits, adds one to the generation and starts a new lease.
   */
  claimNextRunnable(now: number): TurnRun | undefined {
    return this.storage.sql.exec<TurnRun>(
      `UPDATE turn_runs
       SET status = 'running', started_at = ?, updated_at = ?, attempt_count = attempt_count + 1, last_error = NULL,
           lease_generation = lease_generation + 1, lease_expires_at = ?
       WHERE turn_id = (SELECT turn_id FROM turn_runs WHERE status = 'pending' ORDER BY created_at ASC, turn_id ASC LIMIT 1)
         AND status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM turn_runs WHERE status IN ('running', 'waiting_frontend_tool'))
       RETURNING ${RUN_COLUMNS}`,
      now, now, now + RUN_LEASE_MS,
    ).toArray()[0];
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
   * Call inside the transaction that also repairs the open calls of the run.
   */
  recordFailure(turn_id: string, generation: number, code: string, now: number): FailureVerdict {
    const run = this.getTurnRun(turn_id);
    if (run === undefined || run.status !== 'running' || run.lease_generation !== generation) return 'stale';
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
      `SELECT ${RUN_COLUMNS} FROM turn_runs WHERE status = 'running' AND ${LEASE_END} <= ? ORDER BY created_at, turn_id`, now,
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
    const row = this.storage.sql.exec<{ at: number | null }>(`SELECT MIN(${LEASE_END}) AS at FROM turn_runs WHERE status = 'running'`).toArray()[0];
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

  /** The stored input of one call, read from its assistant row. Undefined when the row has no such block. */
  findToolUseInput(assistant_seq: number, tool_use_id: string): unknown {
    const row = this.db.select({ content_json: messages.content_json }).from(messages).where(eq(messages.seq, assistant_seq)).limit(1).all()[0];
    if (row === undefined) return undefined;
    const blocks = JSON.parse(row.content_json) as ContentBlock[];
    const block = blocks.find((b) => b.type === 'tool_use' && b.id === tool_use_id);
    return block?.type === 'tool_use' ? block.input : undefined;
  }
}
