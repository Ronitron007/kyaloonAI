import {
  AllergenCode, AttributeCode, BlockId, CollectionId, CriterionCode, DietCode, FindId, PackId, Paise, Population, ProductId, ScaleId, UnitCode,
  VocabularyId, type CategoryContext, type FindResult,
} from '../../src/answer';

export const attr = (code: string) => AttributeCode.parse(code);
export const unit = (code: string) => UnitCode.parse(code);
export const crit = (code: string) => CriterionCode.parse(code);
export const coll = (id: string) => CollectionId.parse(id);
export const pop = (code: string) => Population.parse(code);
export const scale = (id: string) => ScaleId.parse(id);
export const vocab = (id: string) => VocabularyId.parse(id);
export const paise = (value: number) => Paise.parse(value);
export const findId = (id: string) => FindId.parse(id);
export const diet = (code: string) => DietCode.parse(code);
export const allergen = (code: string) => AllergenCode.parse(code);

const uuid = (n: number, prefix: string) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const product = (n: number) => ProductId.parse(uuid(n, '1a'));
export const pack = (n: number) => PackId.parse(uuid(n, '2b'));
export const block = (n: number) => BlockId.parse(uuid(n, '3c'));

export const amount = (num: number, code: string) => ({ shape: 'amount' as const, num, unit: unit(code) });
export const range = (low: number | undefined, high: number | undefined, code: string) => ({
  shape: 'range' as const,
  ...(low === undefined ? {} : { low }),
  ...(high === undefined ? {} : { high }),
  unit: unit(code),
});

export function wheyContext(): CategoryContext {
  return [
    {
      collection: { id: coll('type:whey-protein'), kind: 'type', name: 'Whey Protein', description: 'Protein powder made from milk whey.', parent: coll('type:protein-supplements') },
      score: 1,
      match: { name: 'exact', name_score: 1, product_score: 0.98, matched_products: 94 },
      catalog: { products: 95, brands: 33, price_inr: { min: 799, median: 3299, max: 13699 } },
      fields: [
        { code: attr('price_per_pack'), label: 'Price per pack', kind: 'amount', unit: unit('paise'), filterable: true, comparable: true },
        { code: attr('price_per_serving'), label: 'Price per serving', kind: 'amount', unit: unit('paise'), per: 'per_serving', filterable: true, comparable: true },
        { code: attr('protein_per_serving_g'), label: 'Protein per serving', kind: 'amount', unit: unit('g'), per: 'per_serving', filterable: true, comparable: true },
        { code: attr('protein_share_of_powder'), label: 'Protein share of the powder', kind: 'ratio', unit: unit('%'), filterable: false, comparable: true },
        { code: attr('whey_form'), label: 'Whey form', kind: 'choice', values: ['concentrate', 'isolate', 'hydrolysed', 'blend'], filterable: true, comparable: false },
        { code: attr('diet_vegetarian'), label: 'Vegetarian', kind: 'flag', filterable: true, comparable: false },
        { code: attr('allergen_milk'), label: 'Contains milk', kind: 'flag', filterable: true, comparable: false },
      ],
      criteria: [
        { code: crit('dosage'), weight: 0.32 },
        { code: crit('form'), weight: 0.2 },
        { code: crit('safety_interactions'), weight: 0.16 },
        { code: crit('formulation_cofactors'), weight: 0.12 },
        { code: crit('additive_profile'), weight: 0.1 },
        { code: crit('communication'), weight: 0.1 },
      ],
      related: [
        { id: coll('type:protein-supplements'), name: 'Protein Supplements', relation: 'parent' },
        { id: coll('type:yeast-protein'), name: 'Yeast Protein', relation: 'sibling' },
        { id: coll('ingredient:whey-protein'), name: 'Any product with whey', relation: 'ingredient' },
      ],
      vocabulary: {
        tags: [{ tag: 'vegetarian', products: 80 }, { tag: 'third-party-tested', products: 41 }],
        keywords: [{ group: 'sweetener', values: [{ keyword: 'sweetener-sucralose', products: 52 }, { keyword: 'sweetener-stevia', products: 9 }] }],
        matched_keywords: [],
      },
    },
  ];
}

const flagFact = (attribute: string, on: boolean) => ({ attribute: attr(attribute), label: attribute, value: { shape: 'flag' as const, on }, comparator: 'eq' as const });
const gramsFact = (attribute: string, label: string, num: number, comparator: 'eq' | 'lt' = 'eq') =>
  ({ attribute: attr(attribute), label, unit: unit('g'), value: amount(num, 'g'), comparator });

export function wheyResult(): FindResult {
  return {
    find_id: findId('find_1'),
    context: wheyContext(),
    request: {
      collections: [{ id: coll('type:whey-protein'), need: 'must' }],
      constraints: [
        { attribute: attr('price_per_pack'), op: 'lte', value: amount(200000, 'paise'), need: 'must' },
        { attribute: attr('diet_vegetarian'), op: 'eq', value: { shape: 'flag', on: true }, need: 'must' },
        { attribute: attr('protein_per_serving_g'), op: 'gte', value: amount(25, 'g'), need: 'prefer' },
      ],
      conditions: [],
      text: null,
      objective: { kind: 'best_fit' },
      tilts: [],
      mentions: [],
      unresolved: [],
      populations: [],
    },
    complete: true,
    unfound_mentions: [],
    ranked: [
      {
        card: {
          product_id: product(1), name: 'Acme Raw Whey Isolate', brand: 'Acme', pack: { id: pack(1), size: '1 kg' }, lane: 'match',
          reasons: [{ collection: coll('type:whey-protein'), via: 'type' }],
          constraints: [
            { attribute: attr('price_per_pack'), outcome: 'meets' },
            { attribute: attr('diet_vegetarian'), outcome: 'meets' },
            { attribute: attr('protein_per_serving_g'), outcome: 'meets' },
          ],
          health: [], price: { paise: paise(184900), status: 'ok', age_h: 3 }, fit: 0.756, eval_final: 7.6,
          facts: [gramsFact('protein_per_serving_g', 'Protein per serving', 27), flagFact('diet_vegetarian', true), gramsFact('sugar_g', 'Sugar per serving', 1, 'lt')],
          evidence: [],
        },
        candidate_blocks: [block(1), block(2)],
      },
      {
        card: {
          product_id: product(2), name: 'Brand C Whey 100%', brand: 'Brand C', pack: { id: pack(2), size: '1 kg' }, lane: 'unknown',
          reasons: [{ collection: coll('type:whey-protein'), via: 'type' }],
          constraints: [
            { attribute: attr('price_per_pack'), outcome: 'meets' },
            { attribute: attr('diet_vegetarian'), outcome: 'unknown', reason: 'not_reported' },
            { attribute: attr('protein_per_serving_g'), outcome: 'meets' },
          ],
          health: [], price: { paise: paise(149900), status: 'ok', age_h: 5 }, fit: 0.7, eval_final: 7,
          facts: [gramsFact('protein_per_serving_g', 'Protein per serving', 25.5)],
          evidence: [],
        },
        candidate_blocks: [block(3)],
      },
      {
        card: {
          product_id: product(3), name: 'Brand D Whey', brand: 'Brand D', pack: { id: pack(3), size: '2 kg' }, lane: 'unknown',
          reasons: [{ collection: coll('type:whey-protein'), via: 'type' }],
          constraints: [
            { attribute: attr('price_per_pack'), outcome: 'unknown', reason: 'stale' },
            { attribute: attr('diet_vegetarian'), outcome: 'meets' },
            { attribute: attr('protein_per_serving_g'), outcome: 'fails' },
          ],
          health: [], price: { paise: paise(199950), status: 'stale', age_h: 216 }, fit: 0.65, eval_final: 6.5,
          facts: [gramsFact('protein_per_serving_g', 'Protein per serving', 24), flagFact('diet_vegetarian', true)],
          evidence: [],
        },
        candidate_blocks: [],
      },
    ],
    left_out: [{ reason: 'over ₹2,000', count: 4, kind: 'checked' }, { reason: 'held for pregnancy', count: 1, kind: 'checked' }],
    dropped_rows: 0,
  };
}
