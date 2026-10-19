// Collection members (`context.query`, from kyaloonAI #46). Each kind has one fixed rule over
// product data. A type holds the products whose home node is in its subtree. An ingredient holds
// the products whose grading set contains the family: a set key joins its family slugs with '+',
// and a family slug never holds '+'. A combo holds the products whose grading set contains every
// family of the combo. A brand holds the products whose products.brand_id is the brand, so a v3
// product with no legacy score still counts (review of #46, find.unlisted_v3_products). Nobody
// adds a product by hand.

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
    `SELECT src.id, g.product_id FROM ${source} src`
      + ` JOIN current_sets g ON src.kind = 'ingredient' AND src.code = ANY (string_to_array(g.set_key, '+'))`,
    `SELECT src.id, g.product_id FROM ${source} src`
      + ` JOIN current_sets g ON src.kind = 'combo' AND string_to_array(g.set_key, '+') @> string_to_array(src.code, '+')`,
    `SELECT src.id, p.id AS product_id FROM ${source} src`
      + ` JOIN public.brands br ON src.kind = 'brand' AND br.slug = src.code`
      + ` JOIN public.products p ON p.brand_id = br.id`,
  ];
  return [
    `current_sets AS (SELECT DISTINCT cs.product_id, cs.set_key FROM public.products p`
      + ` JOIN public.criterion_scores cs ON cs.eval_id = p.current_eval_id)`,
    `members AS (SELECT DISTINCT u.id, u.product_id FROM (${branches.join(' UNION ALL ')}) AS u)`,
  ];
}
