-- The answer-engine catalog fixture, loaded as the superuser by scripts/catalog-test-db.sh into a
-- database built from RealDose api/src/db/schema.sql. Product n has the id of product(n) in
-- tests/answer/fixtures.ts. The tests read it back as a login in chat_catalog_read.
\set ON_ERROR_STOP 1

INSERT INTO units (code, name) VALUES ('g', 'gram'), ('mg', 'milligram'), ('%', 'percent'), ('d', 'day'), ('paise', 'paise'), ('1', 'one');

INSERT INTO categories (id, slug, name) VALUES ('c0000000-0000-4000-8000-000000000001', 'fixture-shelf', 'Fixture shelf');
INSERT INTO brands (id, slug, name) VALUES
  ('b0000000-0000-4000-8000-000000000001', 'acme', 'Acme'),
  ('b0000000-0000-4000-8000-000000000002', 'bolt', 'Bolt Nutrition'),
  ('b0000000-0000-4000-8000-000000000003', 'cobalt', 'Cobalt Labs'),
  ('b0000000-0000-4000-8000-000000000004', 'delta', 'Delta Health'),
  ('b0000000-0000-4000-8000-000000000005', 'zeta', 'Zeta');

INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000001', NULL, 'supplements', 'supplements', 'Vitamins & Supplements', 'Dietary supplements.', 'kyaloon');
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'protein', 'protein-supplements', 'Protein Supplements', 'Protein powders and blends.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000005', 'd0000000-0000-4000-8000-000000000001', 'minerals', 'minerals', 'Minerals', 'Mineral supplements.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000001', 'creatine', 'creatine', 'Creatine', 'Creatine powders for strength training.', 'kyaloon');
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000002', 'whey', 'whey-protein', 'Whey Protein', 'Protein powder made from milk whey.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000002', 'yeast', 'yeast-protein', 'Yeast Protein', 'Protein powder made from yeast.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000008', 'd0000000-0000-4000-8000-000000000002', 'plant', 'plant-protein', 'Plant Protein', 'Protein powder made from peas and rice.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000006', 'd0000000-0000-4000-8000-000000000005', 'magnesium', 'magnesium', 'Magnesium', 'Magnesium supplements.', 'kyaloon');

INSERT INTO active_families (slug, display_name, status, taxonomy_category, macro_kind, forms, dose_bands, taxonomy_version, grading_rule_version, blob_key) VALUES
  ('whey-protein', 'Whey protein', 'active', 'protein', 'macronutrient', '[]', '{}', 'v1', 'v1', 'fixture/families/whey-protein.json'),
  ('creatine', 'Creatine', 'active', 'amino-acid', 'compound', '[]', '{}', 'v1', 'v1', 'fixture/families/creatine.json'),
  ('magnesium', 'Magnesium', 'active', 'mineral', 'micronutrient', '[]', '{}', 'v1', 'v1', 'fixture/families/magnesium.json');
INSERT INTO active_families (slug, display_name, status) VALUES ('yeast-protein', 'Yeast protein', 'draft');

INSERT INTO active_sets (key, created_by, name) VALUES
  ('whey-protein', 'fixture', NULL), ('creatine', 'fixture', NULL), ('magnesium', 'fixture', NULL), ('yeast-protein', 'fixture', NULL),
  ('creatine+whey-protein', 'fixture', 'Whey + Creatine');
INSERT INTO active_set_members (set_key, active_slug) VALUES
  ('whey-protein', 'whey-protein'), ('creatine', 'creatine'), ('magnesium', 'magnesium'), ('yeast-protein', 'yeast-protein'),
  ('creatine+whey-protein', 'creatine'), ('creatine+whey-protein', 'whey-protein');

INSERT INTO composer_artifacts (id, kind, set_key, version, blob_key, sha256, authored_at) VALUES
  ('e0000000-0000-4000-8000-000000000001', 'pack', 'whey-protein', 'v1', 'fixture/packs/whey-protein.json', 'fixture-1', now()),
  ('e0000000-0000-4000-8000-000000000002', 'pack', 'creatine', 'v1', 'fixture/packs/creatine.json', 'fixture-2', now()),
  ('e0000000-0000-4000-8000-000000000003', 'pack', 'magnesium', 'v1', 'fixture/packs/magnesium.json', 'fixture-3', now()),
  ('e0000000-0000-4000-8000-000000000004', 'pack', 'yeast-protein', 'v1', 'fixture/packs/yeast-protein.json', 'fixture-4', now()),
  ('e0000000-0000-4000-8000-000000000005', 'pack', 'creatine+whey-protein', 'v1', 'fixture/packs/creatine-whey.json', 'fixture-5', now());

-- 'wehy' is a seed alias, so chat reads it. 'zzq' waits for review, so chat never sees it.
INSERT INTO search_aliases (normalized, node_slug, family_slug, language, source, reviewed) VALUES
  ('wehy', 'whey-protein', NULL, 'en', 'seed', false),
  ('zzq', NULL, 'magnesium', 'en', 'ai_proposed', false);

INSERT INTO attributes (id, key, label, shape, polarity, canonical_unit, denominator, enum_values, many, meaning, source) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'price_per_pack', 'Price per pack', 'amount', 'less_is_better', 'paise', 'per_size', NULL, false, 'The stored pack price.', 'offer'),
  ('a0000000-0000-4000-8000-000000000002', 'price_per_serving', 'Price per serving', 'amount', 'less_is_better', 'paise', 'per_serving', NULL, false, 'Pack price over servings.', 'computed'),
  ('a0000000-0000-4000-8000-000000000003', 'protein_per_serving_g', 'Protein per serving', 'amount', 'more_is_better', 'g', 'per_serving', NULL, false, 'Grams of protein in one serving.', 'fact'),
  ('a0000000-0000-4000-8000-000000000004', 'protein_share_of_powder', 'Protein share of the powder', 'ratio', 'more_is_better', '%', 'none', NULL, false, 'Protein as a share of the powder.', 'fact'),
  ('a0000000-0000-4000-8000-000000000005', 'whey_form', 'Whey form', 'choice', 'neither', NULL, NULL, '{concentrate,isolate,hydrolyzed,native}', false, 'The whey form on the label.', 'fact'),
  ('a0000000-0000-4000-8000-000000000006', 'protein_sources', 'Protein sources', 'choice', 'neither', NULL, NULL, '{whey,casein,soy,pea}', true, 'Each protein source on the label.', 'fact'),
  ('a0000000-0000-4000-8000-000000000007', 'diet_vegetarian', 'Vegetarian', 'flag', 'neither', NULL, NULL, NULL, false, 'The label says vegetarian.', 'fact'),
  ('a0000000-0000-4000-8000-000000000008', 'diet_vegan', 'Vegan', 'flag', 'neither', NULL, NULL, NULL, false, 'The label says vegan.', 'fact'),
  ('a0000000-0000-4000-8000-000000000009', 'allergen_milk', 'Contains milk', 'flag', 'neither', NULL, NULL, NULL, false, 'The product contains milk.', 'fact'),
  ('a0000000-0000-4000-8000-000000000010', 'shelf_life_after_opening', 'Shelf life after opening', 'span', 'more_is_better', 'd', NULL, NULL, false, 'Days of use after opening.', 'fact'),
  ('a0000000-0000-4000-8000-000000000011', 'evidence_grade', 'Evidence grade', 'step', 'neither', NULL, NULL, '{a,b,c}', false, 'The grade of the evidence.', 'fact'),
  ('a0000000-0000-4000-8000-000000000012', 'dose_g_per_day', 'Dose per day', 'range', 'neither', 'g', 'per_day', NULL, false, 'The daily dose range on the label.', 'fact'),
  ('a0000000-0000-4000-8000-000000000013', 'magnesium_per_day_mg', 'Magnesium per day', 'amount', 'neither', 'mg', 'per_day', NULL, false, 'Elemental magnesium per day.', 'fact'),
  ('a0000000-0000-4000-8000-000000000014', 'label_claims', 'Label claims', 'text', 'neither', NULL, NULL, NULL, false, 'The claims on the label.', 'fact'),
  ('a0000000-0000-4000-8000-000000000015', 'servings_per_pack', 'Servings per pack', 'amount', 'neither', '1', 'per_size', NULL, false, 'Servings in one pack.', 'pack');

-- Whey shows every field kind. Yeast and plant share four fields with whey, and yeast does not rank on protein.
INSERT INTO node_attributes (node_id, attribute_id, filterable, comparable, displayed) VALUES
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000002', true, true, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000003', true, true, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000004', false, true, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000005', true, false, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000006', true, false, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000007', true, false, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000008', true, false, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000009', true, false, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000010', true, true, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000011', true, false, false),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000014', false, false, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000015', false, false, false),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000003', true, false, true),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000007', true, false, true),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000008', true, false, false),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000003', true, true, true),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000007', true, false, false),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000008', true, false, false),
  ('d0000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-000000000013', true, true, true),
  ('d0000000-0000-4000-8000-000000000006', 'a0000000-0000-4000-8000-000000000007', true, false, true),
  ('d0000000-0000-4000-8000-000000000007', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000007', 'a0000000-0000-4000-8000-000000000012', true, true, true),
  ('d0000000-0000-4000-8000-000000000007', 'a0000000-0000-4000-8000-000000000007', true, false, true);

-- final_score is the legacy score that puts a product in llm_products. Product 8 has none.
INSERT INTO products (id, category_id, brand_id, product_name, final_score, rubric_version, price_inr, home_node_id, variant_axes) VALUES
  ('1a000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Acme Raw Whey Isolate', 4.2, 'v2', 1899, 'd0000000-0000-4000-8000-000000000003', '{"flavour": "unflavoured", "pack_size": "1 kg"}'),
  ('1a000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'Bolt Whey Gold', 3.5, 'v2', 2999, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000003', 'Cobalt Whey Blend', 3.8, 'v2', 1499, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000004', 'Delta Whey Lite', 3.0, 'v2', 1299, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Acme Whey Chocolate', 4.0, 'v2', 1999, 'd0000000-0000-4000-8000-000000000003', '{"flavour": "chocolate"}'),
  ('1a000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'Bolt Whey Delisted', 3.7, 'v2', 1799, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000003', 'Cobalt Whey Ungraded', 3.9, 'v2', 1599, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000005', 'Zeta Whey Unlisted', NULL, NULL, 1699, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'Bolt Whey Creatine Stack', 3.5, 'v2', 2499, 'd0000000-0000-4000-8000-000000000003', '{}'),
  ('1a000000-0000-4000-8000-000000000010', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000003', 'Cobalt Yeast Protein', 3.9, 'v2', 1799, 'd0000000-0000-4000-8000-000000000004', '{}'),
  ('1a000000-0000-4000-8000-000000000011', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Acme Magnesium Glycinate', 4.1, 'v2', 699, 'd0000000-0000-4000-8000-000000000006', '{}'),
  ('1a000000-0000-4000-8000-000000000012', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000004', 'Delta Magnesium Citrate', 3.4, 'v2', 499, 'd0000000-0000-4000-8000-000000000006', '{}');
INSERT INTO products (id, category_id, brand_id, product_name, final_score, rubric_version, price_inr, home_node_id)
SELECT ('1a000000-0000-4000-8000-' || lpad((100 + n)::text, 12, '0'))::uuid, 'c0000000-0000-4000-8000-000000000001',
       (CASE WHEN n % 2 = 1 THEN 'b0000000-0000-4000-8000-000000000001' ELSE 'b0000000-0000-4000-8000-000000000002' END)::uuid,
       'Creatine Monohydrate ' || n, 3.0, 'v2', 500 + 10 * n, 'd0000000-0000-4000-8000-000000000007'
FROM generate_series(1, 23) AS n;

-- Product 3 has no current_prices row, so its price is the seed. Product 6 is delisted.
INSERT INTO current_prices (product_id, retailer_key, price_inr, is_primary, source, status, observed_at)
SELECT p.id, 'amazon_in', p.price_inr, true, 'fixture', CASE WHEN p.id = '1a000000-0000-4000-8000-000000000006' THEN 'delisted' ELSE 'ok' END, now()
FROM products p WHERE p.id <> '1a000000-0000-4000-8000-000000000003';
UPDATE current_prices SET price_inr = 1849 WHERE product_id = '1a000000-0000-4000-8000-000000000001';

-- One current eval per graded product, with the six universal criteria. Product 7 has no eval.
CREATE TEMP TABLE graded (n int, set_key text, artifact uuid, levels numeric[]);
INSERT INTO graded VALUES
  (1, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{9,9,8,7,8,8}'),
  (2, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{7,7,7,7,7,7}'),
  (3, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{8,7,7,7,7,7}'),
  (4, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{6,6,6,6,6,6}'),
  (5, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{8,8,8,8,8,8}'),
  (6, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{7.5,7.5,7.5,7.5,7.5,7.5}'),
  (8, 'whey-protein', 'e0000000-0000-4000-8000-000000000001', '{9,9,9,9,9,9}'),
  (9, 'creatine+whey-protein', 'e0000000-0000-4000-8000-000000000005', '{7,7,7,7,7,7}'),
  (10, 'yeast-protein', 'e0000000-0000-4000-8000-000000000004', '{8.5,8.5,8.5,8.5,8.5,8.5}'),
  (11, 'magnesium', 'e0000000-0000-4000-8000-000000000003', '{8,8,8,8,8,8}'),
  (12, 'magnesium', 'e0000000-0000-4000-8000-000000000003', '{7,7,7,7,7,7}');
INSERT INTO graded SELECT 100 + n, 'creatine', 'e0000000-0000-4000-8000-000000000002', array_fill(5 + 0.2 * n, ARRAY[6]) FROM generate_series(1, 23) AS n;

INSERT INTO product_evals (id, product_id, ran_at, final_score, score, envelope, pack_artifact_id, pack_set_key)
SELECT ('f0000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid, ('1a000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid,
       now(), 7.0, '{}', '{}', g.artifact, g.set_key
FROM graded g;
INSERT INTO criterion_scores (eval_id, product_id, pack_artifact_id, set_key, criterion_id, raw_level, effective_level, pack_weight)
SELECT ('f0000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid, ('1a000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid,
       g.artifact, g.set_key, w.criterion, g.levels[w.i], g.levels[w.i], w.weight
FROM graded g
CROSS JOIN (VALUES (1, 'dosage', 0.32), (2, 'form', 0.20), (3, 'safety_interactions', 0.16), (4, 'formulation_cofactors', 0.12),
                   (5, 'additive_profile', 0.10), (6, 'communication', 0.10)) AS w(i, criterion, weight);
UPDATE products p SET current_eval_id = ('f0000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid
FROM graded g WHERE p.id = ('1a000000-0000-4000-8000-' || lpad(g.n::text, 12, '0'))::uuid;

-- Facts: every state, every comparator, and a flag that only an implication sets. Only a range
-- attribute holds a fact with the comparator between (the facts_shape trigger).
CREATE TEMP TABLE fact_rows (n int, attribute text, state text, comparator text, num numeric, num_upper numeric,
                             bool boolean, enum_value text, set_value text[], absent_reason text);
INSERT INTO fact_rows VALUES
  (1, 'protein_per_serving_g', 'valid', 'eq', 27, NULL, NULL, NULL, NULL, NULL),
  (1, 'protein_share_of_powder', 'valid', 'eq', 80, NULL, NULL, NULL, NULL, NULL),
  (1, 'whey_form', 'valid', 'eq', NULL, NULL, NULL, 'isolate', NULL, NULL),
  (1, 'protein_sources', 'valid', 'eq', NULL, NULL, NULL, NULL, '{whey}', NULL),
  (1, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (1, 'allergen_milk', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (1, 'shelf_life_after_opening', 'valid', 'gte', 90, NULL, NULL, NULL, NULL, NULL),
  (1, 'evidence_grade', 'valid', 'eq', NULL, NULL, NULL, 'a', NULL, NULL),
  (2, 'protein_per_serving_g', 'valid', 'eq', 24, NULL, NULL, NULL, NULL, NULL),
  (2, 'protein_share_of_powder', 'valid', 'gte', 70, NULL, NULL, NULL, NULL, NULL),
  (2, 'whey_form', 'valid', 'eq', NULL, NULL, NULL, 'concentrate', NULL, NULL),
  (2, 'protein_sources', 'valid', 'eq', NULL, NULL, NULL, NULL, '{whey,casein}', NULL),
  (2, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (2, 'allergen_milk', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (2, 'shelf_life_after_opening', 'valid', 'eq', 60, NULL, NULL, NULL, NULL, NULL),
  (2, 'evidence_grade', 'valid', 'eq', NULL, NULL, NULL, 'b', NULL, NULL),
  (3, 'protein_per_serving_g', 'valid', 'eq', 25.5, NULL, NULL, NULL, NULL, NULL),
  (3, 'protein_share_of_powder', 'valid', 'lte', 75, NULL, NULL, NULL, NULL, NULL),
  (3, 'whey_form', 'valid', 'eq', NULL, NULL, NULL, 'hydrolyzed', NULL, NULL),
  (3, 'diet_vegetarian', 'absent', NULL, NULL, NULL, NULL, NULL, NULL, 'not_reported'),
  (3, 'shelf_life_after_opening', 'valid', 'lte', 120, NULL, NULL, NULL, NULL, NULL),
  (3, 'evidence_grade', 'valid', 'eq', NULL, NULL, NULL, 'c', NULL, NULL),
  (4, 'protein_per_serving_g', 'valid', 'lt', 20, NULL, NULL, NULL, NULL, NULL),
  (4, 'protein_share_of_powder', 'absent', NULL, NULL, NULL, NULL, NULL, NULL, 'not_tested'),
  (4, 'whey_form', 'conflict', NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  (4, 'diet_vegan', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (4, 'allergen_milk', 'valid', 'eq', NULL, NULL, false, NULL, NULL, NULL),
  (5, 'protein_per_serving_g', 'valid', 'gte', 22, NULL, NULL, NULL, NULL, NULL),
  (5, 'protein_share_of_powder', 'valid', 'lt', 85, NULL, NULL, NULL, NULL, NULL),
  (5, 'whey_form', 'valid', 'eq', NULL, NULL, NULL, 'isolate', NULL, NULL),
  (5, 'diet_vegetarian', 'stale', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (5, 'shelf_life_after_opening', 'valid', 'gt', 30, NULL, NULL, NULL, NULL, NULL),
  (6, 'protein_per_serving_g', 'valid', 'eq', 30, NULL, NULL, NULL, NULL, NULL),
  (8, 'protein_per_serving_g', 'valid', 'lte', 28, NULL, NULL, NULL, NULL, NULL),
  (8, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (9, 'protein_per_serving_g', 'valid', 'gte', 24, NULL, NULL, NULL, NULL, NULL),
  (9, 'protein_sources', 'valid', 'eq', NULL, NULL, NULL, NULL, '{whey}', NULL),
  (9, 'dose_g_per_day', 'valid', 'between', 3, 3, NULL, NULL, NULL, NULL),
  (10, 'protein_per_serving_g', 'valid', 'gt', 20, NULL, NULL, NULL, NULL, NULL),
  (10, 'protein_sources', 'valid', 'eq', NULL, NULL, NULL, NULL, '{soy}', NULL),
  (10, 'diet_vegan', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (10, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, false, NULL, NULL, NULL),
  (10, 'allergen_milk', 'valid', 'eq', NULL, NULL, false, NULL, NULL, NULL),
  (11, 'magnesium_per_day_mg', 'valid', 'eq', 200, NULL, NULL, NULL, NULL, NULL),
  (11, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL),
  (12, 'magnesium_per_day_mg', 'valid', 'eq', 350, NULL, NULL, NULL, NULL, NULL),
  (12, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL);
INSERT INTO fact_rows SELECT 100 + n, 'dose_g_per_day', 'valid', 'between', 2 + n % 3, 5 + n % 3, NULL, NULL, NULL, NULL FROM generate_series(1, 23) AS n;
INSERT INTO fact_rows SELECT 100 + n, 'diet_vegetarian', 'valid', 'eq', NULL, NULL, true, NULL, NULL, NULL FROM generate_series(1, 23) AS n;

INSERT INTO facts (product_id, attribute_id, comparator, num, num_upper, bool, enum_value, set_value, precision, state, absent_reason, claims, decided_by)
SELECT ('1a000000-0000-4000-8000-' || lpad(r.n::text, 12, '0'))::uuid, a.id, r.comparator, r.num, r.num_upper, r.bool, r.enum_value,
       r.set_value, CASE WHEN r.state IN ('valid', 'stale') THEN 'exact' END, r.state, r.absent_reason,
       '[{"source_kind": "eval", "observed_at": "2026-09-01T00:00:00Z"}]', 'eval'
FROM fact_rows r JOIN attributes a ON a.key = r.attribute;

-- Health rules: a reviewed exclusion, a reviewed caution with a threshold, a clearance, and one rule that waits for review.
INSERT INTO population_rules (population_key, node_id, active_slug, rule, threshold, clip_ref, reviewed) VALUES
  ('kidney_disease', NULL, 'magnesium', 'exclude', NULL, '{}', true),
  ('blood_thinners', NULL, 'magnesium', 'caution', '{"attribute_key": "magnesium_per_day_mg", "comparator": "gte", "value": 300}', '{}', true),
  ('older-adults', 'd0000000-0000-4000-8000-000000000002', NULL, 'clear', NULL, '{}', true),
  ('pregnant-lactating', 'd0000000-0000-4000-8000-000000000003', NULL, 'exclude', NULL, '{}', false);

REFRESH MATERIALIZED VIEW llm_products;
REFRESH MATERIALIZED VIEW llm_evaluations;
