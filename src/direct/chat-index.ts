// Node 07 spec 12: the UserDO chat index is repaired through a durable intent. A slow or failed
// addChat never holds back the committed run, never charges again and never uses the model budget.
import { ChatStore } from '../database/chat-store';
import { boundedAwait } from '../llm/bounded';
import { logEvent } from '../llm/log';

export const INDEX_RETRY_DELAYS_MS = [5_000, 30_000, 300_000] as const;
export const INDEX_CALL_TIMEOUT_MS = 5_000;

/** Call inside the admission transaction. */
export function recordIndexIntent(store: ChatStore, input: { last_msg_at: number; title: string | undefined }, now: number): void {
  store.upsertIndexIntent({ last_msg_at: input.last_msg_at, title: input.title ?? null }, now);
}

export async function syncChatIndex(ctx: DurableObjectState, env: Env, now: number): Promise<'synced' | 'retry' | 'none'> {
  const store = new ChatStore(ctx.storage);
  const intent = store.getIndexIntent();
  const meta = store.getMeta();
  if (intent === undefined || meta === undefined || intent.next_attempt_at > now) return 'none';
  // Claim the attempt first: a parallel wake sees a future time and skips this intent.
  const claimed = ctx.storage.transactionSync(() => store.deferIndexIntent(intent.version, now + INDEX_CALL_TIMEOUT_MS));
  if (!claimed) return 'none';
  const call = env.USER_DO.get(env.USER_DO.idFromName(meta.owner_user_id)).addChat(meta.chat_id, {
    last_msg_at: intent.last_msg_at,
    ...(intent.title !== null ? { title: intent.title } : {}),
  }).then(() => true, () => false);
  const result = await boundedAwait(call, { timeoutMs: INDEX_CALL_TIMEOUT_MS });
  const synced = result.kind === 'value' && result.value;
  const delay = INDEX_RETRY_DELAYS_MS[Math.min(intent.attempts, INDEX_RETRY_DELAYS_MS.length - 1)] ?? 300_000;
  ctx.storage.transactionSync(() => {
    // A newer message changed the version. Its intent stays for its own attempt.
    if (synced) store.clearIndexIntent(intent.version);
    else store.scheduleIndexRetry(intent.version, now + delay);
  });
  logEvent('chat_index_sync', { chat_id: meta.chat_id, outcome: synced ? 'synced' : 'retry', attempt: intent.attempts + 1 });
  return synced ? 'synced' : 'retry';
}
