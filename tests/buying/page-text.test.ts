import { afterEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_CHARACTERS, modelCopy } from '../../src/buying/page-text';
import { CallLedger } from '../../src/database/call-ledger';
import { ChatStore } from '../../src/database/chat-store';
import { lateNoteText } from '../../src/direct/results';
import { replayFrames } from '../../src/direct/resume';
import { projectPublicMessages } from '../../src/wire/public-content';
import { callsReply } from '../llm/loop-kit';
import { settleTurns } from '../direct/kit';
import { CALL_A, EXAMPLE_A, RESULT_A } from '../contracts/samples';
import { PAGE, deviceResult, exchange, inChat, nextDelivery, runningTask, type ModelCall } from './kit';

afterEach(() => vi.restoreAllMocks());

const HIDDEN = [
  '\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
  '\u2060', '\u2064', '\u2066', '\u2069', '\u061C', '\uFEFF', '\uE000', '\uF8FF', '\u{F0000}', '\u{FFFFD}',
  '\u{100000}', '\u{10FFFD}', '\u{E0000}', '\u{E0041}', '\u{E007F}',
];
const MISSED = ['\u00AD', '\u034F', '\u115F', '\u1160', '\u3164', '\uFFA0', '\uFE00', '\uFE0F', '\u{E0100}', '\u{E01EF}'];
const HIDDEN_RUN = [...HIDDEN, ...MISSED].join('');
const PAGE_TEXT = EXAMPLE_A.split('\n').slice(0, 12).join('\n');

function counter(): () => string {
  let i = 0;
  return () => {
    i += 1;
    return i.toString(16).padStart(16, '0');
  };
}

function hasHidden(text: string): boolean {
  return [...text].some((ch) => HIDDEN.includes(ch) || MISSED.includes(ch));
}

describe('modelCopy (node 14 "Page text", N14-D33)', () => {
  it('zero-width, BiDi, private-use and tag characters leave every string of the payload', () => {
    const payload = {
      status: `ok${HIDDEN_RUN}`,
      nested: { list: [`a${HIDDEN_RUN}b`, 7, true, null], deeper: { note: `x\u200By` } },
      observation: PAGE_TEXT.replace('Example Whey', `Example${HIDDEN_RUN} Whey`),
    };
    const copy = modelCopy('browser_step', payload, counter()) as typeof payload;
    expect(hasHidden(JSON.stringify(copy))).toBe(false);
    expect(copy.status).toBe('ok');
    expect(copy.nested).toEqual({ list: ['ab', 7, true, null], deeper: { note: 'xy' } });
    expect(copy.observation).toContain('title="Example Whey 2 lb"');
  });

  it('the hidden-character class is written with escapes only', () => {
    expect(/^[\x20-\x7E]*$/.test(HIDDEN_CHARACTERS.source)).toBe(true);
  });

  it('every code point that the earlier, longer class stripped is still stripped', () => {
    const earlierRanges: readonly (readonly [number, number])[] = [
      [0x00AD, 0x00AD], [0x034F, 0x034F], [0x061C, 0x061C], [0x115F, 0x1160], [0x200E, 0x200F], [0x202A, 0x202E],
      [0x2066, 0x2069], [0x3164, 0x3164], [0xE000, 0xF8FF], [0xFE00, 0xFE0F], [0xFFA0, 0xFFA0], [0xE0000, 0xE007F],
      [0xE0100, 0xE01EF], [0xF0000, 0x10FFFF],
    ];
    const ignorable = /^\p{Default_Ignorable_Code_Point}$/u;
    const kept: string[] = [];
    for (let cp = 0; cp <= 0x10FFFF; cp += 1) {
      const ch = String.fromCodePoint(cp);
      const strippedBefore = ignorable.test(ch) || earlierRanges.some(([first, last]) => cp >= first && cp <= last);
      if (strippedBefore && ch.replace(HIDDEN_CHARACTERS, '') !== '') kept.push(cp.toString(16));
    }
    expect(kept).toEqual([]);
  });

  it('soft hyphen, Hangul fillers, the grapheme joiner and variation selectors leave the copy', () => {
    const copy = modelCopy('browser_step', { note: `Wh${MISSED.join('')}ey` }, counter());
    expect(copy).toEqual({ note: 'Whey' });
  });

  it('url, page.url and confirmation.url lose the query string and the fragment (secrets in the url)', () => {
    const url = 'https://blinkit.com/prn/whey/prid/123?session=SECRET&otp=999#pay';
    const step = modelCopy('browser_step', { url }, counter());
    const handoff = modelCopy('request_handoff', { outcome: 'resolved', page: { url } }, counter());
    const payment = modelCopy('stop_at_payment', { outcome: 'abandoned', confirmation: { url } }, counter());
    expect(JSON.stringify([step, handoff, payment])).not.toMatch(/SECRET|otp|#pay|\?/);
    expect(step).toEqual({ url: 'https://blinkit.com/prn/whey/prid/123' });
    expect(handoff).toEqual({ outcome: 'resolved', page: { url: 'https://blinkit.com/prn/whey/prid/123' } });
    expect(payment).toEqual({ outcome: 'abandoned', confirmation: { url: 'https://blinkit.com/prn/whey/prid/123' } });
  });

  it('keeps ordinary non-ASCII text', () => {
    const copy = modelCopy('browser_step', { note: '₹2,499 · नमस्ते · 🍌 · é' }, counter());
    expect(copy).toEqual({ note: '₹2,499 · नमस्ते · 🍌 · é' });
  });

  it('observation, page.observation and confirmation.observation each get their own wrapper', () => {
    const nonce = counter();
    const step = modelCopy('browser_step', { observation: PAGE_TEXT, url: 'https://shop.example/p/whey' }, nonce) as Record<string, unknown>;
    const start = modelCopy('start_purchase_task', { status: 'started', page: { observation: PAGE_TEXT } }, nonce) as { page: { observation: string } };
    const handoff = modelCopy('request_handoff', { outcome: 'resolved', page: { observation: PAGE_TEXT } }, nonce) as { page: { observation: string } };
    const payment = modelCopy('stop_at_payment', { outcome: 'confirmation_seen', confirmation: { observation: PAGE_TEXT } }, nonce) as { confirmation: { observation: string } };
    const wrapped = [step['observation'] as string, start.page.observation, handoff.page.observation, payment.confirmation.observation];
    const nonces = wrapped.map((text) => /^<page-data nonce="([0-9a-f]{16})">\n/.exec(text)?.[1]);
    expect(nonces).toEqual(['0000000000000001', '0000000000000002', '0000000000000003', '0000000000000004']);
    for (const text of wrapped) {
      expect(text.endsWith('</page-data>')).toBe(true);
      expect(text).not.toContain('<<PAGE>>');
    }
    expect(step['url']).toBe('https://shop.example/p/whey');
  });

  it('an empty observation stays empty and takes no wrapper', () => {
    expect(modelCopy('browser_step', { observation: '' }, counter())).toEqual({ observation: '' });
  });

  it('a late note is sanitized', () => {
    const note = lateNoteText({ outcome: `resolved${HIDDEN_RUN}`, user_ms: 10 });
    expect(hasHidden(note)).toBe(false);
    expect(note).toContain('"outcome":"resolved"');
  });
});

function toolMessages(call: ModelCall | undefined): string[] {
  return call?.input.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)) ?? [];
}

async function storedResult(id: string, tool_use_id: string): Promise<unknown> {
  return inChat(id, (ctx) => {
    const call = new CallLedger(ctx.storage).get(tool_use_id);
    const content = call?.result_seq === null || call === undefined ? undefined : new ChatStore(ctx.storage).getContentJson(call.result_seq);
    return content === undefined ? undefined : JSON.parse(content) as unknown;
  });
}

describe('the stored Start and device results (N14-D34)', () => {
  it('the Start result is stored through modelCopy', async () => {
    const r = await runningTask([]);
    const stored = await storedResult(r.id, r.task.start_id) as Array<{ type: string; tool_use_id: string; content: Array<{ type: string; json: Record<string, unknown> }> }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ type: 'tool_result', tool_use_id: r.task.start_id });
    const json = stored[0]!.content[0]!.json as { status: string; target_id: string; page: Record<string, unknown> };
    expect(stored[0]!.content[0]!.type).toBe('json');
    expect(json).toMatchObject({ status: 'started', target_id: expect.any(String) });
    expect(String(json.page['observation'])).toMatch(/^<page-data nonce="[0-9a-f]{16}">\n\[page\]/);
    const { observation: _wrapped, ...rest } = json.page;
    const { observation: _raw, ...raw } = PAGE;
    expect(rest).toEqual(raw);
    await settleTurns(r.id);
  });

  it('the nonce stays stable across renders', async () => {
    const r = await runningTask([() => callsReply([{ name: 'browser_step', args: CALL_A }])]);
    const block = await nextDelivery(r.client);
    await exchange(r.client, deviceResult(r.task_id, block.id, RESULT_A), ['tool_result_ack']);
    await vi.waitFor(() => expect(r.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    const first = toolMessages(r.calls[0]);
    const second = toolMessages(r.calls[1]);
    const start = first.find((text) => text.includes('"status":"started"'));
    expect(start).toMatch(/<page-data nonce=\\"[0-9a-f]{16}\\">/);
    expect(second).toContain(start);
    await settleTurns(r.id);
  });

  it('the submission digest uses the raw frame', async () => {
    const r = await runningTask([() => callsReply([{ name: 'browser_step', args: CALL_A }])]);
    const block = await nextDelivery(r.client);
    const hidden = { ...RESULT_A, results: [{ ...RESULT_A.results[0]!, detail: 'Clicked​ the pack' }, ...RESULT_A.results.slice(1)] };
    const frame = deviceResult(r.task_id, block.id, hidden);
    expect(await exchange(r.client, frame, ['tool_result_ack'])).toMatchObject({ disposition: 'accepted' });
    expect(await exchange(r.client, { ...frame, turn_id: crypto.randomUUID() }, ['tool_result_ack', 'error'])).toMatchObject({ disposition: 'duplicate' });
    const stored = JSON.stringify(await storedResult(r.id, block.id));
    expect(stored).toContain('Clicked the pack');
    expect(hasHidden(stored)).toBe(false);
    await settleTurns(r.id);
  });

  it('replay and the public projection read the stored Start result', async () => {
    const r = await runningTask([]);
    await settleTurns(r.id);
    const out = await inChat(r.id, (ctx) => {
      const store = new ChatStore(ctx.storage);
      const ledger = new CallLedger(ctx.storage);
      return { projected: projectPublicMessages(store.listMessages(), ledger.listAll()), frames: replayFrames(store, ledger, 0).frames };
    });
    const isStart = (block: unknown): boolean => (block as { type?: string; tool_use_id?: string }).type === 'tool_result' && (block as { tool_use_id?: string }).tool_use_id === r.task.start_id;
    const projected = out.projected.flatMap((message) => message.content).find(isStart) as { content: Array<{ type: string; json: { status: string; page: { observation: string } } }> } | undefined;
    expect(projected?.content[0]).toMatchObject({ type: 'json', json: { status: 'started' } });
    expect(projected?.content[0]?.json.page.observation).toMatch(/^<page-data nonce=/);
    const replayed = out.frames.find((frame) => frame.type === 'block_end' && isStart(frame.block));
    expect(replayed).toBeDefined();
  });
});
