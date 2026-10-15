// Collection members (retrieval.contract.collections). Each kind has one fixed rule over product
// data. A type holds the products whose home node is in its subtree. An ingredient holds the
// products whose grading set contains the family: a set key joins its family slugs with '+', and a
// family slug never holds '+'. A combo holds the products whose grading set contains every family
// of the combo. A brand holds the products of the brand in llm_products, because chat_catalog_read
// cannot read brands.id. Nobody adds a product by hand.

export const COLLECTION_KINDS = ['type', 'ingredient', 'combo', 'brand'] as const;
export type CollectionKind = (typeof COLLECTION_KINDS)[number];

export function isCollectionKind(value: string): value is CollectionKind {
  return (COLLECTION_KINDS as readonly string[]).includes(value);
}

/**
 * The CTEs that list the members of the collections in `source`, a CTE with the columns id, kind
 * and code. The last CTE is `members`, with one row (id, product_id, via) per member.
 */
export function membersCtes(source: string, kinds: ReadonlySet<CollectionKind>): string[] {
  const branches: string[] = [];
  if (kinds.has('type')) {
    branches.push(`SELECT s.id, p.id AS product_id, 'type' AS via FROM ${source} s`
      + ` JOIN public.category_nodes root ON s.kind = 'type' AND root.slug = s.code`
      + ` JOIN public.category_nodes home ON home.path OPERATOR(extensions.<@) root.path`
      + ` JOIN public.products p ON p.home_node_id = home.id`);
  }
  if (kinds.has('ingredient')) {
    branches.push(`SELECT s.id, g.product_id, 'defining' AS via FROM ${source} s`
      + ` JOIN current_sets g ON s.kind = 'ingredient' AND s.code = ANY (string_to_array(g.set_key, '+'))`);
  }
  if (kinds.has('combo')) {
    branches.push(`SELECT s.id, g.product_id, 'set' AS via FROM ${source} s`
      + ` JOIN current_sets g ON s.kind = 'combo' AND string_to_array(g.set_key, '+') @> string_to_array(s.code, '+')`);
  }
  if (kinds.has('brand')) {
    branches.push(`SELECT s.id, lp.id AS product_id, 'brand' AS via FROM ${source} s`
      + ` JOIN public.llm_products lp ON s.kind = 'brand' AND lp.brand_slug = s.code`);
  }
  const ctes: string[] = [];
  if (kinds.has('ingredient') || kinds.has('combo')) {
    ctes.push(`current_sets AS (SELECT DISTINCT cs.product_id, cs.set_key FROM public.products p`
      + ` JOIN public.criterion_scores cs ON cs.eval_id = p.current_eval_id)`);
  }
  ctes.push(`members AS (${branches.length === 0
    ? 'SELECT NULL::text AS id, NULL::uuid AS product_id, NULL::text AS via WHERE FALSE'
    : branches.join(' UNION ALL ')})`);
  return ctes;
}
