import type {
  AllergenCode, AmountValue, BlockId, CollectionId, CriterionCode, DietCode, FindId, FlagValue, Need, PackId, Population, ProductId, RangeValue, RatioValue, SpanValue,
} from './schema';
import type { Card, CardFact, ChoiceValue, ConstraintResult, HealthResult, Lane, LeftOut, Price, Related, StepValue, Via } from './stored';

export type TextValue = { shape: 'text'; text: string };
export type Value = AmountValue | RangeValue | RatioValue | StepValue | FlagValue | ChoiceValue | SpanValue | TextValue;

export type Tri = 'meets' | 'fails' | 'unknown';

export type SearchProfile = {
  populations: Population[];
  dietary_preferences: DietCode[];
  allergies: AllergenCode[];
};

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

export type AnswerOutcome = 'matches' | 'no_fit' | 'unknown' | 'unresolved_identity' | 'failure';

export type FindProductsResult = {
  find_id: FindId;
  outcome: AnswerOutcome;
  cards: Card[];
  left_out: LeftOut[];
  related: Related[];
};

export type AnswerCondition = {
  id: string;
  label: string;
  need: Need;
  verdict: Tri;
  evidence: { criterion: CriterionCode | null; text: string }[];
};

export type AnswerItem = {
  product_id: ProductId;
  rank: number;
  lane: Lane;
  price: Price | null;
  health: Card['health'];
  claims: CardFact[];
  block: BlockId | null;
  eval_final: number | null;
  conditions: AnswerCondition[];
};

export type AnswerCard = {
  find_id: FindId;
  outcome: AnswerOutcome;
  headline: string;
  items: AnswerItem[];
  /** The kind stays in the stored result: the card shows each reason and its count. */
  left_out: Pick<LeftOut, 'reason' | 'count'>[];
  notes: string[];
};

export type GatedAnswer = Omit<AnswerCard, 'items'> & { items: Omit<AnswerItem, 'block'>[] };
