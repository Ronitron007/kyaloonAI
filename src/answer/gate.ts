import { MAX_TOOL_INPUT_BYTES, parseContract, utf8ByteLength, type ContractError, type ContractResult, type RenderAnswerCardInput } from '../agent-contracts';
import { cutAtWord, oneLine } from './card';
import { rupeesOf } from './money';
import { numbersIn, type NumberRead } from './numbers';
import { answerOutcome } from './result';
import {
  ratioIn, type AttributeCode, type BlockId, type Bound, type ConditionId, type FindId, type ProductId, type PublishAnswerArgs, type UnitCode, type Verdict,
} from './schema';
import { MAX_CARD_FACTS, MAX_EVIDENCE_TEXT, MAX_STORED_FINDS, type Card, type CardEvidence, type FindResult } from './stored';
import type { AnswerCard, AnswerCondition, AnswerOutcome, GatedAnswer, Value } from './types';
import { DAY, displayed, INR, PRODUCTS, type Displayed } from './units';

export type GateRule = 'find_id' | 'item_on_result' | 'claim_on_card' | 'verdict_condition' | 'verdict_evidence' | 'number' | 'items_empty' | 'card_fits';
export type GateFailure = { rule: GateRule; detail: string };

// A card shows a number with at most 2 decimals, as a price shows whole paise, so both sides compare at that precision.
const DISPLAY_DECIMALS = 2;
const atDisplayPrecision = (n: number) => Math.round(n * 10 ** DISPLAY_DECIMALS);
const NUMERIC_CODE = /^\d+(?:\.\d+)?$/;

function valuesOf(value: Value | Bound, unit: UnitCode | null): Displayed[] {
  switch (value.shape) {
    case 'amount':
      return [displayed(value.num, value.unit)];
    case 'range':
      return [value.low, value.high].filter((end) => end !== undefined).map((end) => displayed(end, value.unit));
    case 'ratio': {
      const n = ratioIn(value, unit);
      return n === null ? [] : [{ value: n, unit: unit === '%' ? unit : null }];
    }
    case 'span':
      return ['days' in value ? { value: value.days, unit: DAY } : displayed(value.num, value.unit)];
    case 'step':
      return NUMERIC_CODE.test(value.step) ? [{ value: Number(value.step), unit: null }] : [];
    case 'flag':
    case 'choice':
    case 'text':
      return [];
  }
}

type Allowed = { inUnit: ReadonlyMap<string, ReadonlySet<number>>; counts: ReadonlySet<number> };

const asDisplayed = (number: NumberRead): Displayed => ({ value: number.value, unit: number.kind === 'unit' ? number.unit : null });

function allowedValues(result: FindResult, shown: readonly Card[]): Allowed {
  const fieldUnits = new Map(result.context.flatMap((entry) => entry.fields.flatMap((field) => (field.unit === undefined ? [] : [[field.code, field.unit] as const]))));
  const counts = [shown.length, ...result.left_out.map((left) => left.count)];
  const values: Displayed[] = counts.map((count) => ({ value: count, unit: PRODUCTS }));
  for (const card of shown) {
    for (const fact of card.facts) values.push(...valuesOf(fact.value, fact.unit ?? null));
    if (card.price !== null) values.push({ value: rupeesOf(card.price.paise), unit: INR });
    if (card.pack !== null) values.push(...numbersIn(card.pack.size).numbers.map(asDisplayed));
  }
  for (const constraint of result.request.constraints) values.push(...valuesOf(constraint.value, fieldUnits.get(constraint.attribute) ?? null));
  const inUnit = new Map<string, Set<number>>();
  for (const { value, unit } of values) {
    if (unit !== null) inUnit.set(unit, (inUnit.get(unit) ?? new Set<number>()).add(atDisplayPrecision(value)));
  }
  return { inUnit, counts: new Set(counts.map(atDisplayPrecision)) };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function namesWithDigits(result: FindResult, shown: readonly Card[]): string[] {
  const names = [
    ...shown.flatMap((card) => [card.name, card.brand]),
    ...result.request.collections.map(({ id }) => id.slice(id.indexOf(':') + 1)),
  ];
  return names.filter((name) => /\d/.test(name)).sort((a, b) => b.length - a.length);
}

const withoutNames = (text: string, names: readonly string[]) =>
  names.reduce((masked, name) => masked.replace(new RegExp(escapeRegExp(name), 'giu'), ' '), text);

const NUMBER_FORMAT = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 6 });

/** A number with no unit word may only be a count: the products shown, or a count left out. */
function isAllowed(number: NumberRead, allowed: Allowed): boolean {
  const key = atDisplayPrecision(number.value);
  switch (number.kind) {
    case 'bare':
      return allowed.counts.has(key);
    case 'unit':
      return allowed.inUnit.get(number.unit)?.has(key) === true;
    case 'unknown_unit':
      return false;
  }
}

function failureOf(where: string, number: NumberRead): GateFailure {
  switch (number.kind) {
    case 'bare':
      return {
        rule: 'number',
        detail: `${where} has the number ${NUMBER_FORMAT.format(number.value)}, with no unit. A number with no unit may only be the number of products shown or a count left out. Write a price, an amount or a limit with its unit, such as ₹2,000 or 25 g.`,
      };
    case 'unit':
      return {
        rule: 'number',
        detail: `${where} has "${number.text}", which is not a value of this result in that unit. Use only values from the shown cards (facts, price, pack size) or the request, each in its own unit.`,
      };
    case 'unknown_unit':
      return {
        rule: 'number',
        detail: `${where} has "${number.text}", with the unknown unit "${number.word}". Write each value in a unit that the cards show, such as g, mg, %, days or ₹.`,
      };
  }
}

function checkNumbers(where: string, text: string, names: readonly string[], allowed: Allowed, failures: GateFailure[]): void {
  const read = numbersIn(withoutNames(text, names));
  if (read.foreign_digits) failures.push({ rule: 'number', detail: `${where} has digits outside 0 to 9. Write each number with the digits 0 to 9.` });
  const reported = new Set<string>();
  for (const number of read.numbers) {
    const id = `${number.kind === 'unit' ? number.unit : number.kind === 'unknown_unit' ? number.word : ''} ${atDisplayPrecision(number.value)}`;
    if (reported.has(id) || isAllowed(number, allowed)) continue;
    reported.add(id);
    failures.push(failureOf(where, number));
  }
}

export function parseAnswerCard(card: AnswerCard): ContractResult<RenderAnswerCardInput> {
  return parseContract('RenderAnswerCardInput', card);
}

const CARD_PART = /^\/(?:items\/\d+\/(?:price|claims\/\d+)|left_out\/\d+)(?=\/|$)/;

/** One bad stored value leaves out its claim, price or left-out entry, not the card. The errors say why. */
function withoutRefusedParts(answer: GatedAnswer): { answer: GatedAnswer; dropped: ContractError[] } {
  const parsed = parseAnswerCard(withBlocks(answer, new Map()));
  if (parsed.ok) return { answer, dropped: [] };
  const dropped = parsed.errors.filter((error) => CARD_PART.test(error.path));
  const refused = new Set(dropped.map((error) => CARD_PART.exec(error.path)?.[0]));
  return {
    answer: {
      ...answer,
      items: answer.items.map((item, i) => ({
        ...item,
        price: refused.has(`/items/${i}/price`) ? null : item.price,
        claims: item.claims.filter((_, j) => !refused.has(`/items/${i}/claims/${j}`)),
      })),
      left_out: answer.left_out.filter((_, k) => !refused.has(`/left_out/${k}`)),
    },
    dropped,
  };
}

// ── The size of the card ──

/** The bytes of the card that the app gets, as the contract counts them against MAX_TOOL_INPUT_BYTES. */
export function cardBytes(answer: GatedAnswer): number {
  return utf8ByteLength(JSON.stringify(withBlocks(answer, new Map())));
}

/** The second cut of an evidence text, when the card is still too large with one entry for each verdict. */
export const SHORT_EVIDENCE_TEXT = 100;

type GatedItem = GatedAnswer['items'][number];
type Trim = (answer: GatedAnswer) => GatedAnswer;

/**
 * The trim order of a card that is larger than the cap (release 6, the duties of a producer). Each
 * step runs on one item at a time, from the lowest item to the top one, and the card is measured
 * after each step:
 *
 * 1. The evidence of each `unknown` verdict. Such a verdict needs no evidence.
 * 2. Each evidence entry after the first of a `meets` or `fails` verdict. Each such verdict keeps one.
 * 3. The claims that no must constraint names.
 * 4. The notes, for the whole card.
 * 5. Each evidence text, cut to 100 code units.
 * 6. The other claims.
 *
 * So the verdicts of the model, the lanes, the prices and the counts left out stay to the end.
 */
function trimsOf(answer: GatedAnswer, musts: ReadonlySet<string>): Trim[] {
  const lowestFirst = answer.items.map((_, i) => i).reverse();
  const onItem = (change: (item: GatedItem) => GatedItem): Trim[] =>
    lowestFirst.map((at) => (card) => ({ ...card, items: card.items.map((item, i) => (i === at ? change(item) : item)) }));
  const onConditions = (change: (condition: AnswerCondition) => AnswerCondition): Trim[] =>
    onItem((item) => ({ ...item, conditions: item.conditions.map(change) }));
  return [
    ...onConditions((condition) => (condition.verdict === 'unknown' ? { ...condition, evidence: [] } : condition)),
    ...onConditions((condition) => ({ ...condition, evidence: condition.evidence.slice(0, 1) })),
    ...onItem((item) => ({ ...item, claims: item.claims.filter((claim) => musts.has(claim.attribute)) })),
    (card) => ({ ...card, notes: [] }),
    ...onConditions((condition) => ({ ...condition, evidence: condition.evidence.map((entry) => ({ ...entry, text: cutAtWord(entry.text, SHORT_EVIDENCE_TEXT) })) })),
    ...onItem((item) => ({ ...item, claims: [] })),
  ];
}

/** What the trim took off a card, as counts: evidence entries, evidence texts cut a second time, claims and notes. */
export type Trimmed = { evidence: number; cut_texts: number; claims: number; notes: number };

/** The trim keeps a prefix of the evidence of each condition, so each kept entry compares with the entry at its index. */
function trimmedOf(before: GatedAnswer, after: GatedAnswer): Trimmed {
  const counts: Trimmed = { evidence: 0, cut_texts: 0, claims: 0, notes: before.notes.length - after.notes.length };
  before.items.forEach((item, i) => {
    const kept = after.items[i];
    counts.claims += item.claims.length - (kept?.claims.length ?? 0);
    item.conditions.forEach((condition, j) => {
      const entries = kept?.conditions[j]?.evidence ?? [];
      counts.evidence += condition.evidence.length - entries.length;
      counts.cut_texts += entries.filter((entry, k) => entry.text !== condition.evidence[k]?.text).length;
    });
  });
  return counts;
}

type Deliverable = { answer: GatedAnswer; dropped: ContractError[]; trimmed: Trimmed };

/**
 * The card that the contract takes, or null. Bad stored parts leave first, then the trim runs until
 * the card fits the cap. The final card must parse with RenderAnswerCardInput.
 */
function deliverable(built: GatedAnswer, result: FindResult): Deliverable | null {
  const { answer: cleaned, dropped } = withoutRefusedParts(built);
  const musts = new Set<string>(result.request.constraints.filter((constraint) => constraint.need === 'must').map((constraint) => constraint.attribute));
  let answer = cleaned;
  for (const trim of trimsOf(cleaned, musts)) {
    if (cardBytes(answer) <= MAX_TOOL_INPUT_BYTES) break;
    answer = trim(answer);
  }
  return parseAnswerCard(withBlocks(answer, new Map())).ok ? { answer, dropped, trimmed: trimmedOf(cleaned, answer) } : null;
}

// ── The rules ──

type Shown = { card: Card; claims: AttributeCode[]; verdicts: Verdict[]; at: number };

function checkClaims({ card, claims, at }: Shown, failures: GateFailure[]): void {
  const facts = card.facts.map((fact) => fact.attribute);
  const claimed = new Set<AttributeCode>();
  for (const claim of claims) {
    if (!facts.includes(claim)) {
      failures.push({
        rule: 'claim_on_card',
        detail: facts.length === 0
          ? `Item ${at} claims "${claim}", but the card of ${card.name} has no facts. Leave its claims empty.`
          : `Item ${at} claims "${claim}", which is not a fact on the card of ${card.name}. Its facts are: ${facts.join(', ')}.`,
      });
    } else if (claimed.has(claim)) {
      failures.push({ rule: 'claim_on_card', detail: `Item ${at} claims "${claim}" twice. Claim each fact once.` });
    }
    claimed.add(claim);
  }
}

/** verdict_condition and verdict_evidence (`mvp.publish_answer`, the gate). */
function checkVerdicts({ card, verdicts, at }: Shown, conditions: readonly ConditionId[], failures: GateFailure[]): void {
  const pointers = new Set(card.evidence.map((entry) => entry.pointer));
  const judged = new Set<ConditionId>();
  for (const { condition, verdict, evidence } of verdicts) {
    if (!conditions.includes(condition)) {
      failures.push({
        rule: 'verdict_condition',
        detail: conditions.length === 0
          ? `Item ${at} has a verdict on "${condition}", but the request has no conditions. Leave its verdicts empty.`
          : `Item ${at} has a verdict on "${condition}", which is not a condition of the request. Its conditions are: ${conditions.join(', ')}.`,
      });
    } else if (judged.has(condition)) {
      failures.push({ rule: 'verdict_condition', detail: `Item ${at} has two verdicts on "${condition}". Give one verdict for each condition.` });
    }
    judged.add(condition);
    if (verdict !== 'unknown' && evidence.length === 0) {
      failures.push({
        rule: 'verdict_evidence',
        detail: `Item ${at} has the verdict ${verdict} on "${condition}" with no evidence. Cite at least one evidence pointer of its card, or give the verdict unknown.`,
      });
    }
    for (const pointer of new Set(evidence)) {
      if (pointers.has(pointer)) continue;
      failures.push({
        rule: 'verdict_evidence',
        detail: pointers.size === 0
          ? `Item ${at} cites "${pointer}" on "${condition}", but the card of ${card.name} has no evidence. Give the verdict unknown with no evidence.`
          : `Item ${at} cites "${pointer}" on "${condition}", which is not an evidence pointer on the card of ${card.name}. Cite only pointers from the evidence of its card.`,
      });
    }
  }
}

function checkAnswer(args: PublishAnswerArgs, result: FindResult): { shown: Shown[]; failures: GateFailure[] } {
  const failures: GateFailure[] = [];
  const cards = new Map(result.ranked.map(({ card }) => [card.product_id, card]));
  const shownAt = new Map<ProductId, number>();
  const shown: Shown[] = [];
  args.items.forEach((item, i) => {
    const card = cards.get(item.product_id);
    const earlier = shownAt.get(item.product_id);
    if (card === undefined) {
      failures.push({ rule: 'item_on_result', detail: `Item ${i + 1}: product ${item.product_id} is not a card of this result. Show only products from the cards of find_id "${result.find_id}".` });
      return;
    }
    if (earlier !== undefined) {
      failures.push({ rule: 'item_on_result', detail: `Item ${i + 1}: ${card.name} is already item ${earlier + 1}. Show each product once.` });
      return;
    }
    shownAt.set(item.product_id, i);
    shown.push({ card, claims: item.claims, verdicts: item.verdicts, at: i + 1 });
  });

  const conditions = result.request.conditions.map(({ id }) => id);
  for (const item of shown) {
    checkClaims(item, failures);
    checkVerdicts(item, conditions, failures);
  }

  const shownCards = shown.map(({ card }) => card);
  const allowed = allowedValues(result, shownCards);
  const names = namesWithDigits(result, shownCards);
  checkNumbers('The headline', args.headline, names, allowed, failures);
  args.notes.forEach((note, i) => checkNumbers(`Note ${i + 1}`, note, names, allowed, failures));

  // The model may judge that no card meets a must condition, and show none (`mvp.publish_answer`, items_empty).
  const mustCondition = result.request.conditions.some((condition) => condition.need === 'must');
  if (args.items.length === 0 && result.ranked.length > 0 && !mustCondition) {
    failures.push({ rule: 'items_empty', detail: `The answer shows no product, but the result has ${result.ranked.length} cards. Show at least one card.` });
  }
  return { shown, failures };
}

// ── The card ──

/**
 * The conditions of one item, in the order of the request. Each has the label and the need of the
 * stored condition, the verdict of the model, and the text of each cited evidence row of the card,
 * cut as find_products cuts it. A must condition with no verdict shows as unknown. A prefer
 * condition with no verdict does not show. An entry that repeats an earlier one shows once.
 */
function conditionsOf(result: FindResult, card: Card, verdicts: readonly Verdict[]): AnswerCondition[] {
  const rows = new Map<string, CardEvidence>();
  for (const row of card.evidence) if (!rows.has(row.pointer)) rows.set(row.pointer, row);
  return result.request.conditions.flatMap((condition): AnswerCondition[] => {
    const given = verdicts.find((verdict) => verdict.condition === condition.id);
    if (given === undefined && condition.need === 'prefer') return [];
    const evidence = new Map<string, AnswerCondition['evidence'][number]>();
    for (const pointer of given?.evidence ?? []) {
      const row = rows.get(pointer);
      if (row === undefined) continue;
      const entry = { criterion: row.criterion, text: cutAtWord(oneLine(row.text), MAX_EVIDENCE_TEXT) };
      const key = JSON.stringify([entry.criterion, entry.text]);
      if (!evidence.has(key)) evidence.set(key, entry);
    }
    return [{ id: condition.id, label: condition.text, need: condition.need, verdict: given?.verdict ?? 'unknown', evidence: [...evidence.values()] }];
  });
}

function answerOf(args: PublishAnswerArgs, result: FindResult, shown: readonly Shown[]): GatedAnswer {
  return {
    find_id: result.find_id,
    outcome: answerOutcome(result, shown.map(({ card, verdicts }) => ({ lane: card.lane, verdicts }))),
    headline: args.headline,
    items: shown.map(({ card, claims, verdicts }, i) => ({
      product_id: card.product_id,
      rank: i + 1,
      lane: card.lane,
      // A database clock ahead of the Worker clock gives a small negative age.
      price: card.price === null ? null : { ...card.price, age_h: card.price.age_h === null ? null : Math.max(0, card.price.age_h) },
      health: card.health,
      claims: claims.flatMap((claim) => card.facts.find((fact) => fact.attribute === claim) ?? []),
      eval_final: card.eval_final,
      conditions: conditionsOf(result, card, verdicts),
    })),
    left_out: result.left_out.map(({ reason, count }) => ({ reason, count })),
    notes: args.notes,
  };
}

export type Gated = { ok: true; answer: GatedAnswer; dropped: ContractError[]; trimmed: Trimmed; fallback: boolean };
export type GateResult = Gated | { ok: false; failures: GateFailure[] };

const NO_CARD_FITS: GateFailure = {
  rule: 'card_fits',
  detail: 'No answer card of this result fits the size limit of a card, also with the top cards alone and no verdicts. Answer the shopper in text.',
};

/**
 * The gate of publish_answer (`mvp.publish_answer`). A pass always holds a card that
 * RenderAnswerCardInput takes. When no trim makes the card of the model fit, the pass holds the
 * fallback card. When the fallback card does not fit either, the gate refuses with card_fits.
 */
export function gateAnswer(input: {
  args: PublishAnswerArgs;
  storedInThisChat: (find_id: FindId) => FindResult | undefined;
}): GateResult {
  const { args } = input;
  const result = input.storedInThisChat(args.find_id);
  if (result === undefined) {
    return {
      ok: false,
      failures: [{
        rule: 'find_id',
        detail: `No stored result has find_id "${args.find_id}" in this chat. A chat keeps only its newest ${MAX_STORED_FINDS} results. `
          + 'Call find_products again, and publish the find_id that it returns.',
      }],
    };
  }
  const checked = checkAnswer(args, result);
  if (checked.failures.length > 0) return { ok: false, failures: checked.failures };
  const card = deliverable(answerOf(args, result, checked.shown), result);
  if (card !== null) return { ok: true, ...card, fallback: false };
  return gateFallback(result) ?? { ok: false, failures: [NO_CARD_FITS] };
}

/** The fallback card of a stored result (`mvp.publish_answer`, refusals), or null when no fallback card fits the contract. */
export function gateFallback(result: FindResult): Gated | null {
  const args = fallbackAnswer(result);
  const checked = checkAnswer(args, result);
  if (checked.failures.length > 0) return null;
  const card = deliverable(answerOf(args, result, checked.shown), result);
  return card === null ? null : { ok: true, ...card, fallback: true };
}

export function withBlocks(answer: GatedAnswer, blocks: ReadonlyMap<ProductId, BlockId | null>): AnswerCard {
  return { ...answer, items: answer.items.map((item) => ({ ...item, block: blocks.get(item.product_id) ?? null })) };
}

// The fallback shows code's top cards in any lane, so each headline must be true of every card it shows.
const FALLBACK_HEADLINE: Record<AnswerOutcome, string> = {
  matches: 'At least one of these products meets all that you asked for. Each card shows its checks.',
  unknown: 'These products might fit, but some facts are not confirmed.',
  no_fit: 'No product meets all that you asked for.',
  unresolved_identity: 'We could not find a product that you named.',
  failure: 'The search did not finish. Here is what we checked.',
};

export const FALLBACK_ITEMS = 5;

/** Code's top 5 cards with their typed claims and no verdicts. The headline fits the outcome of these items. */
export function fallbackAnswer(result: FindResult): PublishAnswerArgs {
  const cards = [...new Map(result.ranked.map(({ card }) => [card.product_id, card])).values()].slice(0, FALLBACK_ITEMS);
  return {
    find_id: result.find_id,
    headline: FALLBACK_HEADLINE[answerOutcome(result, cards.map((card) => ({ lane: card.lane, verdicts: [] })))],
    items: cards.map((card) => ({
      product_id: card.product_id,
      claims: [...new Set(card.facts.map((fact) => fact.attribute))].slice(0, MAX_CARD_FACTS),
      verdicts: [],
    })),
    notes: [],
  };
}
