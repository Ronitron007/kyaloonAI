-- The get_category_context fixture, loaded as the superuser by scripts/catalog-test-db.sh into a
-- database built from RealDose api/src/db/schema.sql at c8341abe. The tests read it back as a
-- login in chat_catalog_read.
--
-- The shape follows the live catalog of 2026-10-19 (`context.numbers`): whey is a minority of the
-- catalog, and no brand holds more than a fifth of the whey products. 20 whey products, 80
-- products with a home node, 81 products in all.
\set ON_ERROR_STOP 1

INSERT INTO units (code, name) VALUES ('g', 'gram'), ('mg', 'milligram'), ('paise', 'paise');

INSERT INTO categories (id, slug, name) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'whey-protein', 'Whey Protein'),
  ('c0000000-0000-4000-8000-000000000002', 'plant-protein', 'Plant Protein'),
  ('c0000000-0000-4000-8000-000000000003', 'creatine', 'Creatine'),
  ('c0000000-0000-4000-8000-000000000004', 'multivitamin', 'Multivitamin'),
  ('c0000000-0000-4000-8000-000000000005', 'fish-oil', 'Fish Oil'),
  ('c0000000-0000-4000-8000-000000000006', 'magnesium', 'Magnesium'),
  ('c0000000-0000-4000-8000-000000000007', 'ashwagandha', 'Ashwagandha');

INSERT INTO brands (id, slug, name) VALUES
  ('b0000000-0000-4000-8000-000000000001', 'muscleblaze', 'MuscleBlaze'),
  ('b0000000-0000-4000-8000-000000000002', 'nutrabay', 'Nutrabay'),
  ('b0000000-0000-4000-8000-000000000003', 'acme', 'Acme'),
  ('b0000000-0000-4000-8000-000000000004', 'bolt', 'Bolt Nutrition'),
  ('b0000000-0000-4000-8000-000000000005', 'cobalt', 'Cobalt Labs'),
  ('b0000000-0000-4000-8000-000000000006', 'delta', 'Delta Health'),
  ('b0000000-0000-4000-8000-000000000007', 'zeta', 'Zeta'),
  ('b0000000-0000-4000-8000-000000000008', 'avvatar', 'Avvatar'),
  ('b0000000-0000-4000-8000-000000000009', 'himalaya', 'Himalaya'),
  ('b0000000-0000-4000-8000-000000000010', 'oziva', 'OZiva'),
  ('b0000000-0000-4000-8000-000000000011', 'wellbeing', 'Wellbeing Nutrition');

INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000001', NULL, 'supplements', 'supplements', 'Vitamins & Supplements', 'Dietary supplements.', 'kyaloon');
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'protein', 'protein-supplements', 'Protein Supplements', 'Protein powders and blends.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000005', 'd0000000-0000-4000-8000-000000000001', 'creatine', 'creatine', 'Creatine', 'Creatine for strength training.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000006', 'd0000000-0000-4000-8000-000000000001', 'vitamins', 'multivitamins', 'Multivitamins', 'Daily vitamin and mineral tablets.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000007', 'd0000000-0000-4000-8000-000000000001', 'minerals', 'minerals', 'Minerals', 'Mineral supplements.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000009', 'd0000000-0000-4000-8000-000000000001', 'herbs', 'herbal-supplements', 'Herbal Supplements', 'Ayurvedic herbs and extracts.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000011', 'd0000000-0000-4000-8000-000000000001', 'omega3', 'fish-oil', 'Fish Oil', 'Omega-3 capsules.', 'kyaloon');
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source) VALUES
  ('d0000000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000002', 'whey', 'whey-protein', 'Whey Protein', 'Protein powder made from milk whey.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000002', 'plant', 'plant-protein', 'Plant Protein', 'Protein powder made from peas and rice.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000008', 'd0000000-0000-4000-8000-000000000007', 'magnesium', 'magnesium', 'Magnesium', 'Magnesium for sleep and muscle cramps.', 'kyaloon'),
  ('d0000000-0000-4000-8000-000000000010', 'd0000000-0000-4000-8000-000000000009', 'ashwagandha', 'ashwagandha', 'Ashwagandha', 'Root extract taken for stress.', 'kyaloon');
-- A retired node never comes back.
INSERT INTO category_nodes (id, parent_id, label, slug, name, description, source, status) VALUES
  ('d0000000-0000-4000-8000-000000000012', 'd0000000-0000-4000-8000-000000000002', 'casein', 'casein-protein', 'Casein Protein', 'Slow protein from milk.', 'kyaloon', 'retired');

-- The aliases hold label spellings, also in Devanagari and in Hinglish. A draft family is not a collection.
INSERT INTO active_families (slug, display_name, aliases, status, taxonomy_category, macro_kind, forms, dose_bands, taxonomy_version, grading_rule_version, blob_key) VALUES
  ('whey-protein', 'Whey protein', '{"whey concentrate","whey isolate"}', 'active', 'protein', 'macronutrient', '[]', '{}', 'v1', 'v1', 'fixture/families/whey-protein.json'),
  ('creatine', 'Creatine', '{"creatine monohydrate"}', 'active', 'amino-acid', 'compound', '[]', '{}', 'v1', 'v1', 'fixture/families/creatine.json'),
  ('magnesium', 'Magnesium', '{"magnesium glycinate","magnesium citrate"}', 'active', 'mineral', 'micronutrient', '[]', '{}', 'v1', 'v1', 'fixture/families/magnesium.json'),
  ('ashwagandha', 'Ashwagandha', '{"अश्वगंधा","asgandh","Withania somnifera"}', 'active', 'herb', 'botanical', '[]', '{}', 'v1', 'v1', 'fixture/families/ashwagandha.json');
INSERT INTO active_families (slug, display_name, aliases, status) VALUES ('shilajit', 'Shilajit', '{"शिलाजीत"}', 'draft');

INSERT INTO active_sets (key, created_by, name) VALUES
  ('whey-protein', 'fixture', NULL), ('creatine', 'fixture', NULL), ('magnesium', 'fixture', NULL), ('ashwagandha', 'fixture', NULL),
  ('creatine+whey-protein', 'fixture', 'Whey + Creatine');
INSERT INTO active_set_members (set_key, active_slug) VALUES
  ('whey-protein', 'whey-protein'), ('creatine', 'creatine'), ('magnesium', 'magnesium'), ('ashwagandha', 'ashwagandha'),
  ('creatine+whey-protein', 'creatine'), ('creatine+whey-protein', 'whey-protein');

INSERT INTO composer_artifacts (id, kind, set_key, version, blob_key, sha256, authored_at) VALUES
  ('e0000000-0000-4000-8000-000000000001', 'pack', 'whey-protein', 'v1', 'fixture/packs/whey-protein.json', 'fixture-1', now()),
  ('e0000000-0000-4000-8000-000000000002', 'pack', 'creatine', 'v1', 'fixture/packs/creatine.json', 'fixture-2', now()),
  ('e0000000-0000-4000-8000-000000000003', 'pack', 'magnesium', 'v1', 'fixture/packs/magnesium.json', 'fixture-3', now()),
  ('e0000000-0000-4000-8000-000000000004', 'pack', 'ashwagandha', 'v1', 'fixture/packs/ashwagandha.json', 'fixture-4', now()),
  ('e0000000-0000-4000-8000-000000000005', 'pack', 'creatine+whey-protein', 'v1', 'fixture/packs/creatine-whey.json', 'fixture-5', now());

INSERT INTO attributes (id, key, label, shape, polarity, canonical_unit, denominator, enum_values, many, meaning, source) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'price_per_pack', 'Price per pack', 'amount', 'less_is_better', 'paise', 'per_size', NULL, false, 'The stored pack price.', 'offer'),
  ('a0000000-0000-4000-8000-000000000002', 'protein_per_serving_g', 'Protein per serving', 'amount', 'more_is_better', 'g', 'per_serving', NULL, false, 'Grams of protein in one serving.', 'fact'),
  ('a0000000-0000-4000-8000-000000000003', 'whey_form', 'Whey form', 'choice', 'neither', NULL, NULL, '{concentrate,isolate,hydrolyzed}', false, 'The whey form on the label.', 'fact'),
  ('a0000000-0000-4000-8000-000000000004', 'magnesium_per_day_mg', 'Magnesium per day', 'amount', 'neither', 'mg', 'per_day', NULL, false, 'Elemental magnesium per day.', 'fact');

-- Whey and plant share two fields, so their parent lists those two.
INSERT INTO node_attributes (node_id, attribute_id, filterable, comparable, displayed) VALUES
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000002', true, true, true),
  ('d0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000003', true, false, true),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000002', true, false, true),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000001', true, true, true),
  ('d0000000-0000-4000-8000-000000000008', 'a0000000-0000-4000-8000-000000000004', true, true, true);

-- n is the product number: product n has the id 1a000000-0000-4000-8000-<n, 12 digits>.
CREATE TEMP TABLE fixture_products (
  n int, brand text, category text, node text, set_key text, name text, price int, tags text[], keywords text[]
);
INSERT INTO fixture_products VALUES
  -- 20 whey products. Zeta's has no legacy score, so it is not in llm_products.
  (1, 'muscleblaze', 'whey-protein', 'whey-protein', 'whey-protein', 'MuscleBlaze Biozyme Performance Whey', 2999,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (2, 'muscleblaze', 'whey-protein', 'whey-protein', 'whey-protein', 'MuscleBlaze Raw Whey Protein Concentrate', 1999,
   '{vegetarian,sugar-free}', '{flavour-unflavoured,origin-country-india}'),
  (3, 'muscleblaze', 'whey-protein', 'whey-protein', 'whey-protein', 'MuscleBlaze Whey Gold Isolate', 3499,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (4, 'nutrabay', 'whey-protein', 'whey-protein', 'whey-protein', 'Nutrabay Gold Whey', 2499,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-vanilla,origin-country-india}'),
  (5, 'nutrabay', 'whey-protein', 'whey-protein', 'whey-protein', 'Nutrabay Pure Whey Isolate', 3299,
   '{vegetarian,sugar-free}', '{sweetener-stevia,flavour-unflavoured,origin-country-india}'),
  (6, 'nutrabay', 'whey-protein', 'whey-protein', 'whey-protein', 'Nutrabay Whey Blend', 1899,
   '{vegetarian}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (7, 'acme', 'whey-protein', 'whey-protein', 'whey-protein', 'Acme Raw Whey Isolate', 1849,
   '{vegetarian,third-party-tested,sugar-free}', '{flavour-unflavoured,origin-country-usa}'),
  (8, 'acme', 'whey-protein', 'whey-protein', 'whey-protein', 'Acme Whey Chocolate', 1999,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-chocolate,origin-country-usa}'),
  (9, 'acme', 'whey-protein', 'whey-protein', 'whey-protein', 'Acme Whey Lite', 1299,
   '{vegetarian}', '{sweetener-stevia,flavour-vanilla,origin-country-usa}'),
  (10, 'acme', 'whey-protein', 'whey-protein', 'creatine+whey-protein', 'Acme Whey Creatine Stack', 2499,
   '{vegetarian}', '{sweetener-sucralose,flavour-chocolate,origin-country-usa}'),
  (11, 'bolt', 'whey-protein', 'whey-protein', 'whey-protein', 'Bolt Whey Gold', 2999,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (12, 'bolt', 'whey-protein', 'whey-protein', 'whey-protein', 'Bolt Whey Isolate', 3199,
   '{vegetarian}', '{sweetener-sucralose,flavour-mango,origin-country-india}'),
  (13, 'bolt', 'whey-protein', 'whey-protein', 'whey-protein', 'Bolt Whey Lean', 1599,
   '{vegetarian,sugar-free}', '{sweetener-stevia,flavour-chocolate,origin-country-india}'),
  (14, 'cobalt', 'whey-protein', 'whey-protein', 'whey-protein', 'Cobalt Whey Blend', 1499,
   '{vegetarian}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (15, 'cobalt', 'whey-protein', 'whey-protein', 'whey-protein', 'Cobalt Whey Isolate', 2799,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-vanilla,origin-country-india}'),
  (16, 'cobalt', 'whey-protein', 'whey-protein', 'whey-protein', 'Cobalt Native Whey', 3599,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-coffee,origin-country-india}'),
  (17, 'delta', 'whey-protein', 'whey-protein', 'whey-protein', 'Delta Whey Lite', 1299,
   '{vegetarian}', '{sweetener-sucralose,flavour-chocolate,origin-country-india}'),
  (18, 'delta', 'whey-protein', 'whey-protein', 'whey-protein', 'Delta Whey Classic', 1699,
   '{vegetarian}', '{sweetener-sucralose,flavour-kulfi,origin-country-india}'),
  -- A NULL and an empty element, as the tag copy writes them for a JSON null or "" in an eval rider.
  (19, 'zeta', 'whey-protein', 'whey-protein', 'whey-protein', 'Zeta Whey Unlisted', 1799,
   '{vegetarian,NULL,""}', '{sweetener-sucralose,NULL,"",origin-country-india}'),
  -- A keyword whose group is in capitals.
  (20, 'avvatar', 'whey-protein', 'whey-protein', 'whey-protein', 'Avvatar Whey', 2299,
   '{vegetarian,third-party-tested}', '{sweetener-sucralose,flavour-malai-kulfi,Flavour-Kesar,origin-country-india}'),
  -- The rest of MuscleBlaze, Nutrabay and the other shelves.
  (21, 'muscleblaze', 'creatine', 'creatine', 'creatine', 'MuscleBlaze Creatine Monohydrate', 699, '{vegetarian}', '{form-powder}'),
  (22, 'muscleblaze', 'creatine', 'creatine', 'creatine', 'MuscleBlaze Creatine Micronised', 799, '{vegetarian}', '{form-powder}'),
  (23, 'muscleblaze', 'multivitamin', 'multivitamins', NULL, 'MuscleBlaze MB-Vite Multivitamin', 499, '{vegetarian}', '{form-tablet}'),
  (24, 'muscleblaze', 'fish-oil', 'fish-oil', NULL, 'MuscleBlaze Fish Oil Gold', 899, '{}', '{form-softgel}'),
  (25, 'nutrabay', 'creatine', 'creatine', 'creatine', 'Nutrabay Creatine', 599, '{vegetarian}', '{form-powder}'),
  (26, 'nutrabay', 'plant-protein', 'plant-protein', NULL, 'Nutrabay Pea Protein', 1499, '{vegan}', '{form-powder}'),
  (27, 'oziva', 'plant-protein', 'plant-protein', NULL, 'OZiva Plant Protein', 1699, '{vegan}', '{form-powder}'),
  (28, 'oziva', 'plant-protein', 'plant-protein', NULL, 'OZiva Protein and Herbs', 1599, '{vegan}', '{form-powder}'),
  (29, 'wellbeing', 'magnesium', 'magnesium', 'magnesium', 'Wellbeing Magnesium Glycinate', 699, '{vegan}', '{form-tablet,use-case-stated-sleep}'),
  (30, 'wellbeing', 'magnesium', 'magnesium', 'magnesium', 'Wellbeing Magnesium Citrate', 599, '{vegan}', '{form-tablet,use-case-stated-sleep}'),
  (31, 'himalaya', 'ashwagandha', 'ashwagandha', 'ashwagandha', 'Himalaya Ashwagandha Tablets', 299, '{vegan}', '{form-tablet}'),
  (32, 'himalaya', 'ashwagandha', 'ashwagandha', 'ashwagandha', 'Himalaya KSM-66 Ashwagandha', 449, '{vegan}', '{form-capsule}'),
  (33, 'himalaya', 'ashwagandha', 'ashwagandha', 'ashwagandha', 'Himalaya Ashwagandha Root', 249, '{vegan}', '{form-tablet}');
-- 47 more products keep whey a minority, as on live. One product has no home node yet.
INSERT INTO fixture_products
SELECT 33 + k, CASE WHEN k % 2 = 1 THEN 'wellbeing' ELSE 'delta' END, CASE WHEN k % 2 = 1 THEN 'multivitamin' ELSE 'fish-oil' END,
       CASE WHEN k % 2 = 1 THEN 'multivitamins' ELSE 'fish-oil' END, NULL,
       CASE WHEN k % 2 = 1 THEN 'Wellbeing Daily Multivitamin ' ELSE 'Delta Omega 3 Capsules ' END || k, 300 + 10 * k, '{}', '{}'
FROM generate_series(1, 47) AS k;
INSERT INTO fixture_products VALUES (81, 'delta', 'fish-oil', NULL, NULL, 'Delta Krill Oil', 1299, '{}', '{}');

INSERT INTO products (id, category_id, brand_id, product_name, final_score, rubric_version, price_inr, home_node_id, tags, keywords)
SELECT ('1a000000-0000-4000-8000-' || lpad(f.n::text, 12, '0'))::uuid, c.id, b.id, f.name,
       CASE WHEN f.brand = 'zeta' THEN NULL ELSE 3.5 END, CASE WHEN f.brand = 'zeta' THEN NULL ELSE 'v2' END,
       f.price, n.id, f.tags, f.keywords
FROM fixture_products f
JOIN categories c ON c.slug = f.category
JOIN brands b ON b.slug = f.brand
LEFT JOIN category_nodes n ON n.slug = f.node;

-- One current eval for each product with a grading set, with two criteria.
INSERT INTO product_evals (id, product_id, ran_at, final_score, score, envelope, pack_artifact_id, pack_set_key)
SELECT ('f0000000-0000-4000-8000-' || lpad(f.n::text, 12, '0'))::uuid, ('1a000000-0000-4000-8000-' || lpad(f.n::text, 12, '0'))::uuid,
       now(), 7.0, '{}', '{}', a.id, f.set_key
FROM fixture_products f JOIN composer_artifacts a ON a.set_key = f.set_key
WHERE f.set_key IS NOT NULL;
INSERT INTO criterion_scores (eval_id, product_id, pack_artifact_id, set_key, criterion_id, raw_level, effective_level, pack_weight)
SELECT e.id, e.product_id, e.pack_artifact_id, e.pack_set_key, w.criterion, 7, 7, w.weight
FROM product_evals e CROSS JOIN (VALUES ('dosage', 0.6), ('form', 0.4)) AS w(criterion, weight);
UPDATE products p SET current_eval_id = e.id FROM product_evals e WHERE e.product_id = p.id;

REFRESH MATERIALIZED VIEW llm_products;
REFRESH MATERIALIZED VIEW llm_evaluations;
