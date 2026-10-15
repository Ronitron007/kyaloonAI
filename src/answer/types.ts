import type { JsonValue } from '../agent-contracts';
import type { Paise } from './money';
import type {
  AllergenCode, AmountValue, AttributeCode, BlockId, CollectionId, CriterionCode, DietCode, FindId, FindProductsArgs, FlagValue, PackId,
  Population, ProductId, RangeValue, RatioValue, ScaleId, SpanValue, UnitCode, VocabularyId,
} from './schema';

export type Shape = 'amount' | 'range' | 'ratio' | 'step' | 'flag' | 'choice' | 'span' | 'text';

export type StepValue = { shape: 'step'; scale: ScaleId; step: string };
export type ChoiceValue = { shape: 'choice'; code: string; of: VocabularyId } | { shape: 'choice'; codes: string[]; of: VocabularyId };
export type TextValue = { shape: 'text'; text: string };
export type Value = AmountValue | RangeValue | RatioValue | StepValue | FlagValue | ChoiceValue | SpanValue | TextValue;

export type AbsentReason =
  | 'not_reported' | 'not_tested' | 'below_detection' | 'no_reference' | 'not_computed' | 'withheld' | 'not_applicable' | 'error';

export type Stated =
  | { value: AmountValue | RatioValue | SpanValue; comparator: 'eq' | 'gte' | 'lte' | 'gt' | 'lt' }
  | { value: RangeValue; comparator: 'between' }
  | { value: FlagValue | ChoiceValue | StepValue; comparator: 'eq' };

export type Claim = {
  source_kind: string;
  source_id: string;
  source_version: string;
  mapping_id: string;
  value: JsonValue;
  observed_at: string;
  tested_at: string | null;
  pointer: string;
};

export type FactState =
  | ({ state: 'valid' } & Stated)
  | ({ state: 'stale'; as_of: string } & Stated)
  | { state: 'conflict'; claims: Claim[] }
  | { state: 'absent'; reason: AbsentReason };

export type Tri = 'meets' | 'fails' | 'unknown';

export type UnknownReason = 'no_fact' | 'stale' | 'conflict' | AbsentReason | 'range_spans' | 'unit_mismatch' | 'shape_mismatch';

export type ConstraintResult =
  | { attribute: AttributeCode; outcome: 'meets' | 'fails'; reason?: `implied_by:${string}` }
  | { attribute: AttributeCode; outcome: 'unknown'; reason: UnknownReason };

export type Denominator = 'per_serving' | 'per_100g' | 'per_100ml' | 'per_size' | 'per_unit' | 'none';
export type CollectionKind = 'type' | 'ingredient' | 'combo' | 'brand';

export type ContextField = {
  code: AttributeCode;
  label: string;
  kind: Shape;
  unit?: UnitCode;
  per?: Denominator;
  values?: string[];
  filterable: boolean;
  comparable: boolean;
};

export type Related = { id: CollectionId; name: string; relation: 'parent' | 'sibling' | 'ingredient' };

export type CategoryContext = {
  collection: { id: CollectionId; kind: CollectionKind; name: string; description: string; parent?: CollectionId };
  catalog: { products: number; brands: number; price_inr: { min: number; median: number; max: number } };
  fields: ContextField[];
  criteria: { code: CriterionCode; weight: number }[];
  related: Related[];
  variants: string[];
}[];

export type SearchProfile = {
  populations: Population[];
  dietary_preferences: DietCode[];
  allergies: AllergenCode[];
};

export type ResolvedRequest = FindProductsArgs & { populations: Population[] };

export type Lane = 'match' | 'unknown' | 'weak';
export type Via = 'type' | 'defining' | 'present' | 'set' | 'brand' | 'goal_good' | 'goal_adequate';
export type HealthResult = 'held' | 'caution' | 'passes' | 'not_assessed';
export type PriceStatus = 'ok' | 'stale' | 'unresolved' | 'delisted';
export type Price = { paise: Paise; status: PriceStatus; age_h: number | null };

export type Hit = {
  product_id: ProductId;
  pack_id: PackId | null;
  lane: Lane;
  reasons: { collection: CollectionId; via: Via }[];
  constraints: ConstraintResult[];
  health: { population: Population; result: HealthResult }[];
  candidate_blocks: BlockId[];
  price: Price | null;
};

export type CardFact = { attribute: AttributeCode; label: string; unit?: UnitCode } & Stated;

export type Card = {
  product_id: ProductId;
  name: string;
  brand: string;
  pack: { id: PackId; size: string } | null;
  lane: Lane;
  reasons: Hit['reasons'];
  constraints: ConstraintResult[];
  health: { population: Population; result: Exclude<HealthResult, 'held'> }[];
  price: Price | null;
  fit: number;
  eval_final: number;
  facts: CardFact[];
};

export type LeftOut = { reason: string; count: number };

export type FindResult = {
  find_id: FindId;
  context: CategoryContext;
  request: ResolvedRequest;
  complete: boolean;
  unfound_mentions: ProductId[];
  ranked: { card: Card; candidate_blocks: BlockId[] }[];
  left_out: LeftOut[];
};

export type AnswerOutcome = 'matches' | 'no_fit' | 'unknown' | 'unresolved_identity' | 'failure';

export type FindProductsResult = {
  find_id: FindId;
  outcome: AnswerOutcome;
  cards: Card[];
  left_out: LeftOut[];
  related: Related[];
};

export type AnswerItem = {
  product_id: ProductId;
  rank: number;
  lane: Lane;
  price: Price | null;
  health: Card['health'];
  claims: CardFact[];
  block: BlockId | null;
};

export type AnswerCard = {
  find_id: FindId;
  outcome: AnswerOutcome;
  headline: string;
  items: AnswerItem[];
  left_out: LeftOut[];
  notes: string[];
};

export type GatedAnswer = Omit<AnswerCard, 'items'> & { items: Omit<AnswerItem, 'block'>[] };

