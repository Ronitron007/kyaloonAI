import { describe, expect, it } from 'vitest';
import { buildCard, type FactState, type Hit, type ResolvedRequest } from '../../src/answer';
import { amount, attr, coll, pack, paise, pop, product, unit, vocab } from './fixtures';

const request: ResolvedRequest = {
  collections: [{ id: coll('type:whey-protein'), need: 'must' }],
  constraints: [
    { attribute: attr('price_per_pack'), op: 'lte', value: amount(200000, 'paise'), need: 'must' },
    { attribute: attr('protein_per_serving_g'), op: 'gte', value: amount(25, 'g'), need: 'prefer' },
    { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
  ],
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
    expect(buildCard({ hit, product: product1, facts, attributes, request, displayed })).toEqual({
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
      },
    });
  });

  it('shows at most 8 facts', () => {
    const codes = Array.from({ length: 10 }, (_, i) => attr(`fact_${i}`));
    const facts = new Map(codes.map((code, i) => [code, g(i)] as const));
    const built = buildCard({ hit, product: product1, facts, attributes, request: { ...request, constraints: [] }, displayed: codes });
    expect(built.ok && built.card.facts.map((fact) => fact.attribute)).toEqual(codes.slice(0, 8));
  });

  it('uses the code as the label when the attribute has no label', () => {
    const built = buildCard({ hit, product: product1, facts: new Map([[attr('fiber_g'), g(2)]]), attributes, request: { ...request, constraints: [] }, displayed: [attr('fiber_g')] });
    expect(built.ok && built.card.facts).toEqual([{ attribute: 'fiber_g', label: 'fiber_g', value: { shape: 'amount', num: 2, unit: 'g' }, comparator: 'eq' }]);
  });

  it('never builds a card for a held product', () => {
    const held: Hit = { ...hit, health: [{ population: pop('pregnant-lactating'), result: 'held' }, { population: pop('blood_thinners'), result: 'passes' }] };
    expect(buildCard({ hit: held, product: product1, facts: new Map(), attributes, request, displayed: [] })).toEqual({ ok: false, held: ['pregnant-lactating'] });
  });
});
