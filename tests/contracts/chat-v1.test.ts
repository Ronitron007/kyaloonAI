import { describe, expect, it } from 'vitest';
import {
  MAX_TOOL_INPUT_BYTES,
  normalizeDirectUserMsg,
  parseContract,
  utf8ByteLength,
  validateHumanAnswer,
  type DirectUserMsg,
  type MultipleChoiceQuestionsInput,
  type SchemaName,
} from '../../src/agent-contracts';
import { ANSWER_CARD } from './samples';

function errorsOf(name: SchemaName, value: unknown) {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
}

const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TEXT = { type: 'text', text: 'Which whey is best?' } as const;
const M1 = { id: 'p1', type: 'product', label: 'Example Whey' } as const;
const MENTIONS = { type: 'mentions', v: 1, items: [M1] } as const;
const HASH = `sha256:${'b'.repeat(64)}`;
const PROTEIN = { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 27, unit: 'g' }, comparator: 'eq' } as const;

const cardWithItem = (index: number, change: object) => ({
  ...ANSWER_CARD,
  items: ANSWER_CARD.items.map((item, i) => (i === index ? { ...item, ...change } : item)),
});
const NO_SWEETENER = {
  id: 'no_artificial_sweetener',
  label: 'No artificial sweetener',
  need: 'must',
  verdict: 'meets',
  evidence: [{ criterion: 'additive_profile', text: 'Sweetener: none named on the label.' }],
} as const;
const withCondition = (change: object) => cardWithItem(0, { conditions: [{ ...NO_SWEETENER, ...change }] });

describe('direct v1 client frames', () => {
  it('accepts a user message with text and one mentions block', () => {
    expect(parseContract('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [TEXT, MENTIONS] }).ok).toBe(true);
  });

  it('user_msg needs a non-blank text block', () => {
    expect(errorsOf('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [{ type: 'text', text: '   ' }] }))
      .toContainEqual({ code: 'invalid_format', path: '/content', rule: 'shape.DirectUserMsg.content' });
    expect(parseContract('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [MENTIONS] }).ok).toBe(false);
  });

  it('user_msg takes at most one mentions block', () => {
    expect(errorsOf('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [TEXT, MENTIONS, MENTIONS] }))
      .toContainEqual({ code: 'out_of_bounds', path: '/content', rule: 'shape.DirectUserMsg.content' });
  });

  it('user_msg takes at most 16 text blocks and 8,000 text units', () => {
    const many = Array.from({ length: 17 }, () => TEXT);
    expect(errorsOf('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: many })).toContainEqual(
      { code: 'out_of_bounds', path: '/content', rule: 'shape.DirectUserMsg.content' },
    );
    const long = [{ type: 'text', text: 'a'.repeat(4000) }, { type: 'text', text: 'b'.repeat(4001) }];
    expect(parseContract('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: long }).ok).toBe(false);
  });

  it('a mention needs a product or category type and bounded id and label', () => {
    expect(parseContract('MentionsBlock', { type: 'mentions', v: 1, items: [{ ...M1, type: 'brand' }] }).ok).toBe(false);
    expect(parseContract('MentionsBlock', { type: 'mentions', v: 1, items: [{ ...M1, id: 'x'.repeat(257) }] }).ok).toBe(false);
    expect(parseContract('MentionsBlock', { type: 'mentions', v: 1, items: Array.from({ length: 11 }, () => M1) }).ok).toBe(false);
  });

  it('duplicate mentions keep the first item', () => {
    const frame: DirectUserMsg = {
      type: 'user_msg',
      turn_id: UUID,
      content: [TEXT, { type: 'mentions', v: 1, items: [M1, { ...M1, label: 'other' }, { id: 'c1', type: 'category', label: 'Whey' }] }],
    };
    expect(normalizeDirectUserMsg(frame).content[1]).toEqual({
      type: 'mentions',
      v: 1,
      items: [M1, { id: 'c1', type: 'category', label: 'Whey' }],
    });
  });

  it('resume takes a cursor and an optional uuid turn id, nothing else', () => {
    expect(parseContract('DirectResume', { type: 'resume', last_seq: 4 }).ok).toBe(true);
    expect(parseContract('DirectResume', { type: 'resume', last_seq: 4, turn_id: UUID }).ok).toBe(true);
    expect(parseContract('DirectResume', { type: 'resume', last_seq: -1 }).ok).toBe(false);
    expect(errorsOf('DirectResume', { type: 'resume', last_seq: 4, agent: {} })).toEqual([
      { code: 'unknown_key', path: '', rule: 'shape.DirectResume.$' },
    ]);
  });

  it('the MCQ result envelope has one nested block with matching tool ids', () => {
    const frame = (nested: string) => ({
      type: 'tool_result',
      turn_id: UUID,
      tool_use_id: 'toolu_1',
      content: [{ type: 'tool_result', tool_use_id: nested, content: [{ type: 'json', json: { answers: [{ question_text: 'Diet?', selected: ['veg'] }] } }] }],
    });
    expect(parseContract('DirectToolResultFrame', frame('toolu_1')).ok).toBe(true);
    expect(errorsOf('DirectToolResultFrame', frame('toolu_2'))).toContainEqual(
      { code: 'context_mismatch', path: '/content/0/tool_use_id', rule: 'I01' },
    );
  });

  it('the v1 client union refuses a frame type it does not know', () => {
    expect(errorsOf('DirectChatClientFrame', { type: 'render_ack', tool_use_id: 'toolu_1' })).toEqual([
      { code: 'invalid_type', path: '/type', rule: 'shape.DirectChatClientFrame.type' },
    ]);
  });
});

describe('MCQ questions and answers (I02)', () => {
  const call: MultipleChoiceQuestionsInput = {
    title: 'Goal',
    questions: [
      { question_text: 'Diet?', options: ['veg', 'non-veg'] },
      { question_text: 'Budget?', options: ['low', 'high'], multi_select: true },
    ],
  };

  it('a full or a skipped answer in the same order passes', () => {
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['veg'] }, { question_text: 'Budget?', selected: [] }] })).toEqual([]);
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: [] }, { question_text: 'Budget?', selected: ['low', 'high'] }] })).toEqual([]);
  });

  it('reordered, missing or extra answers fail', () => {
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Budget?', selected: [] }, { question_text: 'Diet?', selected: ['veg'] }] }))
      .toContainEqual({ code: 'context_mismatch', path: '/answers/0/question_text', rule: 'I02' });
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['veg'] }] }))
      .toEqual([{ code: 'context_mismatch', path: '/answers', rule: 'I02' }]);
  });

  it('a wrong option, a duplicate selection and two selections for single-select fail', () => {
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['vegan'] }, { question_text: 'Budget?', selected: [] }] }))
      .toEqual([{ code: 'context_mismatch', path: '/answers/0/selected/0', rule: 'I02' }]);
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: [] }, { question_text: 'Budget?', selected: ['low', 'low'] }] }))
      .toEqual([{ code: 'context_mismatch', path: '/answers/1/selected/1', rule: 'I02' }]);
    expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['veg', 'non-veg'] }, { question_text: 'Budget?', selected: [] }] }))
      .toEqual([{ code: 'context_mismatch', path: '/answers/0/selected', rule: 'I02' }]);
  });

  it('question options are distinct and the card has 1..4 questions', () => {
    expect(parseContract('MultipleChoiceQuestionsInput', { title: 'T', questions: [{ question_text: 'Q', options: ['a', 'a'] }] }).ok).toBe(false);
    expect(parseContract('MultipleChoiceQuestionsInput', { title: 'T', questions: [] }).ok).toBe(false);
    expect(parseContract('MultipleChoiceQuestionsInput', { title: 'T', questions: [{ question_text: 'Q', options: Array.from({ length: 11 }, (_, i) => `o${i}`) }] }).ok).toBe(false);
  });
});

describe('v1 server frames', () => {
  it('a direct v1 socket may receive the durable ACK of an MCQ answer', () => {
    const ack = { type: 'tool_result_ack', turn_id: UUID, tool_use_id: 'tu_4_0', disposition: 'accepted', result_seq: 5 };
    expect(parseContract('ChatServerFrame', ack).ok).toBe(true);
    expect(parseContract('ChatServerFrame', { ...ack, disposition: 'rejected', result_seq: null, code: 'invalid_tool_result' }).ok).toBe(true);
    expect(parseContract('ChatServerFrame', { ...ack, disposition: 'rejected', result_seq: null }).ok).toBe(false);
  });

  it('session_ready takes an optional agent advertisement', () => {
    const ready = { type: 'session_ready', protocol: 1, connection_id: UUID, expires_at: 1_790_000_000 };
    expect(parseContract('SessionReady', ready).ok).toBe(true);
    expect(parseContract('SessionReady', { ...ready, agent: { protocol: 1, contracts: { name: 'agent-contracts', major: 1, hash: HASH } } }).ok).toBe(true);
    // A newer advertisement still parses, so an older app keeps ordinary chat (spec 14.2).
    expect(parseContract('SessionReady', { ...ready, agent: { protocol: 2, contracts: { name: 'agent-contracts', major: 1, hash: HASH } } }).ok).toBe(true);
    expect(parseContract('SessionReady', { ...ready, agent: { protocol: 0, contracts: { name: 'agent-contracts', major: 1, hash: HASH } } }).ok).toBe(false);
  });

  it('the v1 server union refuses buying keys', () => {
    expect(parseContract('ChatServerFrame', { type: 'block_end', seq: 3, block: { type: 'text', text: 'hi' } }).ok).toBe(true);
    expect(parseContract('ChatServerFrame', { type: 'block_end', seq: 3, block: { type: 'text', text: 'hi' }, replay: true }).ok).toBe(false);
    expect(parseContract('ChatServerFrame', { type: 'turn_end', turn_id: UUID, seq: 9, resume_seq: 8, reason: 'completed' }).ok).toBe(false);
  });

  it('replay keeps the public MCQ answer block', () => {
    const block = { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'json', json: { answers: [] } }] };
    expect(parseContract('ChatServerFrame', { type: 'block_end', seq: 5, block }).ok).toBe(true);
  });

  it('an error frame has a known code and a bounded message', () => {
    expect(parseContract('ChatErrorFrame', { type: 'error', code: 'turn_conflict', message: 'This turn is already in use.' }).ok).toBe(true);
    expect(parseContract('ChatErrorFrame', { type: 'error', code: 'task_busy', message: 'x' }).ok).toBe(false);
    expect(parseContract('ChatErrorFrame', { type: 'error', code: 'internal_error', message: 'x'.repeat(301) }).ok).toBe(false);
  });

  it('resume_complete keeps its v1 shape', () => {
    const done = { type: 'resume_complete', replayed_through: 9, resume_seq: 8, turn: { turn_id: UUID, status: 'running' } };
    expect(parseContract('ResumeComplete', done).ok).toBe(true);
    expect(parseContract('ResumeComplete', { ...done, turn: null }).ok).toBe(true);
    expect(parseContract('ResumeComplete', { ...done, turn: { turn_id: UUID, status: 'stuck' } }).ok).toBe(false);
  });

  it('a live tool_use block is at most 32 KiB, and a v1 frame also reads an old card', () => {
    const block = (input: unknown) => ({ type: 'tool_use', id: 'toolu_1', name: 'render_products', input });
    expect(parseContract('ToolUseBlock', block({ products: [{ id: 'p1' }] })).ok).toBe(true);
    expect(parseContract('ToolUseBlock', block({ blob: 'x'.repeat(33_000) })).ok).toBe(false);
    expect(parseContract('ToolUseFrame', { type: 'tool_use', seq: 2, block: block({ blob: 'x'.repeat(33_000) }) }).ok).toBe(true);
  });
});

describe('legacy compatibility', () => {
  it('decodes the flat unsequenced activity event and the replay sentinel', () => {
    expect(parseContract('LegacyActivityEvent', { type: 'agent_activity', tool_use_id: 't1', name: 'search_products', label: 'Searching products', status: 'complete' }).ok).toBe(true);
    expect(parseContract('LegacyTurnEndSentinel', { type: 'turn_end', seq: 12 }).ok).toBe(true);
  });

  it('decodes render_ack and old tool_progress only as history', () => {
    expect(parseContract('LegacyClientFrame', { type: 'render_ack', tool_use_id: 't1' }).ok).toBe(true);
    expect(parseContract('LegacyToolProgressEvent', { type: 'tool_progress', lane: 'tool_rpc', tool_use_id: 't1', name: 'search_products', status: 'executing' }).ok).toBe(true);
  });

  it('an old stored card keeps fields beyond the new display caps', () => {
    const products = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, final_score: 4.1 }));
    expect(parseContract('HistoricalToolUse', { type: 'tool_use', id: 'toolu_old', name: 'show_product_comparison', input: { products, verdict: 'A' } }).ok).toBe(true);
    expect(parseContract('ShowProductComparisonInput', { products, verdict: 'A' }).ok).toBe(false);
  });
});

describe('public tool inputs', () => {
  it('show_product_comparison needs rubric_version and keeps extra product fields', () => {
    expect(parseContract('ShowProductComparisonInput', { verdict: 'A', products: [{ rubric_version: 'v3', final_score: 8.6, name: 'X' }] }).ok).toBe(true);
    expect(errorsOf('ShowProductComparisonInput', { verdict: 'A', products: [{ final_score: 8.6 }] })).toContainEqual(
      { code: 'invalid_type', path: '/products/0', rule: 'shape.ShowProductComparisonInput.products' },
    );
  });

  it('render_products takes 1..5 products with an id and optional highlights', () => {
    expect(parseContract('RenderProductsInput', { products: [{ id: 'p1', verdict: 'Good', highlights: [{ label: 'Protein', note: '24 g' }] }], layout: 'detail' }).ok).toBe(true);
    expect(parseContract('RenderProductsInput', { products: [] }).ok).toBe(false);
    expect(parseContract('RenderProductsInput', { products: [{ id: 'p1' }], layout: 'grid' }).ok).toBe(false);
  });

  it('show_supplement_suggestions is a map of at most 30 entries', () => {
    expect(parseContract('ShowSupplementSuggestionsInput', { supplements: { creatine: 'For strength' } }).ok).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`s${i}`, 'x']));
    expect(parseContract('ShowSupplementSuggestionsInput', { supplements: many }).ok).toBe(false);
    expect(parseContract('ShowSupplementSuggestionsInput', JSON.parse('{"supplements":{"__proto__":"x"}}')).ok).toBe(false);
  });

  it('a server tool input is a bounded JSON object', () => {
    expect(parseContract('ServerToolInput', { category: 'whey-protein', limit: 5 }).ok).toBe(true);
    expect(parseContract('ServerToolInput', ['not', 'an', 'object']).ok).toBe(false);
  });

  it('render_answer_card takes the gated answer card', () => {
    expect(parseContract('RenderAnswerCardInput', ANSWER_CARD)).toEqual({ ok: true, value: ANSWER_CARD });
    const { outcome: _outcome, ...noOutcome } = ANSWER_CARD;
    // Zod reads a missing key as undefined, and undefined is not a member of the enum.
    expect(errorsOf('RenderAnswerCardInput', noOutcome)).toContainEqual(
      { code: 'invalid_format', path: '/outcome', rule: 'shape.RenderAnswerCardInput.outcome' },
    );
    expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { lane: 'excluded' }))).toContainEqual(
      { code: 'invalid_format', path: '/items/0/lane', rule: 'shape.RenderAnswerCardInput.items.lane' },
    );
    const { attribute: _attribute, ...noAttribute } = PROTEIN;
    expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { claims: [noAttribute] }))).toContainEqual(
      { code: 'invalid_type', path: '/items/0/claims/0/attribute', rule: 'shape.RenderAnswerCardInput.items.claims.attribute' },
    );
  });

  it('the items of an answer card keep their rank, product and claim rules', () => {
    expect(errorsOf('RenderAnswerCardInput', cardWithItem(1, { rank: 3 }))).toEqual([
      { code: 'invalid_format', path: '/items/1/rank', rule: 'shape.RenderAnswerCardInput.items.rank' },
    ]);
    expect(errorsOf('RenderAnswerCardInput', cardWithItem(1, { product_id: '1a000000-0000-4000-8000-000000000001' }))).toEqual([
      { code: 'invalid_format', path: '/items/1/product_id', rule: 'shape.RenderAnswerCardInput.items.product_id' },
    ]);
    expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { claims: [PROTEIN, { ...PROTEIN, label: 'Protein' }] }))).toEqual([
      { code: 'invalid_format', path: '/items/0/claims/1/attribute', rule: 'shape.RenderAnswerCardInput.items.claims.attribute' },
    ]);
  });

  it('a bad value in an eq claim reports at the value, not at the claim', () => {
    const claimError = (value: object, at: string, code: string) => {
      expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { claims: [{ attribute: 'whey_form', label: 'Whey form', value, comparator: 'eq' }] }))).toEqual([
        { code, path: `/items/0/claims/0/value/${at}`, rule: `shape.RenderAnswerCardInput.items.claims.value.${at}` },
      ]);
    };
    claimError({ shape: 'flag', on: 'yes' }, 'on', 'invalid_type');
    claimError({ shape: 'choice', code: 'Isolate', of: 'whey_form' }, 'code', 'invalid_format');
    claimError({ shape: 'step', scale: 'testing', step: 'Batch tested' }, 'step', 'invalid_format');
  });

  it('a claim label and a left-out reason are one non-blank line', () => {
    for (const bad of ['   ', 'Protein\nper serving', 'Protein\u0000']) {
      expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { claims: [{ ...PROTEIN, label: bad }] }))).toEqual([
        { code: 'invalid_format', path: '/items/0/claims/0/label', rule: 'shape.RenderAnswerCardInput.items.claims.label' },
      ]);
      expect(errorsOf('RenderAnswerCardInput', { ...ANSWER_CARD, left_out: [{ reason: bad, count: 4 }] })).toEqual([
        { code: 'invalid_format', path: '/left_out/0/reason', rule: 'shape.RenderAnswerCardInput.left_out.reason' },
      ]);
    }
  });

  it('an answer item has a score of 0 to 10 or null', () => {
    for (const score of [0, 10, null]) expect(parseContract('RenderAnswerCardInput', cardWithItem(0, { eval_final: score })).ok).toBe(true);
    for (const score of [-0.1, 10.5]) {
      expect(errorsOf('RenderAnswerCardInput', cardWithItem(0, { eval_final: score }))).toEqual([
        { code: 'out_of_bounds', path: '/items/0/eval_final', rule: 'shape.RenderAnswerCardInput.items.eval_final' },
      ]);
    }
    const noScore = { ...ANSWER_CARD, items: ANSWER_CARD.items.map(({ eval_final: _score, ...item }) => item) };
    expect(errorsOf('RenderAnswerCardInput', noScore)).toContainEqual(
      { code: 'invalid_type', path: '/items/0/eval_final', rule: 'shape.RenderAnswerCardInput.items.eval_final' },
    );
  });

  it('a condition has a code, a one-line label, a need, a verdict and evidence lines of at most 300 units', () => {
    const card = withCondition({ evidence: [{ criterion: null, text: 'x'.repeat(300) }] });
    expect(parseContract('RenderAnswerCardInput', card)).toEqual({ ok: true, value: card });
    const conditionError = (change: object, code: string, at: string) => {
      const field = at.split('/').filter((part) => !/^\d+$/.test(part)).join('.');
      expect(errorsOf('RenderAnswerCardInput', withCondition(change))).toEqual([
        { code, path: `/items/0/conditions/0/${at}`, rule: `shape.RenderAnswerCardInput.items.conditions.${field}` },
      ]);
    };
    conditionError({ id: 'No sweetener' }, 'invalid_format', 'id');
    conditionError({ label: 'No\nsweetener' }, 'invalid_format', 'label');
    conditionError({ need: 'nice_to_have' }, 'invalid_format', 'need');
    conditionError({ evidence: [{ criterion: 'Additive profile', text: 'Sweetener: none.' }] }, 'invalid_format', 'evidence/0/criterion');
    conditionError({ evidence: [{ criterion: null, text: '   ' }] }, 'invalid_format', 'evidence/0/text');
    conditionError({ evidence: [{ criterion: null, text: 'x'.repeat(301) }] }, 'out_of_bounds', 'evidence/0/text');
  });

  it('a meets or fails verdict cites evidence, and an evidence entry occurs once in a condition', () => {
    for (const verdict of ['meets', 'fails']) {
      expect(errorsOf('RenderAnswerCardInput', withCondition({ verdict, evidence: [] }))).toEqual([
        { code: 'out_of_bounds', path: '/items/0/conditions/0/evidence', rule: 'shape.RenderAnswerCardInput.items.conditions.evidence' },
      ]);
    }
    expect(parseContract('RenderAnswerCardInput', withCondition({ verdict: 'unknown', evidence: [] })).ok).toBe(true);
    const [entry] = NO_SWEETENER.evidence;
    expect(errorsOf('RenderAnswerCardInput', withCondition({ evidence: [entry, { ...entry }] }))).toEqual([
      { code: 'invalid_format', path: '/items/0/conditions/0/evidence/1', rule: 'shape.RenderAnswerCardInput.items.conditions.evidence' },
    ]);
    expect(parseContract('RenderAnswerCardInput', withCondition({ evidence: [entry, { ...entry, criterion: null }] })).ok).toBe(true);
  });

  it('a condition id occurs once in an item, and may occur again in another item', () => {
    const twice = cardWithItem(0, { conditions: [NO_SWEETENER, { ...NO_SWEETENER, need: 'prefer' }] });
    expect(errorsOf('RenderAnswerCardInput', twice)).toEqual([
      { code: 'invalid_format', path: '/items/0/conditions/1/id', rule: 'shape.RenderAnswerCardInput.items.conditions.id' },
    ]);
    const onEach = { ...ANSWER_CARD, items: ANSWER_CARD.items.map((item) => ({ ...item, conditions: [NO_SWEETENER] })) };
    expect(parseContract('RenderAnswerCardInput', onEach).ok).toBe(true);
  });

  it('a card with every field but the claims at its limit fits a live frame, and the byte cap bounds a larger card', () => {
    const code = (head: string, n: number) => `${head}${String(n).padStart(63, '0')}`;
    const full = (char: string) => ({
      find_id: 'f'.repeat(64),
      outcome: 'unresolved_identity',
      headline: char.repeat(200),
      items: [1, 2, 3, 4, 5].map((rank) => ({
        product_id: `1a000000-0000-4000-8000-${String(rank).padStart(12, '0')}`,
        rank,
        lane: 'unknown',
        price: { paise: 100_000_000, status: 'unresolved', age_h: 12345.678 },
        health: [],
        claims: [],
        block: `3c000000-0000-4000-8000-${String(rank).padStart(12, '0')}`,
        eval_final: 9.99,
        conditions: [0, 1, 2, 3, 4].map((j) => ({
          id: code('c', j),
          label: char.repeat(200),
          need: 'prefer',
          verdict: 'unknown',
          evidence: [0, 1].map((k) => ({ criterion: code('k', k), text: char.repeat(300) })),
        })),
      })),
      left_out: [],
      notes: [char.repeat(200), char.repeat(200), char.repeat(200)],
    });
    const largest = full('x');
    expect(utf8ByteLength(JSON.stringify(largest))).toBeLessThanOrEqual(MAX_TOOL_INPUT_BYTES);
    expect(parseContract('RenderAnswerCardInput', largest)).toEqual({ ok: true, value: largest });
    // A live frame also holds the input to depth 8 and 100 keys per object.
    const frame = { type: 'tool_use', seq: 1, block: { type: 'tool_use', id: 'toolu_1', name: 'render_answer_card', input: largest } };
    expect(parseContract('AgentToolUseFrame', frame).ok).toBe(true);
    expect(errorsOf('RenderAnswerCardInput', full('é'))).toEqual([{ code: 'out_of_bounds', path: '', rule: 'shape.RenderAnswerCardInput.$' }]);
  });
});
