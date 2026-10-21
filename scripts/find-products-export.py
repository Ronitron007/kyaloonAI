"""Export, read-only, the rows of tests/catalog/fixtures/find_products/ from the live database.

Usage: python3 -I scripts/find-products-export.py <env file> tests/catalog/fixtures/find_products

The env file holds SUPABASE_URL and SUPABASE_SECRET_KEY (the RealDose api .env). The script never
prints them, and it sends only GET requests to PostgREST. It writes one JSON file per table.

The filter: the home nodes of the products with a current eval (the types that hold v3 products),
every product with one of those home nodes, and the rows that these products name. Each request
selects only the columns that scripts/find-products-fixture.py reads. An envelope keeps the parts
that public.evidence_rows reads. The export of 2026-10-21 holds 6 types and 213 products.
"""
import json
import sys
import urllib.request

env_path, out = sys.argv[1], sys.argv[2]
env = {}
for line in open(env_path):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
base, key = env["SUPABASE_URL"].rstrip("/"), env["SUPABASE_SECRET_KEY"]

COLUMNS = {
    "units": "code,name,status",
    "shapes": "code,name,status",
    "categories": "id,slug,name",
    "brands": "id,slug,name,status",
    "category_nodes": "id,parent_id,label,slug,name,description,source,status,path",
    "attributes": "id,key,label,shape,polarity,dimension,canonical_unit,denominator,substance_basis_applies,enum_values,many,meaning,source,status",
    "node_attributes": "node_id,attribute_id,filterable,comparable,displayed,required,status",
    "active_families": "slug,display_name,aliases,alias_keys,status,taxonomy_category,macro_kind,taxonomy_version,grading_rule_version,blob_key",
    "active_sets": "key,created_by,name,status",
    "composer_artifacts": "id,kind,active_slug,set_key,pair_id,version,blob_key,sha256,authored_at",
    "products": "id,category_id,brand_id,product_name,home_node_id,current_eval_id,tags,keywords",
    "product_evals": "id,product_id,model,ran_at,final_score,score,eval_kind,pack_artifact_id,layout_artifact_id,pack_set_key,created_at,"
                     "criteria:envelope->criteria,data_gaps:envelope->data_gaps,adjustments:envelope->adjustments,score_one_liner:envelope->score_one_liner",
    "criterion_scores": "eval_id,product_id,pack_artifact_id,set_key,criterion_id,raw_level,effective_level,pack_weight",
    "current_prices": "product_id,retailer_key,price_inr,is_primary,source,status,observed_at,is_stale",
    "buy_links": "id,product_id,store_name,url,retailer_key,marketplace,external_id,is_primary,pack_id",
    "packs": "id,product_id,pack_quantity,pack_unit",
}


def get(path):
    req = urllib.request.Request(f"{base}/rest/v1/{path}", headers={"apikey": key, "Authorization": f"Bearer {key}", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        rows = json.load(r)
    if len(rows) >= 1000:
        raise SystemExit(f"{path.split('?')[0]}: 1000 rows, the PostgREST clamp. Page the read.")
    return rows


def rows_of(table, filter_=""):
    return get(f"{table}?select={COLUMNS[table]}{filter_}")


def among(values):
    return "(" + ",".join(sorted({v for v in values if v})) + ")"


def chunks(values, n=60):
    values = sorted({v for v in values if v})
    return [values[i:i + n] for i in range(0, len(values), n)]


def save(table, rows):
    with open(f"{out}/{table}.json", "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=0, sort_keys=True)
        f.write("\n")
    print(f"{table}: {len(rows)} rows")


homes = {p["home_node_id"] for p in get("products?select=home_node_id&current_eval_id=not.is.null")}
products = rows_of("products", f"&home_node_id=in.{among(homes)}&order=id")
ids = [p["id"] for p in products]
evals = rows_of("product_evals", f"&id=in.{among(p['current_eval_id'] for p in products)}&order=id")
save("category_nodes", rows_of("category_nodes", "&order=id"))
save("products", products)
save("brands", rows_of("brands", f"&id=in.{among(p['brand_id'] for p in products)}&order=id"))
save("categories", rows_of("categories", f"&id=in.{among(p['category_id'] for p in products)}&order=id"))
for table in ["attributes", "node_attributes", "units", "shapes", "active_families", "active_sets"]:
    save(table, rows_of(table))
save("product_evals", evals)
artifacts = [e["pack_artifact_id"] for e in evals] + [e["layout_artifact_id"] for e in evals]
save("composer_artifacts", rows_of("composer_artifacts", f"&id=in.{among(artifacts)}&order=id"))
save("criterion_scores", rows_of("criterion_scores", f"&eval_id=in.{among(e['id'] for e in evals)}&order=eval_id,criterion_id"))
for table in ["current_prices", "buy_links", "packs"]:
    rows = []
    for part in chunks(ids):
        rows += rows_of(table, f"&product_id=in.({','.join(part)})")
    save(table, rows)
