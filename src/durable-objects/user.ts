import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import type { Profile } from '../database/schemas/user';
import type { UserChat } from '../database/schemas/user';
import { UserStore } from '../database/user-store';
import { reserveFor, type ReserveRequest, type ReserveResult } from '../buying/effects';

export type GetProfileResult =
  | { ok: true; profile: Profile }
  | { ok: false; reason: 'mismatched_user' | 'user_id_required' };

export type TurnCharge = { ok: true; charged: boolean } | { ok: false; reason: 'rate_limited' };

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
      const pending = await ctx.storage.getAlarm();
      if (pending === null) {
        await ctx.storage.setAlarm(Date.now() + 86_400_000);
      }
    });
  }

  async alarm(): Promise<void> {
    new UserStore(this.ctx.storage).pruneThrottleEventsBefore(Date.now() - 86_400_000);
    new UserStore(this.ctx.storage).pruneTurnChargesBefore(Date.now() - 86_400_000);
    await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }

  async getProfile(user_id?: string): Promise<GetProfileResult> {
    const store = new UserStore(this.ctx.storage);
    const existing = store.getProfile();
    if (existing !== undefined) {
      if (user_id !== undefined && existing.user_id !== user_id) {
        return { ok: false, reason: 'mismatched_user' };
      }
      return { ok: true, profile: existing };
    }
    if (user_id === undefined) {
      return { ok: false, reason: 'user_id_required' };
    }
    return { ok: true, profile: store.createProfile(user_id, Date.now()) };
  }

  async updateProfile(patch: Record<string, unknown>, by_chat_id?: string): Promise<Profile> {
    const store = new UserStore(this.ctx.storage);
    if (store.getProfile() === undefined) {
      throw new Error('updateProfile called before getProfile (no row to merge into)');
    }
    return store.updateProfileData(patch, Date.now(), by_chat_id);
  }

  async addChat(
    chat_id: string,
    opts?: { title?: string; last_msg_at?: number },
  ): Promise<void> {
    const now = Date.now();
    new UserStore(this.ctx.storage).addChat(chat_id, {
      ...(opts?.title !== undefined ? { title: opts.title } : {}),
      ...(opts?.last_msg_at !== undefined ? { last_msg_at: opts.last_msg_at } : {}),
      now,
    });
  }

  async listChats(): Promise<UserChat[]> {
    return new UserStore(this.ctx.storage).listChats();
  }

  async checkThrottle(): Promise<{ ok: true } | { ok: false; reason: 'rate_limited' }> {
    const store = new UserStore(this.ctx.storage);
    const now = Date.now();

    const minuteCount = store.countThrottleEventsSince(now - 600_000);
    if (minuteCount >= 100) return { ok: false, reason: 'rate_limited' };

    const dayCount = store.countThrottleEventsSince(now - 86_400_000);
    if (dayCount >= 1000) return { ok: false, reason: 'rate_limited' };

    store.insertThrottleEvent(now);
    return { ok: true };
  }

  /**
   * Spec 1 section 10: the direct route charges each (chat_id, turn_id) once, in the same
   * 100 in 10 minutes and 1,000 in a day budget as checkThrottle. A retry of the same turn is free.
   */
  async chargeTurnOnce(key: string): Promise<TurnCharge> {
    const store = new UserStore(this.ctx.storage);
    return this.ctx.storage.transactionSync((): TurnCharge => {
      if (store.hasTurnCharge(key)) return { ok: true, charged: false };
      const now = Date.now();
      if (store.countThrottleEventsSince(now - 600_000) >= 100) return { ok: false, reason: 'rate_limited' };
      if (store.countThrottleEventsSince(now - 86_400_000) >= 1000) return { ok: false, reason: 'rate_limited' };
      store.insertThrottleEvent(now);
      store.insertTurnCharge(key, now);
      return { ok: true, charged: true };
    });
  }

  /** Node 14 Q4: the grant takes the one lock-holding task slot of this user. */
  async reserveTask(req: ReserveRequest): Promise<ReserveResult> {
    return reserveFor(this.ctx, req, (holder) =>
      this.env.CHAT_DO.get(this.env.CHAT_DO.idFromName(holder.chat_id)).taskHoldsReservation(holder.task_id));
  }

  /** Node 14 Q4: idempotent. It frees the slot only for the task that holds it. */
  async releaseTask(task_id: string): Promise<void> {
    new UserStore(this.ctx.storage).releaseReservation(task_id);
  }
}
