import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { readAttachment } from '../../src/direct/attachment';
import { sendDeviceCall } from '../../src/direct/agent';
import { A, chatId, mustConnect, principal, seedOwned, text } from './kit';

const EXECUTOR = '0f8fad5b-d9cb-469f-a165-70867728950e';
const HASH = 'sha256:' + 'a'.repeat(64);
const STEP = { type: 'tool_use' as const, id: 'tu_2_0', name: 'browser_step', input: { status_line: 'Adding the pack to the cart', actions: [{ type: 'click', ref: 4102 }] } };

describe('the device send path (spec 6)', () => {
  it('sends the raw device call to the bound, resumed connection only', async () => {
    const id = chatId(500);
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('buy it')], turn_id: '66666666-6666-4666-8666-666666666661' }]);
    const bound = await mustConnect(id, principal(A));
    const observer = await mustConnect(id, principal(A));
    await bound.resume(1);
    await observer.resume(1);
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    const connection = await runInDurableObject(stub, async (_, ctx) => {
      const [ws] = ctx.getWebSockets();
      const att = readAttachment(ws!.deserializeAttachment());
      if (att === null || att.mode !== 'direct') throw new Error('no direct socket');
      ws!.serializeAttachment({ ...att, agent: { executor_id: EXECUTOR, contracts_hash: HASH, ready: true } });
      return att.connection_id;
    });
    const sent = await runInDurableObject(stub, async (_, ctx) =>
      sendDeviceCall(ctx, { task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F', executor_id: EXECUTOR, connection_id: connection, contracts_hash: HASH }, 2, STEP, false, Date.now()));
    expect(sent).toBe(true);
    await bound.waitFor(() => bound.types().includes('tool_use') || observer.types().includes('tool_use'));
    const all = [...bound.frames, ...observer.frames].filter((frame) => frame['type'] === 'tool_use');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ seq: 2, block: STEP, agent: { executor_id: EXECUTOR, connection_id: connection } });
    expect(all[0]).not.toHaveProperty('pending');
  });

  it('sends nothing when no connection holds the binding', async () => {
    const id = chatId(501);
    await seedOwned(id, A, [{ seq: 1, role: 'user', content: [text('buy it')], turn_id: '66666666-6666-4666-8666-666666666661' }]);
    const client = await mustConnect(id, principal(A));
    await client.resume(1);
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
    const sent = await runInDurableObject(stub, async (_, ctx) =>
      sendDeviceCall(ctx, { task_id: 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F', executor_id: EXECUTOR, connection_id: 'other', contracts_hash: HASH }, 2, STEP, true, Date.now()));
    expect(sent).toBe(false);
  });
});
