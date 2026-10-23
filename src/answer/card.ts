import type { AttributeCode, Condition, ConditionId, CriterionCode, PackId, Population, UnitCode } from './schema';
import {
  MAX_CARD_EVIDENCE, MAX_CARD_FACTS, MAX_CONDITION_ROWS, MAX_EVIDENCE_TEXT, type Card, type CardEvidence, type CardFact, type FactState, type ResolvedRequest,
} from './stored';
import type { Hit } from './types';

export type ProductRow = { name: string; brand: string; pack: { id: PackId; size: string } | null; fit: number; eval_final: number };
export type AttributeMeta = { label: string; unit?: UnitCode };

export function buildCard(input: {
  hit: Hit;
  product: ProductRow;
  facts: ReadonlyMap<AttributeCode, FactState>;
  attributes: ReadonlyMap<AttributeCode, AttributeMeta>;
  request: ResolvedRequest;
  displayed: readonly AttributeCode[];
  evidence: readonly CardEvidence[];
}): { ok: true; card: Card } | { ok: false; held: Population[] } {
  const { hit, product, facts, attributes, request, displayed, evidence } = input;
  const held = hit.health.filter((health) => health.result === 'held').map((health) => health.population);
  if (held.length > 0) return { ok: false, held };

  const order = [...new Set([...request.constraints.map((constraint) => constraint.attribute), ...displayed])];
  const cardFacts: CardFact[] = [];
  for (const attribute of order) {
    if (cardFacts.length === MAX_CARD_FACTS) break;
    const fact = facts.get(attribute);
    if (fact?.state !== 'valid') continue;
    const meta = attributes.get(attribute);
    const { state: _state, ...stated } = fact;
    cardFacts.push({ attribute, label: meta?.label ?? attribute, ...(meta?.unit === undefined ? {} : { unit: meta.unit }), ...stated });
  }

  return {
    ok: true,
    card: {
      product_id: hit.product_id,
      name: product.name,
      brand: product.brand,
      pack: product.pack,
      lane: hit.lane,
      reasons: hit.reasons,
      constraints: hit.constraints,
      health: hit.health.flatMap((health) => (health.result === 'held' ? [] : [{ population: health.population, result: health.result }])),
      price: hit.price,
      fit: product.fit,
      eval_final: product.eval_final,
      facts: cardFacts,
      evidence: evidence.slice(0, MAX_CARD_EVIDENCE),
    },
  };
}

/** One evidence row that the search found for a condition, in the words of the eval. */
export type EvidenceHit = { condition: ConditionId; pointer: string; criterion: CriterionCode | null; body: string };

const ELLIPSIS = '…';
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;
const LINE_BREAKS_AND_SPACES = /[\s\u0000-\u001f\u007f-\u009f]+/g;

/** The text as one line: each run of white space or control characters becomes one space. */
export function oneLine(text: string): string {
  return text.replace(LINE_BREAKS_AND_SPACES, ' ').trim();
}

/**
 * The text in at most `max` UTF-16 code units, as the contract counts them. A longer text ends at
 * the last whole word that fits, with "…". A first word longer than the limit is cut inside the word.
 */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - ELLIPSIS.length);
  if (HIGH_SURROGATE_AT_END.test(cut)) cut = cut.slice(0, -1);
  const lastSpace = cut.search(/\s\S*$/);
  if (!/\s/.test(text.charAt(cut.length)) && lastSpace > 0) cut = cut.slice(0, lastSpace);
  return `${cut.trimEnd()}${ELLIPSIS}`;
}

/**
 * The evidence of one card. Each condition keeps its best rows first, at most 3. When the card has
 * more rows than it can hold, each condition gives its best row, then its second, then its third,
 * in the order of the request, so no condition loses its best row to another condition's third.
 */
export function cardEvidence(hits: readonly EvidenceHit[], conditions: readonly Pick<Condition, 'id'>[]): CardEvidence[] {
  const rows = conditions.map(({ id }) => hits.filter((hit) => hit.condition === id).slice(0, MAX_CONDITION_ROWS));
  const picked: { at: number; turn: number; hit: EvidenceHit }[] = [];
  for (let turn = 0; turn < MAX_CONDITION_ROWS; turn += 1) {
    rows.forEach((condition, at) => {
      const hit = condition[turn];
      if (hit !== undefined && picked.length < MAX_CARD_EVIDENCE) picked.push({ at, turn, hit });
    });
  }
  return picked
    .sort((a, b) => a.at - b.at || a.turn - b.turn)
    .map(({ hit }) => ({ pointer: hit.pointer, condition: hit.condition, criterion: hit.criterion, text: cutAtWord(oneLine(hit.body), MAX_EVIDENCE_TEXT) }));
}
