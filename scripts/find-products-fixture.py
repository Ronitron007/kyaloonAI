"""Write the SQL of the find_products fixture from the committed export.

Usage: python3 -I scripts/find-products-fixture.py tests/catalog/fixtures/find_products <out .sql>

scripts/catalog-test-db.sh runs this script and loads its output. The export dir holds one JSON
file per table, as scripts/find-products-export.py writes them: the real rows of the types that
hold v3 products, read-only from live on 2026-10-21. The output loads them, fills the evidence
rows and the search vectors as the live triggers write them, and adds the rows that the tests of
the rules need and that live does not hold.
"""
import json
import sys

src, out = sys.argv[1], sys.argv[2]


def load(name):
    return json.load(open(f"{src}/{name}.json", encoding="utf-8"))


def q(value):
    """A SQL literal of a scalar, text, array or JSON value."""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return "'" + value.replace("'", "''") + "'"
    raise TypeError(type(value))


def jq(value):
    return "NULL" if value is None else q(json.dumps(value, ensure_ascii=False, sort_keys=True)) + "::jsonb"


def arr(values):
    if values is None:
        return "NULL"
    if not values:
        return "'{}'::text[]"
    return "ARRAY[" + ", ".join(q(v) for v in values) + "]::text[]"


def insert(table, columns, rows, render, suffix=""):
    if not rows:
        return ""
    lines = [f"INSERT INTO {table} ({', '.join(columns)}) VALUES"]
    body = [f"  ({', '.join(render(r))})" for r in rows]
    return "\n".join(lines) + "\n" + ",\n".join(body) + suffix + ";\n\n"


ENVELOPE_KEYS = ("criteria", "data_gaps", "adjustments", "score_one_liner")

units = load("units")
shapes = load("shapes")
categories = sorted(load("categories"), key=lambda r: r["id"])
brands = sorted(load("brands"), key=lambda r: r["id"])
# A parent row before its children: order by the depth of the path.
nodes = sorted(load("category_nodes"), key=lambda r: (r["path"].count("."), r["path"]))
attributes = sorted(load("attributes"), key=lambda r: r["key"])
node_attributes = sorted(load("node_attributes"), key=lambda r: (r["node_id"], r["attribute_id"]))
families = sorted(load("active_families"), key=lambda r: r["slug"])
sets = sorted(load("active_sets"), key=lambda r: r["key"])
artifacts = sorted(load("composer_artifacts"), key=lambda r: r["id"])
products = sorted(load("products"), key=lambda r: r["id"])
evals = sorted(load("product_evals"), key=lambda r: r["id"])
criterion_rows = sorted(load("criterion_scores"), key=lambda r: (r["eval_id"], r["criterion_id"]))
prices = sorted(load("current_prices"), key=lambda r: (r["product_id"], r["retailer_key"]))
links = sorted(load("buy_links"), key=lambda r: r["id"])
packs = sorted(load("packs"), key=lambda r: r["id"])

v3 = sum(1 for p in products if p["current_eval_id"])
sql = [f"""-- The find_products fixture, made by scripts/find-products-fixture.py from the committed export
-- tests/catalog/fixtures/find_products. scripts/catalog-test-db.sh loads it as the superuser into
-- the database find_products, and the tests read it back as a login in chat_catalog_read.
--
-- The rows are real: {len(products)} products of the types that hold v3 products ({v3} v3 products), with
-- the rows that they name. They load with the triggers and the foreign key checks off
-- (session_replication_role), so the cycle of products and product_evals needs no order. Then the
-- evidence rows come from public.evidence_rows and the search vectors from products_search_trigger,
-- as the live triggers write them. The last part adds the rows that the tests of the rules need.
\\set ON_ERROR_STOP 1
SET session_replication_role = replica;

"""]

sql.append(insert("units", ["code", "name", "status"], units, lambda r: [q(r["code"]), q(r["name"]), q(r["status"])],
                  " ON CONFLICT (code) DO NOTHING"))
sql.append(insert("shapes", ["code", "name", "status"], shapes, lambda r: [q(r["code"]), q(r["name"]), q(r["status"])],
                  " ON CONFLICT (code) DO NOTHING"))
sql.append(insert("categories", ["id", "slug", "name"], categories, lambda r: [q(r["id"]), q(r["slug"]), q(r["name"])]))
sql.append(insert("brands", ["id", "slug", "name", "status"], brands,
                  lambda r: [q(r["id"]), q(r["slug"]), q(r["name"]), q(r["status"])]))
sql.append(insert("category_nodes", ["id", "parent_id", "label", "slug", "name", "description", "source", "status", "path"], nodes,
                  lambda r: [q(r["id"]), q(r["parent_id"]), q(r["label"]), q(r["slug"]), q(r["name"]), q(r["description"]),
                             q(r["source"]), q(r["status"]), q(r["path"]) + "::extensions.ltree"]))
sql.append(insert("attributes", ["id", "key", "label", "shape", "polarity", "dimension", "canonical_unit", "denominator",
                                 "substance_basis_applies", "enum_values", "many", "meaning", "source", "status"], attributes,
                  lambda r: [q(r["id"]), q(r["key"]), q(r["label"]), q(r["shape"]), q(r["polarity"]), q(r["dimension"]),
                             q(r["canonical_unit"]), q(r["denominator"]), q(r["substance_basis_applies"]), arr(r["enum_values"]),
                             q(r["many"]), q(r["meaning"]), q(r["source"]), q(r["status"])]))
sql.append(insert("node_attributes", ["node_id", "attribute_id", "filterable", "comparable", "displayed", "required", "status"],
                  node_attributes, lambda r: [q(r["node_id"]), q(r["attribute_id"]), q(r["filterable"]), q(r["comparable"]),
                                              q(r["displayed"]), q(r["required"]), q(r["status"])]))


def family(r):
    # An active family must have its knowledge layer (active_families_active_is_complete). The
    # statements do not read it, so the export leaves it out, and these placeholders stand in.
    active = r["status"] == "active"
    return [q(r["slug"]), q(r["display_name"]), arr(r["aliases"] or []), arr(r["alias_keys"] or []), q(r["status"]),
            q(r["taxonomy_category"]), q(r["macro_kind"]), "'[]'::jsonb" if active else "NULL", "'{}'::jsonb" if active else "NULL",
            q(r["taxonomy_version"]), q(r["grading_rule_version"]), q(r["blob_key"])]


sql.append(insert("active_families", ["slug", "display_name", "aliases", "alias_keys", "status", "taxonomy_category", "macro_kind",
                                      "forms", "dose_bands", "taxonomy_version", "grading_rule_version", "blob_key"], families, family))
sql.append(insert("active_sets", ["key", "created_by", "name", "status"], sets,
                  lambda r: [q(r["key"]), q(r["created_by"]), q(r["name"]), q(r["status"])]))
sql.append(insert("composer_artifacts", ["id", "kind", "active_slug", "set_key", "pair_id", "version", "blob_key", "sha256", "authored_at"],
                  artifacts, lambda r: [q(r["id"]), q(r["kind"]), q(r["active_slug"]), q(r["set_key"]), q(r["pair_id"]),
                                        q(r["version"]), q(r["blob_key"]), q(r["sha256"]), q(r["authored_at"])]))
sql.append(insert("products", ["id", "category_id", "brand_id", "product_name", "home_node_id", "current_eval_id", "tags", "keywords"],
                  products, lambda r: [q(r["id"]), q(r["category_id"]), q(r["brand_id"]), q(r["product_name"]), q(r["home_node_id"]),
                                       q(r["current_eval_id"]), arr(r["tags"] or []), arr(r["keywords"] or [])]))


def envelope(r):
    # The export holds the parts of the envelope that public.evidence_rows reads. A missing part and a null part give the same rows.
    return {k: r[k] for k in ENVELOPE_KEYS if r.get(k) is not None}


sql.append(insert("product_evals", ["id", "product_id", "model", "ran_at", "final_score", "score", "envelope", "eval_kind",
                                    "pack_artifact_id", "layout_artifact_id", "pack_set_key", "created_at"], evals,
                  lambda r: [q(r["id"]), q(r["product_id"]), q(r["model"]), q(r["ran_at"]), q(r["final_score"]), jq(r["score"]),
                             jq(envelope(r)), q(r["eval_kind"]), q(r["pack_artifact_id"]), q(r["layout_artifact_id"]),
                             q(r["pack_set_key"]), q(r["created_at"])]))
sql.append(insert("criterion_scores", ["eval_id", "product_id", "pack_artifact_id", "set_key", "criterion_id", "raw_level",
                                       "effective_level", "pack_weight"], criterion_rows,
                  lambda r: [q(r["eval_id"]), q(r["product_id"]), q(r["pack_artifact_id"]), q(r["set_key"]), q(r["criterion_id"]),
                             q(r["raw_level"]), q(r["effective_level"]), q(r["pack_weight"])]))
sql.append(insert("current_prices", ["product_id", "retailer_key", "price_inr", "is_primary", "source", "status", "observed_at", "is_stale"],
                  prices, lambda r: [q(r["product_id"]), q(r["retailer_key"]), q(r["price_inr"]), q(r["is_primary"]), q(r["source"]),
                                     q(r["status"]), q(r["observed_at"]), q(r["is_stale"])]))
sql.append(insert("packs", ["id", "product_id", "pack_quantity", "pack_unit"], packs,
                  lambda r: [q(r["id"]), q(r["product_id"]), q(r["pack_quantity"]), q(r["pack_unit"])]))
sql.append(insert("buy_links", ["id", "product_id", "store_name", "url", "retailer_key", "marketplace", "external_id", "is_primary", "pack_id"],
                  links, lambda r: [q(r["id"]), q(r["product_id"]), q(r["store_name"]), q(r["url"]), q(r["retailer_key"]),
                                    q(r["marketplace"]), q(r["external_id"]), q(r["is_primary"]), q(r["pack_id"])]))

sql.append("""SET session_replication_role = origin;

-- What the live trigger product_evals_evidence writes for each eval.
INSERT INTO evidence (eval_id, pointer, criterion, body, key, num, unit, status)
SELECT e.id, r.pointer, r.criterion, r.body, r.key, r.num, r.unit, r.status
FROM product_evals e CROSS JOIN LATERAL evidence_rows(e.envelope) AS r;

-- products_search_trigger computes search_vector from the name, the brand, the category, the tags and the keywords.
UPDATE products SET product_name = product_name;

-- The rows that the tests of the rules need, and that live does not hold. They name no live row
-- of the other tests.
-- A product with no home node, of the brand Carbamide Forte: a brand holds it, and a type cannot
-- check it (category not known yet).
INSERT INTO products (id, category_id, brand_id, product_name)
SELECT 'f1000000-0000-4000-8000-000000000001', p.category_id, p.brand_id, 'Fixture case: no home node'
FROM products p WHERE p.id = 'd3f13294-7bba-4826-898d-7a6f339ef3e9';
-- Two displayed attributes of the type magnesium that are not active: one node attribute is
-- retired, and one attribute is retired. A quantity row of Triple Magnesium Complex (Slow) names
-- each one, so a card shows it only when a filter of the card statement breaks.
INSERT INTO attributes (id, key, label, shape, polarity, canonical_unit, denominator, meaning, source, status) VALUES
  ('f1000000-0000-4000-8000-000000000002', 'fixture_case_node_retired', 'Fixture case, node retired', 'amount', 'neither', '1', 'none', 'A test row.', 'fact', 'active'),
  ('f1000000-0000-4000-8000-000000000003', 'fixture_case_attribute_retired', 'Fixture case, attribute retired', 'amount', 'neither', '1', 'none', 'A test row.', 'fact', 'retired');
INSERT INTO node_attributes (node_id, attribute_id, filterable, comparable, displayed, required, status)
SELECT n.id, a.id, false, false, true, false, CASE a.key WHEN 'fixture_case_node_retired' THEN 'retired' ELSE 'active' END
FROM category_nodes n CROSS JOIN attributes a WHERE n.slug = 'magnesium' AND a.key LIKE 'fixture\\_case\\_%';
INSERT INTO evidence (eval_id, pointer, criterion, body, key, num, unit, status)
SELECT p.current_eval_id, '/fixture_cases/' || a.key, NULL, a.label || ': 1', a.key, 1, NULL, 'ok'
FROM products p CROSS JOIN attributes a WHERE p.id = 'd35aa921-73f1-4c58-b8d4-255ef48632fc' AND a.key LIKE 'fixture\\_case\\_%';

-- Statistics, as the live database keeps them, so the plans of the tests do not depend on when autovacuum runs.
ANALYZE;
""")

with open(out, "w", encoding="utf-8") as f:
    f.write("".join(sql))
print(out, sum(len(s) for s in sql), "bytes")
