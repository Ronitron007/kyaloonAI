import { z } from 'zod/v4';
import { JsonValue } from '../agent-contracts';
import { CONTEXT_THRESHOLDS } from './context_rank';
import { Paise } from './money';
import {
  AmountValue, AttributeCode, BlockId, CollectionId, ConditionId, Constraint, CriterionCode, FindId, FindProductsArgs, FlagValue, PackId, parseWith,
  Population, ProductId, RangeValue, RatioValue, ScaleId, SpanValue, UnitCode, ValueCode, VocabularyId, type Parsed,
} from './schema';

export const MAX_CARDS = 20;
export const MAX_CARD_FACTS = 8;
/** The newest find results that a chat keeps (`mvp.wiring`, the store). */
export const MAX_STORED_FINDS = 20;

export const Shape = z.enum(['amount', 'range', 'ratio', 'step', 'flag', 'choice', 'span', 'text']);
export type Shape = z.infer<typeof Shape>;

export const StepValue = z.strictObject({ shape: z.literal('step'), scale: ScaleId, step: ValueCode });
export type StepValue = z.infer<typeof StepValue>;
const OneChoice = z.strictObject({ shape: z.literal('choice'), code: ValueCode, of: VocabularyId });
const ManyChoices = z.strictObject({ shape: z.literal('choice'), codes: z.array(ValueCode), of: VocabularyId });
export const ChoiceValue = z.union([OneChoice, ManyChoices]);
export type ChoiceValue = z.infer<typeof ChoiceValue>;

/** A value with its comparator: eq holds any value, an order holds a number, and between holds a range. */
function stated<const Keys extends z.ZodRawShape>(keys: Keys) {
  return z.discriminatedUnion('comparator', [
    z.strictObject({ ...keys, comparator: z.literal('eq'), value: z.union([AmountValue, RatioValue, SpanValue, FlagValue, StepValue, OneChoice, ManyChoices]) }),
    z.strictObject({ ...keys, comparator: z.enum(['gte', 'lte', 'gt', 'lt']), value: z.discriminatedUnion('shape', [AmountValue, RatioValue, SpanValue]) }),
    z.strictObject({ ...keys, comparator: z.literal('between'), value: RangeValue }),
  ]);
}

export const Stated = stated({});
export type Stated = z.infer<typeof Stated>;

export const AbsentReason = z.enum(['not_reported', 'not_tested', 'below_detection', 'no_reference', 'not_computed', 'withheld', 'not_applicable', 'error']);
export type AbsentReason = z.infer<typeof AbsentReason>;

export const Claim = z.strictObject({
  source_kind: z.string().min(1),
  source_id: z.string().min(1),
  source_version: z.string().min(1),
  mapping_id: z.string().min(1),
  value: JsonValue,
  observed_at: z.string().min(1),
  tested_at: z.string().min(1).nullable(),
  pointer: z.string(),
});
export type Claim = z.infer<typeof Claim>;

export const FactState = z.discriminatedUnion('state', [
  stated({ state: z.literal('valid') }),
  stated({ state: z.literal('stale'), as_of: z.string().min(1) }),
  z.strictObject({ state: z.literal('conflict'), claims: z.array(Claim).min(1) }),
  z.strictObject({ state: z.literal('absent'), reason: AbsentReason }),
]);
export type FactState = z.infer<typeof FactState>;

export const UnknownReason = z.enum(['no_fact', 'stale', 'conflict', 'conflicting_flag_facts', ...AbsentReason.options, 'range_spans', 'unit_mismatch', 'shape_mismatch']);
export type UnknownReason = z.infer<typeof UnknownReason>;

export const ConstraintResult = z.discriminatedUnion('outcome', [
  z.strictObject({ attribute: AttributeCode, outcome: z.enum(['meets', 'fails']), reason: z.templateLiteral(['implied_by:', z.string()]).optional() }),
  z.strictObject({ attribute: AttributeCode, outcome: z.literal('unknown'), reason: UnknownReason }),
]);
export type ConstraintResult = z.infer<typeof ConstraintResult>;

export const Lane = z.enum(['match', 'unknown', 'weak']);
export type Lane = z.infer<typeof Lane>;
export const Via = z.enum(['type', 'defining', 'present', 'set', 'brand', 'goal_good', 'goal_adequate']);
export type Via = z.infer<typeof Via>;
export const HealthResult = z.enum(['held', 'caution', 'passes', 'not_assessed']);
export type HealthResult = z.infer<typeof HealthResult>;
export const PriceStatus = z.enum(['ok', 'stale', 'unresolved', 'delisted']);
export type PriceStatus = z.infer<typeof PriceStatus>;
export const Price = z.strictObject({ paise: Paise, status: PriceStatus, age_h: z.number().min(0).nullable() });
export type Price = z.infer<typeof Price>;

export const CardFact = stated({ attribute: AttributeCode, label: z.string().min(1), unit: UnitCode.optional() });
export type CardFact = z.infer<typeof CardFact>;

/** The best evidence rows per condition per product, and the rows per card (`mvp.find_products`, limits). */
export const MAX_CONDITION_ROWS = 3;
export const MAX_CARD_EVIDENCE = 12;
export const MAX_EVIDENCE_TEXT = 300;

/** One evidence row that the search found for one condition. The model reads `text` and cites `pointer`. */
export const CardEvidence = z.strictObject({
  pointer: z.string().min(1),
  condition: ConditionId,
  criterion: CriterionCode.nullable(),
  text: z.string().min(1).max(MAX_EVIDENCE_TEXT),
});
export type CardEvidence = z.infer<typeof CardEvidence>;

export const Card = z.strictObject({
  product_id: ProductId,
  name: z.string().min(1),
  brand: z.string().min(1),
  pack: z.strictObject({ id: PackId, size: z.string().min(1) }).nullable(),
  lane: Lane,
  reasons: z.array(z.strictObject({ collection: CollectionId, via: Via })),
  constraints: z.array(ConstraintResult),
  health: z.array(z.strictObject({ population: Population, result: HealthResult.exclude(['held']) })),
  price: Price.nullable(),
  fit: z.number().min(0).max(1),
  eval_final: z.number().min(0).max(10),
  facts: z.array(CardFact).max(MAX_CARD_FACTS),
  evidence: z.array(CardEvidence).max(MAX_CARD_EVIDENCE),
});
export type Card = z.infer<typeof Card>;

export const Denominator = z.enum(['per_serving', 'per_100g', 'per_100ml', 'per_size', 'per_unit', 'none']);
export type Denominator = z.infer<typeof Denominator>;
export const CollectionKind = z.enum(['type', 'ingredient', 'combo', 'brand']);
export type CollectionKind = z.infer<typeof CollectionKind>;

export const ContextField = z.strictObject({
  code: AttributeCode,
  label: z.string().min(1),
  kind: Shape,
  unit: UnitCode.optional(),
  per: Denominator.optional(),
  values: z.array(ValueCode).optional(),
  filterable: z.boolean(),
  comparable: z.boolean(),
});
export type ContextField = z.infer<typeof ContextField>;

export const Related = z.strictObject({ id: CollectionId, name: z.string().min(1), relation: z.enum(['parent', 'sibling', 'ingredient']) });
export type Related = z.infer<typeof Related>;

const Score = z.number().min(0).max(1);
const Count = z.number().int().min(0);

export const ContextCriterion = z.strictObject({ code: CriterionCode, weight: z.number().min(0).max(1) });
export type ContextCriterion = z.infer<typeof ContextCriterion>;

/** One collection that passed the cut, with its scores and the context that the product search needs (`context.contract`). */
export const CollectionContext = z.strictObject({
  collection: z.strictObject({ id: CollectionId, kind: CollectionKind, name: z.string().min(1), description: z.string(), parent: CollectionId.optional() }),
  score: Score,
  match: z.strictObject({
    name: z.enum(['exact', 'fuzzy', 'word']).nullable(),
    name_score: Score,
    product_score: Score,
    matched_products: Count,
  }),
  catalog: z.strictObject({
    products: Count,
    brands: Count,
    /** Null when no member has a price. */
    price_inr: z.strictObject({ min: z.number().min(0), median: z.number().min(0), max: z.number().min(0) }).nullable(),
  }),
  fields: z.array(ContextField),
  criteria: z.array(ContextCriterion),
  related: z.array(Related),
  vocabulary: z.strictObject({
    tags: z.array(z.strictObject({ tag: z.string().min(1), products: Count })).max(CONTEXT_THRESHOLDS.max_tags),
    keywords: z.array(z.strictObject({
      group: z.string().min(1),
      values: z.array(z.strictObject({ keyword: z.string().min(1), products: Count })).max(CONTEXT_THRESHOLDS.max_keyword_values),
    })).max(CONTEXT_THRESHOLDS.max_keyword_groups),
    matched_keywords: z.array(z.strictObject({ keyword: z.string().min(1), products: Count })).max(CONTEXT_THRESHOLDS.max_keyword_hits),
  }),
});
export type CollectionContext = z.infer<typeof CollectionContext>;

/** The collections that passed the cut, best first. */
export const CategoryContext = z.array(CollectionContext).max(CONTEXT_THRESHOLDS.max_collections);
export type CategoryContext = z.infer<typeof CategoryContext>;

export const NearMiss = z.strictObject({ id: CollectionId, kind: CollectionKind, name: z.string().min(1), score: Score });
export type NearMiss = z.infer<typeof NearMiss>;

/** What get_category_context returns. Near misses come only with no_match. */
export const CategoryContextResult = z.strictObject({
  outcome: z.enum(['matches', 'no_match', 'degraded']),
  collections: CategoryContext,
  near_misses: z.array(NearMiss).max(CONTEXT_THRESHOLDS.max_near_misses),
});
export type CategoryContextResult = z.infer<typeof CategoryContextResult>;

/** The plan after the plan check: values in canonical units, and the profile's constraints added to the model's. */
export const ResolvedRequest = FindProductsArgs.extend({ constraints: z.array(Constraint), populations: z.array(Population) });
export type ResolvedRequest = z.infer<typeof ResolvedRequest>;

/** checked: code checked the products and each one failed. not_checked: code could not check them. */
export const LeftOutKind = z.enum(['checked', 'not_checked']);
export type LeftOutKind = z.infer<typeof LeftOutKind>;

export const LeftOut = z.strictObject({ reason: z.string().min(1), count: z.number().int().min(0), kind: LeftOutKind });
export type LeftOut = z.infer<typeof LeftOut>;

/** What find_products stores in ChatDO under find_id: the gate and a follow-up plan read it back. */
export const FindResult = z.strictObject({
  find_id: FindId,
  context: CategoryContext,
  request: ResolvedRequest,
  complete: z.boolean(),
  unfound_mentions: z.array(ProductId),
  ranked: z.array(z.strictObject({ card: Card, candidate_blocks: z.array(BlockId) })).max(MAX_CARDS),
  left_out: z.array(LeftOut),
  /**
   * The catalog entries that did not parse, such as an evidence row, a quantity row or an attribute
   * row. Each one left the result alone: a product with such a row stayed (#58 review,
   * find.entry_drop_unreported). A product whose own fields do not parse is in left_out instead.
   * A criterion row counts here too, but its product leaves as invalid catalog data in left_out:
   * the fit needs every criterion row (#58 verify, find.criterion_drop_rescales_fit).
   */
  dropped_rows: z.number().int().min(0),
});
export type FindResult = z.infer<typeof FindResult>;

export function parseFindResult(input: unknown): Parsed<FindResult> {
  return parseWith(FindResult, input);
}

export function parseFactState(input: unknown): Parsed<FactState> {
  return parseWith(FactState, input);
}
