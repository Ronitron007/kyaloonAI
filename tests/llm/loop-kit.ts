import { vi } from 'vitest';
import { env } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import type { ClaimedRun } from '../../src/llm/tool_loop';

const enc = new TextEncoder();

export function sse(events: unknown[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

export function textReply(text: string): ReadableStream<Uint8Array> {
  return sse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }]);
}

export function callsReply(calls: Array<{ name: string; args: unknown }>): ReadableStream<Uint8Array> {
  return sse([{
    choices: [{
      index: 0,
      delta: { tool_calls: calls.map((call, index) => ({ index, id: `p${index}`, function: { name: call.name, arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args) } })) },
      finish_reason: 'tool_calls',
    }],
  }]);
}

/** Each env.AI.run call takes the next reply. A missing reply fails the test with an upstream error. */
export function queueReplies(...replies: Array<() => ReadableStream<Uint8Array>>) {
  const queue = [...replies];
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error('no queued model reply');
    return next() as unknown as Awaited<ReturnType<typeof env.AI.run>>;
  });
}

export const MCQ_INPUT = { title: 'Pick one', questions: [{ question_text: 'What is your goal?', options: ['Sleep', 'Energy'] }] };

/** Meta, one user row, one pending run, then the claim. */
export function seedClaimedRun(ctx: DurableObjectState, chatId: string, turnId = 'turn-1', text = 'hi'): ClaimedRun {
  const store = new ChatStore(ctx.storage);
  store.initChatMeta(chatId, 'u1', Date.now());
  store.insertUserMessage({ turn_id: turnId, content_json: JSON.stringify([{ type: 'text', text }]), created_at: Date.now() });
  store.createPendingTurnRun({ turn_id: turnId, user_id: 'u1', chat_id: chatId, now: Date.now() });
  const run = store.claimNextRunnable(Date.now());
  if (run === undefined) throw new Error('no claim');
  return { turn_id: run.turn_id, user_id: run.user_id, chat_id: run.chat_id, lease_generation: run.lease_generation };
}
