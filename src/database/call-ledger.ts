// Node 07 spec 4.1 and 4.3: the durable tool-call ledger and the result receipts.
// The database is the authority. Every guard is in the SQL WHERE clause, not in a JavaScript pre-read.
import { and, asc, desc, eq, isNotNull, isNull, max } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { toolCalls, toolResultReceipts, type ReceiptRow, type StoredGuardVerdict, type ToolCallRow } from './schemas/chat';

export type LedgerCall = ToolCallRow;
export type CapabilityKind = ToolCallRow['capability_kind'];
export type CallContinuation = ToolCallRow['continuation'];
export type OutcomeKind = NonNullable<ToolCallRow['outcome_kind']>;
export type ReceiptDisposition = ReceiptRow['disposition'];

export interface NewCall {
  tool_use_id: string;
  run_id: string;
  assistant_seq: number;
  tool_index: number;
  tool_name: string;
  capability_kind: CapabilityKind;
  continuation: CallContinuation;
  input_digest: string;
  input_valid: boolean;
  contracts_hash: string | null;
  task_id: string | null;
  executor_id: string | null;
  grant_ref: string | null;
  guard_verdict: StoredGuardVerdict | null;
}

export interface CloseFields {
  outcome_kind: OutcomeKind;
  outcome_cause: string | null;
  result_digest: string | null;
}

export class CallLedger {
  private readonly db: ReturnType<typeof drizzle>;

  constructor(storage: DurableObjectStorage) {
    this.db = drizzle(storage);
  }

  /** Call inside the transaction that saves the assistant content. A repeated position throws. */
  insertCalls(calls: readonly NewCall[], now: number): void {
    for (const call of calls) {
      this.db.insert(toolCalls).values({ ...call, status: 'open', dispatch_state: 'prepared', opened_at: now }).run();
    }
  }

  get(tool_use_id: string): LedgerCall | undefined {
    return this.db.select().from(toolCalls).where(eq(toolCalls.tool_use_id, tool_use_id)).limit(1).all()[0];
  }

  listAll(): LedgerCall[] {
    return this.db.select().from(toolCalls).orderBy(asc(toolCalls.assistant_seq), asc(toolCalls.tool_index)).all();
  }

  /** The first free position in the response of one assistant row: one past its highest call. */
  nextToolIndex(assistant_seq: number): number {
    const [row] = this.db.select({ highest: max(toolCalls.tool_index) }).from(toolCalls).where(eq(toolCalls.assistant_seq, assistant_seq)).all();
    return (row?.highest ?? -1) + 1;
  }

  listOpenForRun(run_id: string): LedgerCall[] {
    return this.db.select().from(toolCalls)
      .where(and(eq(toolCalls.run_id, run_id), eq(toolCalls.status, 'open')))
      .orderBy(asc(toolCalls.assistant_seq), asc(toolCalls.tool_index))
      .all();
  }

  listOpenDevice(): LedgerCall[] {
    return this.db.select().from(toolCalls)
      .where(and(eq(toolCalls.capability_kind, 'device'), eq(toolCalls.status, 'open')))
      .orderBy(asc(toolCalls.assistant_seq), asc(toolCalls.tool_index))
      .all();
  }

  deviceIntervals(task_id: string): Array<{ tool_name: string; issued_at: number; closed_at: number | null }> {
    return this.db.select({ tool_name: toolCalls.tool_name, issued_at: toolCalls.issued_at, closed_at: toolCalls.closed_at }).from(toolCalls)
      .where(and(eq(toolCalls.task_id, task_id), eq(toolCalls.capability_kind, 'device'), isNotNull(toolCalls.issued_at)))
      .all()
      .flatMap((call) => (call.issued_at === null ? [] : [{ tool_name: call.tool_name, issued_at: call.issued_at, closed_at: call.closed_at }]));
  }

  latestAccepted(name: string): LedgerCall | undefined {
    return this.db.select().from(toolCalls)
      .where(and(eq(toolCalls.tool_name, name), eq(toolCalls.status, 'closed'), eq(toolCalls.outcome_kind, 'accepted')))
      .orderBy(desc(toolCalls.assistant_seq), desc(toolCalls.tool_index))
      .limit(1).all()[0];
  }

  setGrant(tool_use_id: string, grant_ref: string, executor_id: string): boolean {
    return this.db.update(toolCalls).set({ grant_ref, executor_id })
      .where(and(eq(toolCalls.tool_use_id, tool_use_id), eq(toolCalls.status, 'open'), isNull(toolCalls.grant_ref)))
      .returning({ id: toolCalls.tool_use_id }).all().length === 1;
  }

  /** Rule 1: write issued before the executor gets the call. False when the call is not open and prepared. */
  markIssued(tool_use_id: string, now: number): boolean {
    return this.db.update(toolCalls).set({ dispatch_state: 'issued', issued_at: now })
      .where(and(eq(toolCalls.tool_use_id, tool_use_id), eq(toolCalls.status, 'open'), eq(toolCalls.dispatch_state, 'prepared')))
      .returning({ id: toolCalls.tool_use_id }).all().length === 1;
  }

  /** The first send of a device call that reached a socket. A redispatch marks pending only after one. */
  markSent(tool_use_id: string, now: number): void {
    this.db.update(toolCalls).set({ sent_at: now })
      .where(and(eq(toolCalls.tool_use_id, tool_use_id), eq(toolCalls.status, 'open'), isNull(toolCalls.sent_at))).run();
  }

  /** Rule 2: the compare-and-close. False means another path closed the call first. */
  close(tool_use_id: string, fields: CloseFields, now: number): boolean {
    return this.db.update(toolCalls).set({ ...fields, status: 'closed', closed_at: now })
      .where(and(eq(toolCalls.tool_use_id, tool_use_id), eq(toolCalls.status, 'open')))
      .returning({ id: toolCalls.tool_use_id }).all().length === 1;
  }

  setResultSeq(tool_use_id: string, seq: number): void {
    this.db.update(toolCalls).set({ result_seq: seq }).where(eq(toolCalls.tool_use_id, tool_use_id)).run();
  }

  /** Spec 8.3: at most one late note for each call, and only after the call closed. */
  recordLateNote(tool_use_id: string, seq: number, digest: string, late_run_id: string | null): boolean {
    return this.db.update(toolCalls).set({ late_note_seq: seq, late_digest: digest, late_run_id })
      .where(and(eq(toolCalls.tool_use_id, tool_use_id), eq(toolCalls.status, 'closed'), isNull(toolCalls.late_note_seq)))
      .returning({ id: toolCalls.tool_use_id }).all().length === 1;
  }

  getReceipt(submission_id: string): ReceiptRow | undefined {
    return this.db.select().from(toolResultReceipts).where(eq(toolResultReceipts.submission_id, submission_id)).limit(1).all()[0];
  }

  /** The primary key refuses a second receipt for one submission ID, so a race rolls back. */
  insertReceipt(receipt: ReceiptRow): void {
    this.db.insert(toolResultReceipts).values(receipt).run();
  }
}
