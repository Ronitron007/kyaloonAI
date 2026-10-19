// Collection members (`context.query`, from kyaloonAI #46). Each kind has one fixed rule over
// product data. A type holds the products whose home node is in its subtree. An ingredient holds
// the products whose grading set contains the family: a set key joins its family slugs with '+',
// and a family slug never holds '+'. A combo holds the products whose grading set contains every
// family of the combo. A brand holds the products whose products.brand_id is the brand, so a v3
// product with no legacy score still counts (review of #46, find.unlisted_v3_products). Nobody
// adds a product by hand.
//
// Every join is an equality join. An eval has one grading set, so each product with a current
// eval gives one set key, and the set key splits once into its family slugs. An ingredient joins
// a slug on equality. A combo joins its first slug on equality and then checks the whole set.
// Each branch gives a product at most once, so `members` needs no DISTINCT.

/**
 * The CTEs that list the members of the collections in `source`, a CTE with the columns id, kind
 * and code. The last CTE is `members`, with one row (id, product_id) per member.
 */
export function membersCtes(source: string): string[] {
  const branches = [
    `SELECT src.id, p.id AS product_id FROM ${source} src`
      + ` JOIN public.category_nodes root ON src.kind = 'type' AND root.slug = src.code`
      + ` JOIN public.category_nodes home ON home.path OPERATOR(extensions.<@) root.path`
      + ` JOIN public.products p ON p.home_node_id = home.id`,
    `SELECT src.id, sp.product_id FROM set_parts sp JOIN ${source} src ON src.kind = 'ingredient' AND src.code = sp.slug`,
    `SELECT src.id, sp.product_id FROM set_parts sp JOIN ${source} src ON src.kind = 'combo' AND split_part(src.code, '+', 1) = sp.slug`
      + ` WHERE string_to_array(sp.set_key, '+') @> string_to_array(src.code, '+')`,
    `SELECT src.id, p.id AS product_id FROM ${source} src`
      + ` JOIN public.brands br ON src.kind = 'brand' AND br.slug = src.code`
      + ` JOIN public.products p ON p.brand_id = br.id`,
  ];
  return [
    `current_sets AS MATERIALIZED (SELECT p.id AS product_id, gs.set_key FROM public.products p`
      + ` CROSS JOIN LATERAL (SELECT cs.set_key FROM public.criterion_scores cs WHERE cs.eval_id = p.current_eval_id LIMIT 1) AS gs)`,
    `set_parts AS MATERIALIZED (SELECT g.product_id, g.set_key, part.slug FROM current_sets g`
      + ` CROSS JOIN LATERAL unnest(string_to_array(g.set_key, '+')) AS part(slug))`,
    `members AS MATERIALIZED (${branches.join(' UNION ALL ')})`,
  ];
}
