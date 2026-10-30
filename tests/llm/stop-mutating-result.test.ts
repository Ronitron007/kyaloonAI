import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { applyRunOutcome } from '../../src/llm/run-outcome';
import { runTurn } from '../../src/llm/tool_loop';
import { callsReply, queueReplies, seedClaimedRun } from './loop-kit';

afterEach(() => {
  vi.restoreAllMocks();
});

function activityStatuses(contentJson: string, name: string): string[] {
  const parsed: unknown = JSON.parse(contentJson);
  if (!Array.isArray(parsed)) return [];
  const statuses: string[] = [];
  for (const block of parsed) {
    if (typeof block !== 'object' || block === null) continue;
    const row = block as Record<string, unknown>;
    if (row['type'] === 'agent_activity' && row['name'] === name && typeof row['status'] === 'string') statuses.push(row['status']);
  }
  return statuses;
}

function resultText(contentJson: string): string {
  const parsed: unknown = JSON.parse(contentJson);
  if (!Array.isArray(parsed)) return '';
  const block: unknown = parsed[0];
  if (typeof block !== 'object' || block === null) return '';
  const content = (block as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return '';
  const part: unknown = content[0];
  if (typeof part !== 'object' || part === null) return '';
  const text = (part as Record<string, unknown>)['text'];
  return typeof text === 'string' ? text : '';
}

function envWithStopOnProfileWrite(stop: () => void): Env {
  const namespace = env.USER_DO;
  return {
    ...env,
    USER_DO: {
      idFromName: (name: string) => namespace.idFromName(name),
      get: (id: Parameters<typeof namespace.get>[0]) => {
        const stub = namespace.get(id);
        return {
          getProfile: (userId?: string) => (userId === undefined ? stub.getProfile() : stub.getProfile(userId)),
          updateProfile: async (patch: Record<string, unknown>, by?: string) => {
            stop();
            return by === undefined ? stub.updateProfile(patch) : stub.updateProfile(patch, by);
          },
        };
      },
    },
  } as unknown as Env;
}

async function inChat<T>(name: string, run: (ctx: DurableObjectState) => Promise<T>): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(ctx));
}

describe('mutating server call after Stop', () => {
  it('a profile update that resolves after Stop keeps the accepted result and stops', async () => {
    const ai = queueReplies(() => callsReply([{ name: 'update_user_profile', args: { updates: { age: 40 }, source: 'user' } }]));
    const out = await inChat('stop-mutating-profile', async (ctx) => {
      const run = seedClaimedRun(ctx, 'stop-mutating-profile');
      const store = new ChatStore(ctx.storage);
      const testEnv = envWithStopOnProfileWrite(() => {
        store.requestCancel(run.turn_id, Date.now(), 5000);
      });
      const outcome = await runTurn(ctx, testEnv, run);
      store.transaction((tx) => applyRunOutcome(tx, new CallLedger(ctx.storage), run, outcome, Date.now()));
      const call = new CallLedger(ctx.storage).listAll().find((row) => row.tool_name === 'update_user_profile');
      const assistant = store.listMessages().find((row) => row.role === 'assistant');
      const resultSeq = call?.result_seq;
      const result = resultSeq === undefined || resultSeq === null ? '' : store.getContentJson(resultSeq) ?? '';
      return {
        call,
        resultText: resultText(result),
        activity: activityStatuses(assistant?.content_json ?? '', 'update_user_profile'),
        row: store.getTurnRun(run.turn_id),
      };
    });
    expect(out.call).toMatchObject({ status: 'closed', outcome_kind: 'accepted', outcome_cause: null });
    expect(out.resultText).toContain('"age":40');
    expect(out.activity).toEqual(['running', 'complete']);
    expect(ai).toHaveBeenCalledTimes(1);
    expect(out.row).toMatchObject({ status: 'completed', last_error: 'stopped' });
  });
});
