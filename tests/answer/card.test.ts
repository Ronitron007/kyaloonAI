import { describe, expect, it } from 'vitest';
import { isWellFormedUnicode } from '../../src/agent-contracts';
import { buildCard, cardEvidence, ConditionId, cutAtWord, type CardEvidence, type EvidenceHit, type FactState, type Hit, type ResolvedRequest } from '../../src/answer';
import { amount, attr, coll, crit, pack, paise, pop, product, unit, vocab } from './fixtures';

const request: ResolvedRequest = {
  collections: [{ id: coll('type:whey-protein'), need: 'must' }],
  constraints: [
    { attribute: attr('price_per_pack'), op: 'lte', value: amount(200000, 'paise'), need: 'must' },
    { attribute: attr('protein_per_serving_g'), op: 'gte', value: amount(25, 'g'), need: 'prefer' },
    { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
  ],
  conditions: [],
  text: null,
  objective: { kind: 'best_fit' },
  tilts: [],
  mentions: [],
  unresolved: [],
  populations: [pop('pregnant-lactating')],
};

const hit: Hit = {
  product_id: product(1),
  pack_id: pack(1),
  lane: 'match',
  reasons: [{ collection: coll('type:whey-protein'), via: 'type' }],
  constraints: [
    { attribute: attr('price_per_pack'), outcome: 'meets' },
    { attribute: attr('protein_per_serving_g'), outcome: 'meets' },
    { attribute: attr('diet_vegetarian'), outcome: 'meets' },
  ],
  health: [{ population: pop('pregnant-lactating'), result: 'caution' }],
  candidate_blocks: [],
  price: { paise: paise(184900), status: 'ok', age_h: 3 },
};

const product1 = { name: 'Acme Raw Whey Isolate', brand: 'Acme', pack: { id: pack(1), size: '1 kg' }, fit: 0.756, eval_final: 7.6 };

const g = (num: number): FactState => ({ state: 'valid', value: amount(num, 'g'), comparator: 'eq' });
const attributes = new Map([
  [attr('protein_per_serving_g'), { label: 'Protein per serving', unit: unit('g') }],
  [attr('diet_vegetarian'), { label: 'Vegetarian' }],
  [attr('whey_form'), { label: 'Whey form' }],
  [attr('sugar_g'), { label: 'Sugar per serving', unit: unit('g') }],
]);

describe('buildCard', () => {
  it('lists the request\'s fields first, then the displayed ones, valid facts only', () => {
    const facts = new Map<ReturnType<typeof attr>, FactState>([
      [attr('protein_per_serving_g'), g(27)],
      [attr('diet_vegetarian'), { state: 'valid', value: { shape: 'flag', on: true }, comparator: 'eq' }],
      [attr('whey_form'), { state: 'valid', value: { shape: 'choice', code: 'isolate', of: vocab('whey_form') }, comparator: 'eq' }],
      [attr('sugar_g'), { state: 'valid', value: amount(1, 'g'), comparator: 'lt' }],
      [attr('lactose_g'), { state: 'stale', value: amount(0.3, 'g'), comparator: 'eq', as_of: '2026-08-01T00:00:00Z' }],
      [attr('protein_share_of_powder'), { state: 'conflict', claims: [] }],
    ]);
    const displayed = [attr('whey_form'), attr('lactose_g'), attr('protein_per_serving_g'), attr('protein_share_of_powder'), attr('sugar_g')];
    const evidence: CardEvidence[] = [{ pointer: '/criteria/3/facts/0', condition: ConditionId.parse('no_sucralose'), criterion: crit('additive_profile'), text: 'No sucralose on the label.' }];
    expect(buildCard({ hit, product: product1, facts, attributes, request, displayed, evidence })).toEqual({
      ok: true,
      card: {
        product_id: product(1),
        name: 'Acme Raw Whey Isolate',
        brand: 'Acme',
        pack: { id: pack(1), size: '1 kg' },
        lane: 'match',
        reasons: [{ collection: 'type:whey-protein', via: 'type' }],
        constraints: hit.constraints,
        health: [{ population: 'pregnant-lactating', result: 'caution' }],
        price: { paise: 184900, status: 'ok', age_h: 3 },
        fit: 0.756,
        eval_final: 7.6,
        facts: [
          { attribute: 'protein_per_serving_g', label: 'Protein per serving', unit: 'g', value: { shape: 'amount', num: 27, unit: 'g' }, comparator: 'eq' },
          { attribute: 'diet_vegetarian', label: 'Vegetarian', value: { shape: 'flag', on: true }, comparator: 'eq' },
          { attribute: 'whey_form', label: 'Whey form', value: { shape: 'choice', code: 'isolate', of: 'whey_form' }, comparator: 'eq' },
          { attribute: 'sugar_g', label: 'Sugar per serving', unit: 'g', value: { shape: 'amount', num: 1, unit: 'g' }, comparator: 'lt' },
        ],
        evidence: [{ pointer: '/criteria/3/facts/0', condition: 'no_sucralose', criterion: 'additive_profile', text: 'No sucralose on the label.' }],
      },
    });
  });

  it('shows at most 8 facts', () => {
    const codes = Array.from({ length: 10 }, (_, i) => attr(`fact_${i}`));
    const facts = new Map(codes.map((code, i) => [code, g(i)] as const));
    const built = buildCard({ hit, product: product1, facts, attributes, request: { ...request, constraints: [] }, displayed: codes, evidence: [] });
    expect(built.ok && built.card.facts.map((fact) => fact.attribute)).toEqual(codes.slice(0, 8));
  });

  it('uses the code as the label when the attribute has no label', () => {
    const built = buildCard({ hit, product: product1, facts: new Map([[attr('fiber_g'), g(2)]]), attributes, request: { ...request, constraints: [] }, displayed: [attr('fiber_g')], evidence: [] });
    expect(built.ok && built.card.facts).toEqual([{ attribute: 'fiber_g', label: 'fiber_g', value: { shape: 'amount', num: 2, unit: 'g' }, comparator: 'eq' }]);
  });

  it('never builds a card for a held product', () => {
    const held: Hit = { ...hit, health: [{ population: pop('pregnant-lactating'), result: 'held' }, { population: pop('blood_thinners'), result: 'passes' }] };
    expect(buildCard({ hit: held, product: product1, facts: new Map(), attributes, request, displayed: [], evidence: [] })).toEqual({ ok: false, held: ['pregnant-lactating'] });
  });
});

describe('cutAtWord', () => {
  it('keeps a text of at most 300 code units as it is', () => {
    const text = 'x'.repeat(300);
    expect(cutAtWord(text, 300)).toBe(text);
  });

  it('ends a longer text at the last whole word that fits, with "…" inside the limit', () => {
    // The first 299 code units end inside the word of b, so that word goes.
    expect(cutAtWord(`${'a'.repeat(290)} ${'b'.repeat(20)}`, 300)).toBe(`${'a'.repeat(290)}…`);
  });

  it('keeps a word that ends right at the cut', () => {
    const cut = cutAtWord(`${'a'.repeat(299)} tail`, 300);
    expect(cut).toBe(`${'a'.repeat(299)}…`);
    expect(cut.length).toBe(300);
  });

  it('cuts inside a first word that is longer than the limit', () => {
    expect(cutAtWord('y'.repeat(400), 300)).toBe(`${'y'.repeat(299)}…`);
  });

  it('never splits a surrogate pair, and counts UTF-16 code units as the contract does', () => {
    const text = `${'z'.repeat(298)}😀${'z'.repeat(20)}`;
    const cut = cutAtWord(text, 300);
    expect(cut).toBe(`${'z'.repeat(298)}…`);
    expect(cut.length).toBe(299);
    expect(isWellFormedUnicode(cut)).toBe(true);
  });
});

describe('cardEvidence', () => {
  const cond = (id: string) => ConditionId.parse(id);
  const hit = (condition: string, n: number, body = `Row ${n} of ${condition}.`): EvidenceHit => ({
    condition: cond(condition), pointer: `/criteria/${n}/facts/0`, criterion: crit('additive_profile'), body,
  });
  const conditions = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id: cond(id) }));

  it('keeps each condition in request order, its best rows first, at most 3 each', () => {
    const hits = [hit('b', 1), hit('a', 1), hit('a', 2), hit('a', 3), hit('a', 4)];
    expect(cardEvidence(hits, conditions).map((entry) => [entry.condition, entry.pointer])).toEqual([
      ['a', '/criteria/1/facts/0'], ['a', '/criteria/2/facts/0'], ['a', '/criteria/3/facts/0'], ['b', '/criteria/1/facts/0'],
    ]);
  });

  it('holds at most 12 rows: each condition gives its best row, then its second, then its third', () => {
    const hits = conditions.flatMap(({ id }) => [1, 2, 3].map((n) => hit(id, n)));
    const picked = cardEvidence(hits, conditions);
    expect(picked).toHaveLength(12);
    expect(picked.map((entry) => `${entry.condition}${entry.pointer.split('/')[2]}`)).toEqual([
      'a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1', 'c2', 'd1', 'd2', 'e1', 'e2',
    ]);
  });

  it('writes each body as one line, cut at 300 code units', () => {
    const body = `Line one.\nLine\ttwo. ${'word '.repeat(80)}`;
    const [entry] = cardEvidence([hit('a', 1, body)], conditions);
    expect(entry?.text.startsWith('Line one. Line two. word word')).toBe(true);
    expect(entry?.text.endsWith('word…')).toBe(true);
    expect(entry?.text.length).toBe(300);
  });

  it('leaves out a row of a condition that the request does not have', () => {
    expect(cardEvidence([hit('z', 1)], conditions)).toEqual([]);
  });
});
