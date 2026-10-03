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

type DurableDb = ReturnType<typeof drizzle>;
export const STALE_RUNNING_MS = 5 * 60 * 1000;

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
}
