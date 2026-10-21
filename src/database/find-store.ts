// The stored results of find_products in one chat (RealDose design 2026-10-21-find-products-mvp,
// `mvp.wiring`, the store). publish_answer reads a result back by its find id and counts the
// refusals of its answers. Write only in the transaction that closes the tool call.
import { and, desc, eq, notInArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { z } from 'zod/v4';
import { FindResult, MAX_STORED_FINDS } from '../answer';
import { logEvent } from '../llm/log';
import { findResults } from './schemas/chat';

/** A find result that parses with FindResult, so publish_answer can read it back. The store takes no other result. */
const StorableFind = FindResult.brand<'StorableFind'>();
export type StorableFind = z.infer<typeof StorableFind>;

/**
 * Parses a result before the store takes it. So a result that publish_answer could not read back
 * fails at the find, and is never stored. A refusal gives the count of its zod issues.
 */
export function parseStorableFind(result: unknown): { ok: true; value: StorableFind } | { ok: false; issues: number } {
  const parsed = StorableFind.safeParse(result);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, issues: parsed.error.issues.length };
}

export interface StoredFind {
  result: StorableFind;
  refusals: number;
}

function readResult(json: string): StorableFind | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = parseStorableFind(raw);
  return parsed.ok ? parsed.value : null;
}

export class FindStore {
  private readonly db: ReturnType<typeof drizzle>;

  constructor(storage: DurableObjectStorage) {
    this.db = drizzle(storage);
  }

  /** Stores one parsed result under its find id, with no refusal, and keeps the newest rows of the chat. */
  insert(result: StorableFind, now: number): void {
    this.db.insert(findResults).values({ find_id: result.find_id, created_at: now, result_json: JSON.stringify(result), refusals: 0 }).run();
    const newest = this.db.select({ find_id: findResults.find_id }).from(findResults)
      .orderBy(desc(findResults.created_at), desc(sql`rowid`)).limit(MAX_STORED_FINDS);
    this.db.delete(findResults).where(notInArray(findResults.find_id, newest)).run();
  }

  /** The stored result and its refusal count. Undefined when no row has the find id, or when the row does not parse. */
  get(find_id: string): StoredFind | undefined {
    const row = this.db.select().from(findResults).where(eq(findResults.find_id, find_id)).limit(1).all()[0];
    if (row === undefined) return undefined;
    const result = readResult(row.result_json);
    if (result === null) {
      logEvent('find_result_unreadable', { code: 'invalid_row' });
      return undefined;
    }
    return { result, refusals: row.refusals };
  }

  /** Compare-and-set of the refusal count. False when the count is no longer `from`. */
  setRefusals(find_id: string, from: number, to: number): boolean {
    return this.db.update(findResults).set({ refusals: to })
      .where(and(eq(findResults.find_id, find_id), eq(findResults.refusals, from)))
      .returning({ find_id: findResults.find_id }).all().length === 1;
  }
}
