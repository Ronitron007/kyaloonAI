import type { AttributeCode, PackId, Population, UnitCode } from './schema';
import { MAX_CARD_FACTS, type Card, type CardFact, type FactState, type ResolvedRequest } from './stored';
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
}): { ok: true; card: Card } | { ok: false; held: Population[] } {
  const { hit, product, facts, attributes, request, displayed } = input;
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
    },
  };
}
