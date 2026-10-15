import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { compactionBoundary, compactionPlan, type DeviceResult } from '../../src/buying/compaction';
import { BUYING_SECTION } from '../../src/buying/prompt';
import { createBuyingHooks } from '../../src/buying/runtime';
import { ChatStore } from '../../src/database/chat-store';
import type { Message } from '../../src/database/schemas/chat';
import { runTurn } from '../../src/llm/tool_loop';
import { DEFAULT_TOOL_ROUTES } from '../../src/llm/tool_routes';
import { toOpenAI, type CallSummary, type OpenAIMessage, type ToOpenAIInput } from '../../src/llm/translator';
import { callsReply, textReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, RESULT_A } from '../contracts/samples';
import { deviceResult, exchange, inChat, nextDelivery, runningTask } from './kit';
import { seedTaskRun } from './fixtures';

afterEach(() => vi.restoreAllMocks());

const WRAPPED = '<page-data nonce="00000000000000aa">\n[page] title="SECRET PAGE TEXT"\n</page-data>';

function stepInput(i: number) {
  return { status_line: `Step ${i} on the cart`, actions: [{ type: 'click', ref: 4000 + i }, { type: 'get_text', ref: 5000 + i }] };
}

function stepPayload(i: number) {
  return {
    observation: WRAPPED, stage: 'cart', source: 'phone', tool_use_id: `tu_${i}`,
    results: [
      { index: 0, type: 'click', ref: 4000 + i, status: 'ok', detail: 'SECRET DETAIL', ms: 120 },
      { index: 1, type: 'get_text', ref: 5000 + i, status: 'no_effect', reason: 'empty_read', ref_hint: 777 },
    ],
  };
}

function deviceHistory(n: number): Message[] {
  const rows: Message[] = [{ id: 1, seq: 1, role: 'user', content_json: JSON.stringify([{ type: 'text', text: 'buy it' }]), created_at: 1, turn_id: 'run-2' }];
  for (let i = 1; i <= n; i++) {
    rows.push({ id: 2 * i, seq: 2 * i, role: 'assistant', created_at: 2 * i, turn_id: null, content_json: JSON.stringify([{ type: 'tool_use', id: `tu_${i}`, name: 'browser_step', input: stepInput(i) }]) });
    rows.push({ id: 2 * i + 1, seq: 2 * i + 1, role: 'user', created_at: 2 * i + 1, turn_id: null, content_json: JSON.stringify([{ type: 'tool_result', tool_use_id: `tu_${i}`, content: [{ type: 'json', json: stepPayload(i) }] }]) });
  }
  return rows;
}

function render(history: Message[]): OpenAIMessage[] {
  return toOpenAI({ history, systemPrompt: 'SYSTEM', state: {}, profile: {} });
}

function toolContents(messages: OpenAIMessage[]): string[] {
  return messages.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
}

function results(n: number): DeviceResult[] {
  return Array.from({ length: n }, (_, k) => ({ key: `k${k + 1}`, task_id: null, name: 'browser_step', input: stepInput(k + 1), payload: stepPayload(k + 1) }));
}

interface ChatBatch {
  run: string;
  /** The task that the ledger pins on the wait call. Null: the run has no pinned row. */
  pin: string | null;
  dropped?: boolean;
  ledger?: boolean;
  id?: string;
}

function batchChat(batches: readonly ChatBatch[]): ToOpenAIInput {
  const history: Message[] = [{ id: 1, seq: 1, role: 'user', content_json: JSON.stringify([{ type: 'text', text: 'buy it' }]), created_at: 1, turn_id: 'run-0' }];
  const calls: CallSummary[] = [];
  let call = 0;
  for (const batch of batches) {
    const seq = history.length + 1;
    const wait = { id: batch.id ?? `w_${seq}`, status: `call ${++call}` };
    const uses: object[] = [{ type: 'tool_use', id: wait.id, name: 'browser_step', input: { ...stepInput(call), status_line: wait.status } }];
    const results: object[] = [{ type: 'tool_result', tool_use_id: wait.id, content: [{ type: 'json', json: stepPayload(call) }] }];
    if (batch.ledger !== false) calls.push({ tool_use_id: wait.id, run_id: batch.run, assistant_seq: seq, tool_name: 'browser_step', capability_kind: 'device', outcome_kind: 'accepted', task_id: batch.pin });
    if (batch.dropped === true) {
      const id = `d_${seq}`;
      uses.push({ type: 'tool_use', id, name: 'browser_step', input: { ...stepInput(call), status_line: `${wait.status} dropped` } });
      results.unshift({ type: 'tool_result', tool_use_id: id, content: [{ type: 'json', json: { source: 'server', tool_use_id: id, cause: 'dropped_parallel', note: 'Not run.' } }] });
      if (batch.ledger !== false) calls.push({ tool_use_id: id, run_id: batch.run, assistant_seq: seq, tool_name: 'browser_step', capability_kind: 'device', outcome_kind: 'synthetic', task_id: null });
    }
    history.push({ id: seq, seq, role: 'assistant', created_at: seq, turn_id: null, content_json: JSON.stringify(uses) });
    for (const result of results) history.push({ id: history.length + 1, seq: history.length + 1, role: 'user', created_at: history.length + 1, turn_id: null, content_json: JSON.stringify([result]) });
  }
  return { history, calls, systemPrompt: 'SYSTEM', state: {}, profile: {} };
}

function ordinal(line: string): number | null {
  const match = /^\[step (\d+)\] /.exec(line);
  return match === null ? null : Number(match[1]);
}

function stepsByStatus(tools: readonly string[]): Map<string, number> {
  return new Map(tools.flatMap((line) => {
    const step = ordinal(line);
    const status = /"([^"]+)"/.exec(line)?.[1];
    return step === null || status === undefined ? [] : [[status, step] as const];
  }));
}

describe('compaction (node 14 Q6, Notion test 4)', () => {
  it('results 1 to 12 become one line each and keep every status line and per-action status', () => {
    const tools = toolContents(render(deviceHistory(13)));
    expect(tools).toHaveLength(13);
    for (let i = 1; i <= 12; i++) {
      expect(tools[i - 1]).toBe(`[step ${i}] stage=cart "Step ${i} on the cart" | 0 click ok | 1 get_text no_effect reason=empty_read`);
    }
  });

  it('the newest result stays in full', () => {
    for (const n of [1, 12, 13, 24, 25, 40]) {
      const tools = toolContents(render(deviceHistory(n)));
      expect(tools[n - 1]).toBe(JSON.stringify(stepPayload(n)));
    }
  });

  it('control tools keep their decision or outcome and a rejected or synthetic step keeps its cause', () => {
    const plan = compactionPlan([
      { key: 'a', task_id: null, name: 'confirm_listing', input: { status_line: 'Checking the listing', verdict: 'exact', evidence: 'title' }, payload: { source: 'phone', decision: 'auto_accepted' } },
      { key: 'b', task_id: null, name: 'request_handoff', input: { status_line: 'Asking you to sign in', kind: 'login', reason: 'x' }, payload: { outcome: 'resolved', user_ms: 10, page: { stage: 'product', observation: WRAPPED } } },
      { key: 'c', task_id: null, name: 'stop_at_payment', input: { summary_line: 'Ready for you to pay' }, payload: { outcome: 'user_says_not_ordered', confirmation: { stage: 'payment', observation: WRAPPED } } },
      { key: 'd', task_id: null, name: 'browser_step', input: stepInput(4), payload: { ...stepPayload(4), results: [], rejected: { reason: 'invalid_call' } } },
      { key: 'e', task_id: null, name: 'browser_step', input: stepInput(5), payload: { source: 'server', cause: 'invalid_input', note: 'SECRET NOTE', results: [{ index: 0, type: 'click', status: 'not_run', reason: 'not_sent' }] } },
      ...results(8).slice(0, 8).map((r, i) => ({ ...r, key: `z${i}` })),
    ], 12);
    expect(plan.get('a')).toBe('[step 1] "Checking the listing" | decision=auto_accepted');
    expect(plan.get('b')).toBe('[step 2] stage=product "Asking you to sign in" | outcome=resolved');
    expect(plan.get('c')).toBe('[step 3] stage=payment "Ready for you to pay" | outcome=user_says_not_ordered');
    expect(plan.get('d')).toBe('[step 4] stage=cart "Step 4 on the cart" | rejected=invalid_call');
    expect(plan.get('e')).toBe('[step 5] "Step 5 on the cart" | cause=invalid_input | 0 click not_run reason=not_sent');
  });

  it('the output for n = 13 and n = 14 is byte-identical through result 12', () => {
    const at13 = render(deviceHistory(13));
    const at14 = render(deviceHistory(14));
    const through12 = (messages: OpenAIMessage[]) => {
      const tools = messages.map((m, i) => ({ m, i })).filter(({ m }) => m.role === 'tool');
      return JSON.stringify(messages.slice(0, (tools[11]?.i ?? 0) + 1));
    };
    expect(through12(at14)).toBe(through12(at13));
  });

  it('the same input gives the same bytes', () => {
    expect(JSON.stringify(render(deviceHistory(30)))).toBe(JSON.stringify(render(deviceHistory(30))));
    expect([...compactionPlan(results(30), 12)]).toEqual([...compactionPlan(results(30), 12)]);
  });

  it('no compacted line holds detail, ref_hint or page text', () => {
    const lines = [...compactionPlan(results(40), 12).values()];
    expect(lines).toHaveLength(36);
    for (const line of lines) {
      expect(line).not.toMatch(/SECRET|detail|hint|777|page-data|nonce|<<PAGE>>|\n/);
    }
  });

  it('for n = 1 to 60 the prefix changes only when (n - 1) % 12 == 0', () => {
    const all = results(60);
    const forms = (n: number) => {
      const plan = compactionPlan(all.slice(0, n), 12);
      return all.slice(0, n).map((r) => plan.get(r.key) ?? 'full');
    };
    for (let n = 2; n <= 60; n++) {
      const changed = forms(n).slice(0, n - 1).some((form, i) => form !== forms(n - 1)[i]);
      expect({ n, changed }).toEqual({ n, changed: (n - 1) % 12 === 0 });
    }
  });

  it('numbers and blocks the results of each task on their own (two tasks in one chat)', () => {
    const calls = Array.from({ length: 18 }, (_, k) => ({
      tool_use_id: `tu_${k + 1}`, run_id: k < 5 ? 'run-A' : 'run-B', assistant_seq: 2 * (k + 1), tool_name: 'browser_step',
      capability_kind: 'device' as const, outcome_kind: 'accepted' as const, task_id: k < 5 ? 'task_A' : 'task_B',
    }));
    const tools = toolContents(toOpenAI({ history: deviceHistory(18), calls, systemPrompt: 'SYSTEM', state: {}, profile: {} }));
    expect(tools.slice(0, 5)).toEqual([1, 2, 3, 4, 5].map((i) => JSON.stringify(stepPayload(i))));
    for (let i = 1; i <= 12; i++) {
      expect(tools[4 + i]).toBe(`[step ${i}] stage=cart "Step ${5 + i} on the cart" | 0 click ok | 1 get_text no_effect reason=empty_read`);
    }
    expect(tools[17]).toBe(JSON.stringify(stepPayload(18)));
  });

  it('gives a dropped-parallel result the task of its run, so the task has one numbering', () => {
    const chat = batchChat(Array.from({ length: 13 }, () => ({ run: 'run-A', pin: 'task_A', dropped: true })));
    const tools = toolContents(toOpenAI(chat));
    expect(tools).toHaveLength(26);
    expect(tools.slice(0, 24).map(ordinal)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(tools.filter((text) => text.startsWith('[step 1] '))).toHaveLength(1);
    expect(tools[1]).toBe('[step 2] "call 1 dropped" | cause=dropped_parallel');
    expect(tools.slice(24).map(ordinal)).toEqual([null, null]);
    expect(tools[24]).toBe(JSON.stringify(stepPayload(13)));
  });

  it('numbers the interleaved results of two tasks in one chat on their own', () => {
    const chat = batchChat(Array.from({ length: 26 }, (_, i) => (i % 2 === 0 ? { run: 'run-A', pin: 'task_A' } : { run: 'run-B', pin: 'task_B' })));
    const steps = stepsByStatus(toolContents(toOpenAI(chat)));
    for (let k = 1; k <= 12; k++) {
      expect(steps.get(`call ${2 * k - 1}`)).toBe(k);
      expect(steps.get(`call ${2 * k}`)).toBe(k);
    }
    expect(steps.has('call 25')).toBe(false);
    expect(steps.has('call 26')).toBe(false);
  });

  it('keeps the results of a run with no pinned row in one null group, apart from the task results', () => {
    const chat = batchChat(Array.from({ length: 27 }, (_, i) => {
      if (i % 2 === 0 && i < 26) return { run: 'run-A', pin: 'task_A' };
      return i % 4 === 1 ? { run: 'run-chat', pin: null } : { run: 'run-old', pin: null, ledger: false };
    }));
    const steps = stepsByStatus(toolContents(toOpenAI(chat)));
    const task = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25].map((c) => steps.get(`call ${c}`));
    expect(task).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, undefined]);
    const loose = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 27].map((c) => steps.get(`call ${c}`));
    expect(loose).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, undefined, undefined]);
  });

  it('a pre-ledger row that repeats the provider id of a later task call stays out of that task', () => {
    const chat = batchChat([
      { run: 'run-old', pin: null, ledger: false, id: 'functions.browser_step:0' },
      { run: 'run-A', pin: 'task_A', id: 'functions.browser_step:0' },
      ...Array.from({ length: 12 }, () => ({ run: 'run-A', pin: 'task_A' })),
    ]);
    const tools = toolContents(toOpenAI(chat));
    expect(tools[0]).toBe(JSON.stringify(stepPayload(1)));
    expect(tools.slice(1, 13).map(ordinal)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it('while two tasks grow, the prefix before the newest result changes only at a block boundary of its task', () => {
    const plan: ChatBatch[] = Array.from({ length: 48 }, (_, i) => ({ run: i % 3 === 2 ? 'run-B' : 'run-A', pin: i % 3 === 2 ? 'task_B' : 'task_A', dropped: i % 4 === 0 }));
    const counts = new Map<string, number>();
    let previous = toOpenAI(batchChat([]));
    for (let n = 1; n <= plan.length; n++) {
      const batch = plan[n - 1]!;
      const before = counts.get(batch.pin ?? '') ?? 0;
      const after = before + (batch.dropped === true ? 2 : 1);
      counts.set(batch.pin ?? '', after);
      const current = toOpenAI(batchChat(plan.slice(0, n)));
      const changed = JSON.stringify(current.slice(0, previous.length)) !== JSON.stringify(previous);
      expect({ n, changed }).toEqual({ n, changed: compactionBoundary(after, 12) !== compactionBoundary(before, 12) });
      previous = current;
    }
  });

  it('the stored rows do not change', () => {
    const history = deviceHistory(25);
    const before = structuredClone(history);
    render(history);
    expect(history).toEqual(before);
  });

});

describe('compaction in the tool loop (N14-D35, N14-D36)', () => {
  it('the driving run of a task sends results 1 to 12 as lines and keeps the stored rows', async () => {
    const id = `compaction-loop-${Date.now()}`;
    const requests: Array<{ messages: OpenAIMessage[] }> = [];
    vi.spyOn(env.AI, 'run').mockImplementation(async (_model, input) => {
      requests.push(input as unknown as { messages: OpenAIMessage[] });
      return textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    });
    const out = await inChat(id, async (ctx) => {
      const run = seedTaskRun(ctx, id);
      const store = new ChatStore(ctx.storage);
      for (const row of deviceHistory(13).slice(1)) {
        if (row.role === 'assistant') store.fillAssistantContent(store.reserveAssistantRow(row.created_at).seq, row.content_json);
        else store.insertResultRow({ content_json: row.content_json, turn_id: null, created_at: row.created_at });
      }
      const before = store.listMessages().map((m) => m.content_json);
      await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES });
      return { before, after: store.listMessages().map((m) => m.content_json) };
    });
    const tools = toolContents(requests[0]?.messages ?? []);
    expect(tools.slice(0, 12).every((text, i) => text.startsWith(`[step ${i + 1}] `))).toBe(true);
    expect(tools[12]).toBe(JSON.stringify(stepPayload(13)));
    expect(out.after.slice(0, out.before.length)).toEqual(out.before);
  });

  it('a later chat turn after the task ended still sends old results as lines (compaction off after the task)', async () => {
    const id = `compaction-after-${Date.now()}`;
    const requests: Array<{ messages: OpenAIMessage[] }> = [];
    vi.spyOn(env.AI, 'run').mockImplementation(async (_model, input) => {
      requests.push(input as unknown as { messages: OpenAIMessage[] });
      return textReply('done') as unknown as Awaited<ReturnType<typeof env.AI.run>>;
    });
    await inChat(id, async (ctx) => {
      seedTaskRun(ctx, id, { status: 'failed', failure_code: 'out_of_stock', finished_at: Date.now() });
      const store = new ChatStore(ctx.storage);
      for (const row of deviceHistory(13).slice(1)) {
        if (row.role === 'assistant') store.fillAssistantContent(store.reserveAssistantRow(row.created_at).seq, row.content_json);
        else store.insertResultRow({ content_json: row.content_json, turn_id: null, created_at: row.created_at });
      }
      store.finishRun('run-2', 1, 'completed', null, Date.now());
      store.insertUserMessage({ turn_id: 'run-3', content_json: JSON.stringify([{ type: 'text', text: 'thanks' }]), created_at: Date.now() });
      store.createPendingTurnRun({ turn_id: 'run-3', user_id: 'u1', chat_id: id, now: Date.now() });
      const claimed = store.claimNextRunnable(Date.now());
      if (claimed === undefined) throw new Error('no claim');
      const run = { turn_id: claimed.turn_id, user_id: claimed.user_id, chat_id: id, lease_generation: claimed.lease_generation };
      await runTurn(ctx, env, run, { hooks: createBuyingHooks(ctx), toolRoutes: DEFAULT_TOOL_ROUTES });
    });
    const tools = toolContents(requests[0]?.messages ?? []);
    expect(tools).toHaveLength(13);
    expect(tools.slice(0, 12).every((text, i) => text.startsWith(`[step ${i + 1}] `))).toBe(true);
  });

  it('the task block sits in the system message and stays the same across the steps of one task', async () => {
    const step = () => callsReply([{ name: 'browser_step', args: CALL_A }]);
    const r = await runningTask([step, step]);
    for (const count of [1, 2]) {
      const block = await nextDelivery(r.client, count);
      await exchange(r.client, deviceResult(r.task_id, block.id, RESULT_A), ['tool_result_ack']);
    }
    await vi.waitFor(() => expect(r.calls.length).toBeGreaterThanOrEqual(3), { timeout: 3000 });
    const systems = r.calls.map((call) => call.input.messages[0]);
    expect(systems.every((m) => m?.role === 'system')).toBe(true);
    const text = String(systems[0]?.content);
    expect(text.indexOf(BUYING_SECTION)).toBeGreaterThan(0);
    expect(text.indexOf('<task>\n')).toBeGreaterThan(text.indexOf(BUYING_SECTION));
    expect(text.slice(text.lastIndexOf('\n</task>'))).toMatch(/^\n<\/task>\n\nChecks for this task:\n- The unit price cap is \d+(\.\d+)? INR\.[^\n]*(\n- [^\n]*)*$/);
    expect(text).toContain(`"task_id":"${r.task_id}"`);
    expect(systems.map((m) => m?.content)).toEqual([text, text, text]);
    const elsewhere = r.calls.flatMap((call) => call.input.messages.slice(1)).some((m) => JSON.stringify(m.content ?? '').includes('<task>'));
    expect(elsewhere).toBe(false);
    await settleTurns(r.id);
  });
});
