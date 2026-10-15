import { rupeesOf } from './money';
import { numbersIn } from './numbers';
import { outcomeOf } from './result';
import { ratioIn, type AttributeCode, type BlockId, type Bound, type FindId, type ProductId, type PublishAnswerArgs, type UnitCode } from './schema';
import type { Card, CardFact, FindResult } from './stored';
import type { AnswerCard, AnswerOutcome, GatedAnswer, Value } from './types';

export type GateRule = 'find_id' | 'item_on_result' | 'claim_on_card' | 'number' | 'items_empty';
export type GateFailure = { rule: GateRule; detail: string };

const DISPLAY_DIVISOR: Readonly<Record<string, number>> = { paise: 100 };
const display = (num: number, unit: UnitCode | null) => num / (unit === null ? 1 : DISPLAY_DIVISOR[unit] ?? 1);

// A card shows a number with at most 2 decimals, as a price shows whole paise, so both sides compare at that precision.
const DISPLAY_DECIMALS = 2;
const atDisplayPrecision = (n: number) => Math.round(n * 10 ** DISPLAY_DECIMALS);
const NUMERIC_CODE = /^\d+(?:\.\d+)?$/;

function numbersOf(value: Value | Bound, unit: UnitCode | null): number[] {
  switch (value.shape) {
    case 'amount':
      return [display(value.num, value.unit)];
    case 'range':
      return [value.low, value.high].filter((end) => end !== undefined).map((end) => display(end, value.unit));
    case 'ratio': {
      const n = ratioIn(value, unit);
      return n === null ? [] : [n];
    }
    case 'span':
      return ['days' in value ? value.days : value.num];
    case 'step':
      return NUMERIC_CODE.test(value.step) ? [Number(value.step)] : [];
    case 'flag':
    case 'choice':
    case 'text':
      return [];
  }
}

function allowedNumbers(result: FindResult, shown: readonly Card[]): Set<number> {
  const values: number[] = [];
  for (const card of shown) {
    for (const fact of card.facts) values.push(...numbersOf(fact.value, fact.unit ?? null));
    if (card.price !== null) values.push(rupeesOf(card.price.paise));
    if (card.pack !== null) values.push(...numbersIn(card.pack.size).numbers);
  }
  for (const left of result.left_out) values.push(left.count);
  for (const constraint of result.request.constraints) values.push(...numbersOf(constraint.value, null));
  for (let rank = 1; rank <= shown.length; rank += 1) values.push(rank);
  return new Set(values.map(atDisplayPrecision));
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

function checkNumbers(where: string, text: string, names: readonly string[], allowed: Set<number>, failures: GateFailure[]): void {
  const read = numbersIn(withoutNames(text, names));
  if (read.foreign_digits) failures.push({ rule: 'number', detail: `${where} has digits outside 0 to 9. Write each number with the digits 0 to 9.` });
  for (const n of new Set(read.numbers)) {
    if (allowed.has(atDisplayPrecision(n))) continue;
    failures.push({
      rule: 'number',
      detail: `${where} has the number ${NUMBER_FORMAT.format(n)}, which is not a value of this result. Use only numbers from the shown cards (facts, price, pack size), the counts left out, or the request.`,
    });
  }
}

export function gateAnswer(input: {
  args: PublishAnswerArgs;
  storedInThisChat: (find_id: FindId) => FindResult | undefined;
}): { ok: true; answer: GatedAnswer } | { ok: false; failures: GateFailure[] } {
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
  const allowed = allowedNumbers(result, shownCards);
  const names = namesWithDigits(result, shownCards);
  checkNumbers('The headline', args.headline, names, allowed, failures);
  args.notes.forEach((note, i) => checkNumbers(`Note ${i + 1}`, note, names, allowed, failures));

  if (args.items.length === 0 && result.ranked.length > 0) {
    failures.push({ rule: 'items_empty', detail: `The answer shows no product, but the result has ${result.ranked.length} cards. Show at least one card.` });
  }
  if (failures.length > 0) return { ok: false, failures };

  return {
    ok: true,
    answer: {
      find_id: result.find_id,
      outcome: outcomeOf(result),
      headline: args.headline,
      items: shown.map(({ card, claims }, i) => ({
        product_id: card.product_id,
        rank: i + 1,
        lane: card.lane,
        price: card.price,
        health: card.health,
        claims: claims.flatMap((claim): CardFact[] => card.facts.filter((fact) => fact.attribute === claim)),
      })),
      left_out: result.left_out,
      notes: args.notes,
    },
  };
}

export function withBlocks(answer: GatedAnswer, blocks: ReadonlyMap<ProductId, BlockId | null>): AnswerCard {
  return { ...answer, items: answer.items.map((item) => ({ ...item, block: blocks.get(item.product_id) ?? null })) };
}

const FALLBACK_HEADLINE: Record<AnswerOutcome, string> = {
  matches: 'These products meet what you asked for. Here are their facts.',
  unknown: 'These products might fit, but some facts are not confirmed.',
  no_fit: 'No product meets everything you asked for.',
  unresolved_identity: 'We could not find a product that you named.',
  failure: 'The search did not finish. Here is what we checked.',
};

export const FALLBACK_ITEMS = 5;

export function fallbackAnswer(result: FindResult): PublishAnswerArgs {
  return {
    find_id: result.find_id,
    headline: FALLBACK_HEADLINE[outcomeOf(result)],
    items: result.ranked.slice(0, FALLBACK_ITEMS).map(({ card }) => ({ product_id: card.product_id, claims: card.facts.map((fact) => fact.attribute) })),
    notes: [],
  };
}
