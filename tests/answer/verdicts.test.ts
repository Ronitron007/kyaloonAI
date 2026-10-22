import { describe, expect, it } from 'vitest';
import { isWellFormedUnicode } from '../../src/agent-contracts';
import {
  ConditionId, gateAnswer, parseAnswerCard, parsePublishAnswerArgs, withBlocks, type CardEvidence, type Condition, type FindResult, type PublishAnswerArgs,
  type Verdict,
} from '../../src/answer';
import { attr, crit, findId, product, wheyResult } from './fixtures';

// RealDose design 2026-10-21-find-products-mvp, `mvp.publish_answer`: the verdicts of the model,
// the gate rules verdict_condition, verdict_evidence and items_empty, and the conditions of the card.

const SWEETENER = ConditionId.parse('no_artificial_sweetener');
const LAB = ConditionId.parse('lab_tested');
const ACME = product(1);
const BRAND_C = product(2);

const condition = (id: typeof SWEETENER, text: string, need: Condition['need']): Condition => ({ id, text, need, search: ['sucralose'] });
const row = (pointer: string, of: typeof SWEETENER, text: string, criterion: string | null = 'additive_profile'): CardEvidence => ({
  pointer, condition: of, criterion: criterion === null ? null : crit(criterion), text,
});

const NAMES_NONE = row('/criteria/4/facts/0', SWEETENER, 'The label names no sweetener.');
const CLAIMS_NONE = row('/criteria/4/claims/1', SWEETENER, 'quote: No artificial sweeteners | verdict: supported');
const NO_REPORT = row('/data_gaps/0', LAB, 'No lab report is published.', null);

/** wheyResult with a must condition and a prefer condition, and evidence rows on the Acme card only. */
function withConditions(conditions: Condition[] = [condition(SWEETENER, 'No artificial sweetener', 'must'), condition(LAB, 'Tested by a lab', 'prefer')]): FindResult {
  const base = wheyResult();
  return {
    ...base,
    request: { ...base.request, conditions },
    ranked: base.ranked.map((entry, i) => (i === 0 ? { ...entry, card: { ...entry.card, evidence: [NAMES_NONE, CLAIMS_NONE, NO_REPORT] } } : entry)),
  };
}

const verdict = (of: typeof SWEETENER, value: Verdict['verdict'], evidence: string[] = []): Verdict => ({ condition: of, verdict: value, evidence });

function answer(items: PublishAnswerArgs['items'], change: Partial<PublishAnswerArgs> = {}): PublishAnswerArgs {
  return { find_id: findId('find_1'), headline: 'Acme Raw Whey Isolate names no sweetener.', items, notes: [], ...change };
}

const gate = (args: PublishAnswerArgs, result: FindResult = withConditions()) =>
  gateAnswer({ args, storedInThisChat: (id) => (id === result.find_id ? result : undefined) });
const failuresOf = (args: PublishAnswerArgs, result?: FindResult) => {
  const gated = gate(args, result);
  return gated.ok ? [] : gated.failures;
};
const conditionsOf = (args: PublishAnswerArgs, result?: FindResult) => {
  const gated = gate(args, result);
  return gated.ok ? gated.answer.items.map((item) => item.conditions) : gated.failures;
};

describe('PublishAnswerArgs: the verdicts of an item', () => {
  const base = { find_id: 'find_1', headline: 'One pick.', notes: [] };
  const item = (verdicts: unknown[]) => ({ ...base, items: [{ product_id: ACME, claims: [], verdicts }] });

  it('reads at most 5 verdicts, each with meets, fails or unknown and at most 2 pointers', () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ condition: `cond_${id}`, verdict: 'unknown', evidence: [] }));
    expect(parsePublishAnswerArgs(item(five)).ok).toBe(true);
    expect(parsePublishAnswerArgs(item([...five, { condition: 'cond_f', verdict: 'unknown', evidence: [] }]))).toEqual({
      ok: false, errors: [{ path: '/items/0/verdicts', message: 'Too big: expected array to have <=5 items' }],
    });
    expect(parsePublishAnswerArgs(item([{ condition: 'cond_a', verdict: 'meets', evidence: ['/a', '/b', '/c'] }]))).toEqual({
      ok: false, errors: [{ path: '/items/0/verdicts/0/evidence', message: 'Too big: expected array to have <=2 items' }],
    });
    expect(parsePublishAnswerArgs(item([{ condition: 'cond_a', verdict: 'likely', evidence: [] }])).ok).toBe(false);
    expect(parsePublishAnswerArgs(item([{ condition: 'No sweetener', verdict: 'unknown', evidence: [] }])).ok).toBe(false);
  });

  it('needs the verdicts of each item, as it needs its claims', () => {
    expect(parsePublishAnswerArgs({ ...base, items: [{ product_id: ACME, claims: [] }] })).toEqual({
      ok: false, errors: [{ path: '/items/0/verdicts', message: 'Invalid input: expected array, received undefined' }],
    });
  });
});

describe('verdict_condition: a verdict names a condition of the stored request, once per item', () => {
  it('passes one verdict on each condition', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'meets', [NAMES_NONE.pointer]), verdict(LAB, 'unknown')] }]))).toEqual([]);
  });

  it('refuses a condition that the request does not hold, and names the ones that it holds', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(ConditionId.parse('vegan'), 'unknown')] }]))).toEqual([{
      rule: 'verdict_condition',
      detail: 'Item 1 has a verdict on "vegan", which is not a condition of the request. Its conditions are: no_artificial_sweetener, lab_tested.',
    }]);
  });

  it('refuses any verdict when the request has no conditions', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'unknown')] }]), withConditions([]))).toEqual([{
      rule: 'verdict_condition',
      detail: 'Item 1 has a verdict on "no_artificial_sweetener", but the request has no conditions. Leave its verdicts empty.',
    }]);
  });

  it('refuses a second verdict on one condition in one item, and passes it in another item', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'unknown'), verdict(SWEETENER, 'unknown')] }]))).toEqual([{
      rule: 'verdict_condition', detail: 'Item 1 has two verdicts on "no_artificial_sweetener". Give one verdict for each condition.',
    }]);
    expect(failuresOf(answer([
      { product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'unknown')] },
      { product_id: BRAND_C, claims: [], verdicts: [verdict(SWEETENER, 'unknown')] },
    ]))).toEqual([]);
  });
});

describe('verdict_evidence: meets and fails cite evidence of the card of that item', () => {
  it('passes meets and fails with a pointer of the card, and unknown with none', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'fails', [CLAIMS_NONE.pointer]), verdict(LAB, 'unknown')] }]))).toEqual([]);
  });

  it('refuses meets or fails with no pointer', () => {
    for (const value of ['meets', 'fails'] as const) {
      expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, value)] }]))).toEqual([{
        rule: 'verdict_evidence',
        detail: `Item 1 has the verdict ${value} on "no_artificial_sweetener" with no evidence. Cite at least one evidence pointer of its card, or give the verdict unknown.`,
      }]);
    }
  });

  it('refuses a pointer that is not an evidence row of the card of that item, also for unknown', () => {
    expect(failuresOf(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'meets', [NAMES_NONE.pointer, '/criteria/9/facts/9']), verdict(LAB, 'unknown', ['/score_one_liner'])] }]))).toEqual([
      {
        rule: 'verdict_evidence',
        detail: 'Item 1 cites "/criteria/9/facts/9" on "no_artificial_sweetener", which is not an evidence pointer on the card of Acme Raw Whey Isolate. Cite only pointers from the evidence of its card.',
      },
      {
        rule: 'verdict_evidence',
        detail: 'Item 1 cites "/score_one_liner" on "lab_tested", which is not an evidence pointer on the card of Acme Raw Whey Isolate. Cite only pointers from the evidence of its card.',
      },
    ]);
  });

  it('refuses a pointer of another card, and says so when the card has no evidence', () => {
    expect(failuresOf(answer([{ product_id: BRAND_C, claims: [], verdicts: [verdict(SWEETENER, 'meets', [NAMES_NONE.pointer])] }]))).toEqual([{
      rule: 'verdict_evidence',
      detail: 'Item 1 cites "/criteria/4/facts/0" on "no_artificial_sweetener", but the card of Brand C Whey 100% has no evidence. Give the verdict unknown with no evidence.',
    }]);
  });
});

describe('items_empty: zero items need no cards, or a must condition', () => {
  it('passes zero items when the request has a must condition that the model judged no card to meet', () => {
    const gated = gate(answer([], { headline: 'No product names its sweetener.' }));
    expect(gated.ok && [gated.answer.items, gated.answer.outcome]).toEqual([[], 'unknown']);
  });

  it('refuses zero items when the request has only prefer conditions and the result has cards', () => {
    expect(failuresOf(answer([], { headline: 'None fits.' }), withConditions([condition(LAB, 'Tested by a lab', 'prefer')]))).toEqual([{
      rule: 'items_empty', detail: 'The answer shows no product, but the result has 3 cards. Show at least one card.',
    }]);
  });

  it('passes zero items when the result has no cards', () => {
    expect(failuresOf(answer([], { headline: 'None fits.' }), { ...withConditions([]), ranked: [] })).toEqual([]);
  });
});

describe('the conditions of the answer card', () => {
  it('carry the label and need of the stored request, the verdict, and the text of each cited row, in request order', () => {
    const args = answer([
      { product_id: ACME, claims: [attr('protein_per_serving_g')], verdicts: [verdict(LAB, 'fails', [NO_REPORT.pointer]), verdict(SWEETENER, 'meets', [NAMES_NONE.pointer, CLAIMS_NONE.pointer])] },
    ]);
    expect(conditionsOf(args)).toEqual([[
      {
        id: 'no_artificial_sweetener', label: 'No artificial sweetener', need: 'must', verdict: 'meets',
        evidence: [
          { criterion: 'additive_profile', text: 'The label names no sweetener.' },
          { criterion: 'additive_profile', text: 'quote: No artificial sweeteners | verdict: supported' },
        ],
      },
      { id: 'lab_tested', label: 'Tested by a lab', need: 'prefer', verdict: 'fails', evidence: [{ criterion: null, text: 'No lab report is published.' }] },
    ]]);
  });

  it('shows a must condition with no verdict as unknown, and leaves out a prefer condition with no verdict', () => {
    expect(conditionsOf(answer([{ product_id: BRAND_C, claims: [], verdicts: [] }]))).toEqual([[
      { id: 'no_artificial_sweetener', label: 'No artificial sweetener', need: 'must', verdict: 'unknown', evidence: [] },
    ]]);
  });

  it('gives one entry for a pointer that a verdict cites twice, and one for two rows with the same criterion and text', () => {
    const twin = row('/criteria/4/facts/7', SWEETENER, NAMES_NONE.text);
    const base = withConditions();
    const result = { ...base, ranked: base.ranked.map((entry, i) => (i === 0 ? { ...entry, card: { ...entry.card, evidence: [...entry.card.evidence, twin] } } : entry)) };
    const args = answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'meets', [NAMES_NONE.pointer, NAMES_NONE.pointer])] }]);
    expect(conditionsOf(args, result)).toEqual([[
      { id: 'no_artificial_sweetener', label: 'No artificial sweetener', need: 'must', verdict: 'meets', evidence: [{ criterion: 'additive_profile', text: 'The label names no sweetener.' }] },
    ]]);
    const both = answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'meets', [NAMES_NONE.pointer, twin.pointer])] }]);
    const gated = gate(both, result);
    expect(gated.ok && gated.answer.items[0]?.conditions[0]?.evidence).toEqual([{ criterion: 'additive_profile', text: 'The label names no sweetener.' }]);
    expect(gated.ok && parseAnswerCard(withBlocks(gated.answer, new Map())).ok).toBe(true);
  });

  it('cuts an evidence text as find_products cuts it: one line, at most 300 UTF-16 units with the "…" inside, no split pair', () => {
    // 298 units, then a pair at units 299 and 300 that a cut after unit 299 would split.
    const pair = row('/criteria/4/claims/1', SWEETENER, `${'word '.repeat(59)}ab 😀${'x'.repeat(40)}`);
    const broken = row('/criteria/4/facts/0', SWEETENER, `Line one.\nLine two. ${'z'.repeat(400)}`);
    const base = withConditions();
    const result = { ...base, ranked: base.ranked.map((entry, i) => (i === 0 ? { ...entry, card: { ...entry.card, evidence: [broken, pair] } } : entry)) };
    const gated = gate(answer([{ product_id: ACME, claims: [], verdicts: [verdict(SWEETENER, 'meets', [broken.pointer, pair.pointer])] }]), result);
    const texts = gated.ok ? gated.answer.items[0]?.conditions[0]?.evidence.map((entry) => entry.text) ?? [] : [];
    expect(texts).toEqual(['Line one. Line two.…', `${'word '.repeat(59)}ab…`]);
    expect(texts.every((text) => text.length <= 300 && isWellFormedUnicode(text))).toBe(true);
    expect(gated.ok && parseAnswerCard(withBlocks(gated.answer, new Map())).ok).toBe(true);
  });
});
