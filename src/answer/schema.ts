import { z } from 'zod/v4';
import { hasControlCharacter, isWellFormedUnicode, jsonPointer } from '../agent-contracts';
import { CONTEXT_THRESHOLDS } from './context_rank';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SLUG = /^[a-z0-9][a-z0-9+._-]{0,63}$/;

export const ProductId = z.string().regex(UUID).brand<'ProductId'>();
export type ProductId = z.infer<typeof ProductId>;
export const PackId = z.string().regex(UUID).brand<'PackId'>();
export type PackId = z.infer<typeof PackId>;
export const BlockId = z.string().regex(UUID).brand<'BlockId'>();
export type BlockId = z.infer<typeof BlockId>;
export const FindId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).brand<'FindId'>();
export type FindId = z.infer<typeof FindId>;
export const CollectionId = z.string().regex(/^(type|ingredient|combo|brand):[a-z0-9][a-z0-9+._-]{0,99}$/).brand<'CollectionId'>();
export type CollectionId = z.infer<typeof CollectionId>;
export const AttributeCode = z.string().regex(CODE).brand<'AttributeCode'>();
export type AttributeCode = z.infer<typeof AttributeCode>;
export const CriterionCode = z.string().regex(CODE).brand<'CriterionCode'>();
export type CriterionCode = z.infer<typeof CriterionCode>;
/** A UCUM code such as `g`, `ug`, `[IU]` or `%`, or `paise`. */
export const UnitCode = z.string().regex(/^[!-~]{1,16}$/).brand<'UnitCode'>();
export type UnitCode = z.infer<typeof UnitCode>;
export const Population = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).brand<'Population'>();
export type Population = z.infer<typeof Population>;
export const DietCode = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).brand<'DietCode'>();
export type DietCode = z.infer<typeof DietCode>;
export const AllergenCode = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).brand<'AllergenCode'>();
export type AllergenCode = z.infer<typeof AllergenCode>;
export const ScaleId = z.string().regex(SLUG).brand<'ScaleId'>();
export type ScaleId = z.infer<typeof ScaleId>;
export const VocabularyId = z.string().regex(SLUG).brand<'VocabularyId'>();
export type VocabularyId = z.infer<typeof VocabularyId>;

export const ValueCode = z.string().regex(SLUG);
const LINE_SEPARATOR = /[\p{Zl}\p{Zp}]/u;

function line(max: number) {
  return z.string().min(1).max(max).refine(
    (value) => isWellFormedUnicode(value) && !hasControlCharacter(value) && !LINE_SEPARATOR.test(value) && /\S/.test(value),
    { message: 'Write one line of text.' },
  );
}

export const Need = z.enum(['must', 'prefer']);
export type Need = z.infer<typeof Need>;

export const AmountValue = z.strictObject({ shape: z.literal('amount'), num: z.number(), unit: UnitCode });
export type AmountValue = z.infer<typeof AmountValue>;
export const RangeValue = z.strictObject({ shape: z.literal('range'), low: z.number().optional(), high: z.number().optional(), unit: UnitCode })
  .refine((range) => (range.low !== undefined || range.high !== undefined) && !(range.low !== undefined && range.high !== undefined && range.low > range.high), {
    message: 'A range needs low, high or both, with low at most high.',
  });
export type RangeValue = z.infer<typeof RangeValue>;
export const RatioValue = z.strictObject({ shape: z.literal('ratio'), a: z.number(), b: z.number().positive() });
export type RatioValue = z.infer<typeof RatioValue>;
/** The ratio as one number in `unit`: 100 × a ÷ b in %, a ÷ b with no unit or in 1, and null in any other unit. */
export function ratioIn(ratio: RatioValue, unit: string | null): number | null {
  if (unit === '%') return (100 * ratio.a) / ratio.b;
  return unit === null || unit === '1' ? ratio.a / ratio.b : null;
}
export const SpanValue = z.strictObject({ shape: z.literal('span'), days: z.number().min(0) });
export type SpanValue = z.infer<typeof SpanValue>;
export const SpanBound = z.strictObject({ shape: z.literal('span'), num: z.number().min(0), unit: UnitCode });
export type SpanBound = z.infer<typeof SpanBound>;
export const FlagValue = z.strictObject({ shape: z.literal('flag'), on: z.boolean() });
export type FlagValue = z.infer<typeof FlagValue>;

export const StepBound = z.strictObject({ shape: z.literal('step'), step: ValueCode });
export type StepBound = z.infer<typeof StepBound>;
export const ChoiceBound = z.strictObject({ shape: z.literal('choice'), code: ValueCode });
export type ChoiceBound = z.infer<typeof ChoiceBound>;
export const ChoicesBound = z.strictObject({ shape: z.literal('choice'), codes: z.array(ValueCode).min(1).max(20) });
export type ChoicesBound = z.infer<typeof ChoicesBound>;

const constraintKeys = { attribute: AttributeCode, need: Need };
const EQ_VALUES = [AmountValue, RatioValue, SpanBound, FlagValue, StepBound, ChoiceBound] as const;
const ORDER_VALUES = [AmountValue, RatioValue, SpanBound] as const;

function shapeNames(options: readonly { shape: { shape: { value: string } } }[]): string {
  return options.map((option) => option.shape.shape.value).join(', ');
}

const CONSTRAINT_OPTIONS = [
  z.strictObject({ ...constraintKeys, op: z.literal('eq'), value: z.discriminatedUnion('shape', EQ_VALUES, { error: `With op eq, use one of these shapes: ${shapeNames(EQ_VALUES)}.` }) }),
  z.strictObject({ ...constraintKeys, op: z.literal(['gte', 'lte']), value: z.discriminatedUnion('shape', ORDER_VALUES, { error: `With op gte or lte, use one of these shapes: ${shapeNames(ORDER_VALUES)}.` }) }),
  z.strictObject({ ...constraintKeys, op: z.literal('between'), value: RangeValue }),
  z.strictObject({ ...constraintKeys, op: z.literal('in'), value: ChoicesBound }),
  z.strictObject({ ...constraintKeys, op: z.literal('contains'), value: ChoiceBound }),
] as const;

export const OPS = CONSTRAINT_OPTIONS.flatMap((option) => [...option.shape.op.values]);

export const Constraint = z.discriminatedUnion('op', CONSTRAINT_OPTIONS, { error: `Use one of these ops: ${OPS.join(', ')}.` });
export type Constraint = z.infer<typeof Constraint>;
export type Op = Constraint['op'];
export type Bound = Constraint['value'];

export const Objective = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('best_fit') }),
  z.strictObject({ kind: z.enum(['lowest', 'highest']), attribute: AttributeCode }),
]);
export type Objective = z.infer<typeof Objective>;

export const Tilt = z.strictObject({ criterion: CriterionCode, delta: z.number().min(-1).max(1), reason: z.enum(['request', 'profile']) });
export type Tilt = z.infer<typeof Tilt>;

export const MAX_CONDITIONS = 5;
export const MAX_CONDITION_TEXT = 120;
export const MAX_SEARCH_LINES = 8;

export const ConditionId = z.string().regex(CODE).brand<'ConditionId'>();
export type ConditionId = z.infer<typeof ConditionId>;

/** What the shopper wants that no attribute holds (`mvp.find_products`). Code searches the evidence with `search`, and the model judges the rows. */
export const Condition = z.strictObject({
  id: ConditionId,
  text: line(MAX_CONDITION_TEXT),
  need: Need,
  search: z.array(line(60)).min(1).max(MAX_SEARCH_LINES),
});
export type Condition = z.infer<typeof Condition>;

const Conditions = z.array(Condition).max(MAX_CONDITIONS).superRefine((conditions, ctx) => {
  const seen = new Set<string>();
  conditions.forEach(({ id }, i) => {
    if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `"${id}" is listed twice. Give each condition its own id.` });
    seen.add(id);
  });
});

export const FindProductsArgs = z.strictObject({
  // The stored result holds the context of each chosen collection, and a context holds at most
  // max_collections of them. A larger plan would store a result that no later read can parse.
  collections: z.array(z.strictObject({ id: CollectionId, need: Need })).max(CONTEXT_THRESHOLDS.max_collections, {
    error: `Choose at most ${CONTEXT_THRESHOLDS.max_collections} collections. The category context holds no more.`,
  }),
  constraints: z.array(Constraint).max(20),
  conditions: Conditions,
  text: z.strictObject({ query: line(200), need: Need }).nullable(),
  objective: Objective,
  tilts: z.array(Tilt).max(12),
  mentions: z.array(ProductId).max(20),
  unresolved: z.array(line(100)).max(20),
});
export type FindProductsArgs = z.infer<typeof FindProductsArgs>;

export const MAX_ITEM_VERDICTS = 5;
export const MAX_VERDICT_EVIDENCE = 2;
export const MAX_ANSWER_ITEMS = 5;
export const MAX_ANSWER_NOTES = 3;

/** The judgment of the model on one condition for one product (`mvp.publish_answer`, input). It cites evidence rows of the card by pointer. */
export const Verdict = z.strictObject({
  condition: ConditionId,
  verdict: z.enum(['meets', 'fails', 'unknown']),
  evidence: z.array(z.string().min(1).max(256)).max(MAX_VERDICT_EVIDENCE),
});
export type Verdict = z.infer<typeof Verdict>;

export const PublishAnswerArgs = z.strictObject({
  find_id: FindId,
  headline: line(200),
  items: z.array(z.strictObject({
    product_id: ProductId,
    claims: z.array(AttributeCode).max(8),
    verdicts: z.array(Verdict).max(MAX_ITEM_VERDICTS),
  })).max(MAX_ANSWER_ITEMS),
  notes: z.array(line(200)).max(MAX_ANSWER_NOTES),
});
export type PublishAnswerArgs = z.infer<typeof PublishAnswerArgs>;

/** What get_category_context reads (`context.contract`): the shopper message and the plain product words of the model. */
export const CategoryContextArgs = z.strictObject({
  message: z.string().max(2000),
  rewrite_terms: z.array(z.string().max(100)).max(10),
});
export type CategoryContextArgs = z.infer<typeof CategoryContextArgs>;

export interface ArgError {
  path: string;
  message: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: ArgError[] };

export function parseWith<T>(schema: z.ZodType<T>, input: unknown): Parsed<T> {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((issue) => ({
      path: jsonPointer(issue.path.filter((segment): segment is string | number => typeof segment !== 'symbol')),
      message: issue.message,
    })),
  };
}

export function parseFindProductsArgs(input: unknown): Parsed<FindProductsArgs> {
  return parseWith(FindProductsArgs, input);
}

export function parsePublishAnswerArgs(input: unknown): Parsed<PublishAnswerArgs> {
  return parseWith(PublishAnswerArgs, input);
}

export function parseCategoryContextArgs(input: unknown): Parsed<CategoryContextArgs> {
  return parseWith(CategoryContextArgs, input);
}
