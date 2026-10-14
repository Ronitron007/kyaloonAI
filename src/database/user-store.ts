import { and, count, desc, eq, gt, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  profile,
  taskReservation,
  throttleEvents,
  turnCharges,
  userChats,
  type Profile,
  type TaskReservation,
  type UserChat,
} from './schemas/user';

type DurableDb = ReturnType<typeof drizzle>;

export interface AddChatInput {
  title?: string;
  last_msg_at?: number;
  now: number;
}

function normalizeStoredTitle(title: string | undefined): string | null {
  const normalized = title?.replace(/\s+/g, ' ').trim();
  return normalized === undefined || normalized.length === 0 ? null : normalized;
}

export class UserStore {
  private readonly db: DurableDb;

  constructor(storage: DurableObjectStorage) {
    this.db = drizzle(storage);
  }

  getProfile(): Profile | undefined {
    return this.db.select().from(profile).where(eq(profile.id, 1)).limit(1).all()[0];
  }

  createProfile(user_id: string, now: number): Profile {
    this.db
      .insert(profile)
      .values({ id: 1, user_id, last_updated_at: now })
      .run();
    return this.getProfile()!;
  }

  updateProfileData(patch: Record<string, unknown>, now: number, by_chat_id?: string): Profile {
    this.db
      .update(profile)
      .set({
        data_json: sql<string>`json_patch(${profile.data_json}, ${JSON.stringify(patch)})`,
        last_updated_at: now,
        last_updated_by: by_chat_id ?? null,
      })
      .where(eq(profile.id, 1))
      .run();
    return this.getProfile()!;
  }

  addChat(chat_id: string, input: AddChatInput): void {
    const title = normalizeStoredTitle(input.title);
    this.db
      .insert(userChats)
      .values({
        chat_id,
        title,
        last_msg_at: input.last_msg_at ?? input.now,
        created_at: input.now,
      })
      .onConflictDoUpdate({
        target: userChats.chat_id,
        set: {
          title: sql<string | null>`COALESCE(NULLIF(${userChats.title}, ''), excluded.title)`,
          last_msg_at: sql<number>`excluded.last_msg_at`,
        },
      })
      .run();
  }

  listChats(): UserChat[] {
    return this.db.select().from(userChats).orderBy(desc(userChats.last_msg_at)).all();
  }

  countThrottleEventsSince(cutoff: number): number {
    const row = this.db
      .select({ value: count() })
      .from(throttleEvents)
      .where(gt(throttleEvents.ts, cutoff))
      .all()[0];
    return Number(row?.value ?? 0);
  }

  insertThrottleEvent(ts: number): void {
    this.db.insert(throttleEvents).values({ ts }).run();
  }

  pruneThrottleEventsBefore(cutoff: number): void {
    this.db.delete(throttleEvents).where(lt(throttleEvents.ts, cutoff)).run();
  }

  hasTurnCharge(key: string): boolean {
    return this.db
      .select({ key: turnCharges.key })
      .from(turnCharges)
      .where(eq(turnCharges.key, key))
      .limit(1)
      .all().length > 0;
  }

  insertTurnCharge(key: string, charged_at: number): void {
    this.db.insert(turnCharges).values({ key, charged_at }).run();
  }

  pruneTurnChargesBefore(cutoff: number): void {
    this.db.delete(turnCharges).where(lt(turnCharges.charged_at, cutoff)).run();
  }

  getReservation(): TaskReservation | undefined {
    return this.db.select().from(taskReservation).where(eq(taskReservation.id, 1)).limit(1).all()[0];
  }

  /** Call in the transaction that read no holder. The singleton key refuses a second row. */
  takeReservation(input: { task_id: string; chat_id: string; request_id: string }, now: number): void {
    this.db.insert(taskReservation).values({ id: 1, ...input, reserved_at: now }).run();
  }

  /** A CAS on the old holder. False when the holder changed after the probe read it. */
  replaceReservation(old_task_id: string, input: { task_id: string; chat_id: string; request_id: string }, now: number): boolean {
    return this.db.update(taskReservation).set({ ...input, reserved_at: now })
      .where(and(eq(taskReservation.id, 1), eq(taskReservation.task_id, old_task_id)))
      .returning({ id: taskReservation.id }).all().length === 1;
  }

  releaseReservation(task_id: string): void {
    this.db.delete(taskReservation).where(eq(taskReservation.task_id, task_id)).run();
  }
}
