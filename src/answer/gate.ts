import { parseContract, type ContractError, type ContractResult, type RenderAnswerCardInput } from '../agent-contracts';
import { rupeesOf } from './money';
import { numbersIn, type NumberRead } from './numbers';
import { outcomeOf } from './result';
import { ratioIn, type AttributeCode, type BlockId, type Bound, type FindId, type ProductId, type PublishAnswerArgs, type UnitCode } from './schema';
import { MAX_CARD_FACTS, type Card, type FindResult } from './stored';
import type { AnswerCard, AnswerOutcome, GatedAnswer, Value } from './types';
import { DAY, displayed, INR, PRODUCTS, type Displayed } from './units';

export type GateRule = 'find_id' | 'item_on_result' | 'claim_on_card' | 'number' | 'items_empty';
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

export function gateAnswer(input: {
  args: PublishAnswerArgs;
  storedInThisChat: (find_id: FindId) => FindResult | undefined;
}): { ok: true; answer: GatedAnswer; dropped: ContractError[] } | { ok: false; failures: GateFailure[] } {
  const { args } = input;
  const result = input.storedInThisChat(args.find_id);
  if (result === undefined) {
    return { ok: false, failures: [{ rule: 'find_id', detail: `No stored result has find_id "${args.find_id}" in this chat. Use the find_id that find_products returned.` }] };
  }

  const failures: GateFailure[] = [];
  const cards = new Map(result.ranked.map(({ card }) => [card.product_id, card]));
  const shownAt = new Map<ProductId, number>();
  const shown: { card: Card; claims: AttributeCode[]; at: number }[] = [];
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
    shown.push({ card, claims: item.claims, at: i + 1 });
  });

  for (const { card, claims, at } of shown) {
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

  const shownCards = shown.map(({ card }) => card);
  const allowed = allowedValues(result, shownCards);
  const names = namesWithDigits(result, shownCards);
  checkNumbers('The headline', args.headline, names, allowed, failures);
  args.notes.forEach((note, i) => checkNumbers(`Note ${i + 1}`, note, names, allowed, failures));

  if (args.items.length === 0 && result.ranked.length > 0) {
    failures.push({ rule: 'items_empty', detail: `The answer shows no product, but the result has ${result.ranked.length} cards. Show at least one card.` });
  }
  if (failures.length > 0) return { ok: false, failures };

  return {
    ok: true,
    ...withoutRefusedParts({
      find_id: result.find_id,
      outcome: outcomeOf(result),
      headline: args.headline,
      items: shown.map(({ card, claims }, i) => ({
        product_id: card.product_id,
        rank: i + 1,
        lane: card.lane,
        // A database clock ahead of the Worker clock gives a small negative age.
        price: card.price === null ? null : { ...card.price, age_h: card.price.age_h === null ? null : Math.max(0, card.price.age_h) },
        health: card.health,
        claims: claims.flatMap((claim) => card.facts.find((fact) => fact.attribute === claim) ?? []),
        eval_final: card.eval_final,
        conditions: [],
      })),
      left_out: result.left_out.map(({ reason, count }) => ({ reason, count })),
      notes: args.notes,
    }),
  };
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

export function fallbackAnswer(result: FindResult): PublishAnswerArgs {
  const cards = [...new Map(result.ranked.map(({ card }) => [card.product_id, card])).values()];
  return {
    find_id: result.find_id,
    headline: FALLBACK_HEADLINE[outcomeOf(result)],
    items: cards.slice(0, FALLBACK_ITEMS).map((card) => ({
      product_id: card.product_id,
      claims: [...new Set(card.facts.map((fact) => fact.attribute))].slice(0, MAX_CARD_FACTS),
    })),
    notes: [],
  };
}
