-- A scale copy of tests/catalog/fixtures/find_products.sql, to time find_products at about the
-- scale of the design spike (`mvp.find_products`, limits: 6,834 v3 products). It runs as the
-- superuser on a throwaway cluster of scripts/catalog-test-db.sh, never on a live database. The
-- script runs it when CATALOG_TEST_SCALE is set:
--
--   psql -h 127.0.0.1 -p <port> -U postgres -d find_products_scale -1 -v n=200 -v rows=2 -f scripts/find-products-scale-load.sql
--
-- Each v3 product gets n copies under new ids, with its eval, criterion rows, price, buy links and
-- packs. Each copied eval gets its evidence rows `rows` times, the extra rows under a pointer with a
-- suffix, so an eval of the copy has more rows than an eval of today. With n = 200 and rows = 2,
-- the copy has 6,834 v3 products and 573,831 evidence rows.
\set ON_ERROR_STOP 1
SET session_replication_role = replica;

CREATE TEMP TABLE copies AS
SELECT p.id AS product_id, p.current_eval_id AS eval_id, c.k, gen_random_uuid() AS new_product, gen_random_uuid() AS new_eval
FROM products p CROSS JOIN generate_series(1, :n) AS c(k)
WHERE p.current_eval_id IS NOT NULL;

INSERT INTO products (id, category_id, brand_id, product_name, home_node_id, current_eval_id, tags, keywords, search_vector)
SELECT c.new_product, p.category_id, p.brand_id, p.product_name || ' (copy ' || c.k || ')', p.home_node_id, c.new_eval, p.tags, p.keywords, p.search_vector
FROM copies c JOIN products p ON p.id = c.product_id;

INSERT INTO product_evals (id, product_id, model, ran_at, final_score, score, envelope, eval_kind, pack_artifact_id, layout_artifact_id, pack_set_key, created_at)
SELECT c.new_eval, c.new_product, e.model, e.ran_at, e.final_score, e.score, e.envelope, e.eval_kind, e.pack_artifact_id, e.layout_artifact_id, e.pack_set_key, e.created_at
FROM copies c JOIN product_evals e ON e.id = c.eval_id;

INSERT INTO criterion_scores (eval_id, product_id, pack_artifact_id, set_key, criterion_id, raw_level, effective_level, pack_weight)
SELECT c.new_eval, c.new_product, cs.pack_artifact_id, cs.set_key, cs.criterion_id, cs.raw_level, cs.effective_level, cs.pack_weight
FROM copies c JOIN criterion_scores cs ON cs.eval_id = c.eval_id;

INSERT INTO evidence (eval_id, pointer, criterion, body, key, num, unit, status)
SELECT c.new_eval, CASE WHEN r.k = 1 THEN e.pointer ELSE e.pointer || '/' || r.k END, e.criterion, e.body, e.key, e.num, e.unit, e.status
FROM copies c JOIN evidence e ON e.eval_id = c.eval_id CROSS JOIN generate_series(1, :rows) AS r(k);

INSERT INTO current_prices (product_id, retailer_key, price_inr, is_primary, source, status, observed_at, is_stale)
SELECT c.new_product, cp.retailer_key, cp.price_inr, cp.is_primary, cp.source, cp.status, cp.observed_at, cp.is_stale
FROM copies c JOIN current_prices cp ON cp.product_id = c.product_id;

CREATE TEMP TABLE pack_copies AS
SELECT c.new_product, pk.id AS pack_id, gen_random_uuid() AS new_pack FROM copies c JOIN packs pk ON pk.product_id = c.product_id;
INSERT INTO packs (id, product_id, pack_quantity, pack_unit)
SELECT pc.new_pack, pc.new_product, pk.pack_quantity, pk.pack_unit FROM pack_copies pc JOIN packs pk ON pk.id = pc.pack_id;

-- A listing identity (marketplace, external_id) is unique, so a copy has no external id.
INSERT INTO buy_links (id, product_id, store_name, url, retailer_key, marketplace, external_id, is_primary, pack_id)
SELECT gen_random_uuid(), c.new_product, bl.store_name, bl.url, bl.retailer_key, bl.marketplace, NULL, bl.is_primary, pc.new_pack
FROM copies c JOIN buy_links bl ON bl.product_id = c.product_id
LEFT JOIN pack_copies pc ON pc.new_product = c.new_product AND pc.pack_id = bl.pack_id;

SET session_replication_role = origin;
ANALYZE;
