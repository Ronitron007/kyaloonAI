-- A generated catalog on top of tests/catalog/fixtures/category_context.sql, to time
-- get_category_context at the planning load (`context.numbers`). It runs as the superuser on a
-- throwaway cluster of scripts/catalog-test-db.sh, never on a live database:
--
--   psql -h 127.0.0.1 -p <port> -U postgres -d catalog -1 -v n=10000 -f scripts/catalog-scale-load.sql
--
-- The rates follow live: about 1 brand for 33 products, 9 tags and 17 keywords for each product
-- (7 of them used by that product only), 9 criterion rows for each eval. 1 product in 100 is whey.
\set ON_ERROR_STOP 1
SELECT setseed(0.42);

INSERT INTO brands (id, slug, name)
SELECT gen_random_uuid(), 'gb-' || lpad(i::text, 5, '0'), 'Gen Brand ' || i FROM generate_series(1, greatest(:n / 33, 1)) AS i;

-- 30 middle nodes under the root, with 10 leaves each.
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source)
SELECT gen_random_uuid(), 'd0000000-0000-4000-8000-000000000001', 'gm' || m, 'gen-mid-' || m, 'Gen Middle ' || m, 'Generated middle type ' || m || '.', 'kyaloon'
FROM generate_series(1, 30) AS m;
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source)
SELECT gen_random_uuid(), mid.id, 'gl' || l, 'gen-leaf-' || substr(mid.slug, 9) || '-' || l, 'Gen Leaf ' || substr(mid.slug, 9) || ' ' || l,
       'Generated leaf type ' || l || '.', 'kyaloon'
FROM category_nodes mid CROSS JOIN generate_series(1, 10) AS l WHERE mid.slug LIKE 'gen-mid-%';

INSERT INTO active_families (slug, display_name, aliases, status, taxonomy_category, macro_kind, forms, dose_bands, taxonomy_version, grading_rule_version, blob_key)
SELECT 'gf-' || lpad(i::text, 4, '0'), 'Gen Family ' || i, ARRAY['gen alias ' || i], 'active', 'generated', 'compound', '[]', '{}', 'v1', 'v1', 'gen/families/' || i || '.json'
FROM generate_series(1, 500) AS i;
INSERT INTO active_sets (key, created_by, name) SELECT 'gf-' || lpad(i::text, 4, '0'), 'generated', NULL FROM generate_series(1, 500) AS i;
INSERT INTO active_set_members (set_key, active_slug) SELECT 'gf-' || lpad(i::text, 4, '0'), 'gf-' || lpad(i::text, 4, '0') FROM generate_series(1, 500) AS i;
INSERT INTO active_sets (key, created_by, name)
SELECT 'gf-' || lpad(i::text, 4, '0') || '+gf-' || lpad((i + 250)::text, 4, '0'), 'generated', 'Gen Combo ' || i FROM generate_series(1, 100) AS i;
INSERT INTO active_set_members (set_key, active_slug)
SELECT s.key, m.slug FROM active_sets s CROSS JOIN LATERAL unnest(string_to_array(s.key, '+')) AS m(slug) WHERE s.created_by = 'generated' AND s.key LIKE '%+%';
INSERT INTO composer_artifacts (id, kind, set_key, version, blob_key, sha256, authored_at)
SELECT gen_random_uuid(), 'pack', s.key, 'v1', 'gen/packs/' || s.key || '.json', 'gen-' || s.key, now() FROM active_sets s WHERE s.created_by = 'generated';

CREATE TEMP TABLE gen_brand AS SELECT row_number() OVER (ORDER BY slug) AS k, id FROM brands WHERE slug LIKE 'gb-%';
CREATE TEMP TABLE gen_leaf AS SELECT row_number() OVER (ORDER BY slug) AS k, id FROM category_nodes WHERE slug LIKE 'gen-leaf-%';
CREATE TEMP TABLE gen_set AS SELECT row_number() OVER (ORDER BY key) AS k, key FROM active_sets WHERE created_by = 'generated';

INSERT INTO products (id, category_id, brand_id, product_name, final_score, rubric_version, price_inr, home_node_id, tags, keywords)
SELECT ('2b000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       CASE WHEN i % 100 = 0 THEN 'c0000000-0000-4000-8000-000000000001'::uuid ELSE 'c0000000-0000-4000-8000-000000000004'::uuid END,
       b.id,
       CASE WHEN i % 100 = 0 THEN 'Gen Whey Protein ' || i ELSE 'Gen Product ' || i END,
       3.5, 'v2', 300 + (i % 3000), l.id,
       ARRAY(SELECT 'tag-' || (1 + (i * 7 + t * 31) % 239) FROM generate_series(1, 9) AS t),
       ARRAY(SELECT 'g' || lpad((1 + (i + k * 13) % 50)::text, 2, '0') || '-v' || (1 + (i * 3 + k * 17) % 40) FROM generate_series(1, 10) AS k)
         || ARRAY(SELECT 'u-' || i || '-' || k FROM generate_series(1, 7) AS k)
FROM generate_series(1, :n) AS i
JOIN gen_brand b ON b.k = 1 + i % (SELECT count(*) FROM gen_brand)
JOIN gen_leaf l ON l.k = 1 + i % (SELECT count(*) FROM gen_leaf);

INSERT INTO product_evals (id, product_id, ran_at, final_score, score, envelope, pack_artifact_id, pack_set_key)
SELECT ('2e000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, ('2b000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       now(), 7.0, '{}', '{}', a.id, s.key
FROM generate_series(1, :n) AS i
JOIN gen_set s ON s.k = 1 + (i * 7) % (SELECT count(*) FROM gen_set)
JOIN composer_artifacts a ON a.set_key = s.key;
INSERT INTO criterion_scores (eval_id, product_id, pack_artifact_id, set_key, criterion_id, raw_level, effective_level, pack_weight)
SELECT e.id, e.product_id, e.pack_artifact_id, e.pack_set_key, 'c' || c, 7, 7, 0.1
FROM product_evals e CROSS JOIN generate_series(1, 9) AS c WHERE e.id::text LIKE '2e000000-%';
UPDATE products p SET current_eval_id = e.id FROM product_evals e WHERE e.product_id = p.id AND e.id::text LIKE '2e000000-%';

REFRESH MATERIALIZED VIEW llm_products;
ANALYZE;
