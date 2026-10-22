#!/usr/bin/env python3
"""Fail when a branch adds a store that has no complete row in the store registry.

A store is a table, view, materialized view, or schema (SQL DDL or a Drizzle
table call), or a Cloudflare binding that keeps data (KV, R2, D1, AI Search,
Vectorize, Analytics Engine, rate limit, Durable Object class). The rule is
`rules.data_model`. The procedure and the registry columns are in README.md
beside this script.

  check_stores.py --base origin/staging --registry src/database/stores.tsv
  check_stores.py --list            prints each store that the working tree defines

The working tree is the head side, so the check also runs before a commit.
The base side is the merge base of --base and HEAD. Standard library only.
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

SCAN_SUFFIXES = {".sql", ".ts", ".tsx", ".js", ".mjs", ".cjs"}
WRANGLER_NAMES = {"wrangler.json", "wrangler.jsonc"}
SKIP_DIRS = {"test", "tests", "__tests__", "fixtures", "__fixtures__", "node_modules", "dist", "build", "coverage", ".wrangler", ".claude", ".worktrees", "docs"}
SKIP_FILES = ("*.test.*", "*.spec.*", "*.d.ts")
MAX_BYTES = 2_000_000

IDENT = r'\\?["`\[]?[A-Za-z_][\w$]*\\?["`\]]?'
QUALIFIED = rf"(?P<name>{IDENT}(?:\.{IDENT})?)"
SQL_CREATE = re.compile(
    r"\bcreate\s+(?:or\s+replace\s+)?(?P<temp>(?:global\s+|local\s+)?temp(?:orary)?\s+)?(?:unlogged\s+)?"
    r"(?P<kind>virtual\s+table|table|materialized\s+view|view|schema)\s+(?:if\s+not\s+exists\s+)?" + QUALIFIED,
    re.IGNORECASE,
)
SQL_RENAME = re.compile(r"\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?" + IDENT + r"(?:\." + IDENT + r")?\s+rename\s+to\s+" + QUALIFIED, re.IGNORECASE)
DRIZZLE = re.compile(
    r"\b(?P<fn>sqliteTable|pgTable|mysqlTable|sqliteView|pgView|pgMaterializedView|pgSchema)\s*\(\s*['\"`](?P<name>[\w$.]+)['\"`]"
)
DRIZZLE_KIND = {"pgView": "view", "sqliteView": "view", "pgMaterializedView": "matview", "pgSchema": "schema"}
BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)
LINE_COMMENT = re.compile(r"--[^\n]*|(?:^|(?<=\s))//[^\n]*", re.MULTILINE)

# Wrangler config key -> (store kind, field that names the binding).
BINDINGS = {
    "kv_namespaces": ("kv", "binding"),
    "r2_buckets": ("r2", "binding"),
    "d1_databases": ("d1", "binding"),
    "ai_search": ("ai_search", "binding"),
    "vectorize": ("vectorize", "binding"),
    "analytics_engine_datasets": ("analytics_engine", "binding"),
    "ratelimits": ("ratelimit", "name"),
}

COLUMNS = ["store", "kind", "owner", "status", "purpose", "compared_with", "why_new", "trail", "approved_by"]
KINDS = {"table", "view", "matview", "schema", "kv", "r2", "d1", "ai_search", "vectorize", "analytics_engine", "ratelimit", "durable_object"}
APPROVAL = re.compile(r"^Rohan \d{4}-\d{2}-\d{2}$")
OTHER_REPOS = ("RealDose:", "kyaloonAI:", "kyaloon-app:")


@dataclass(frozen=True)
class Store:
    name: str
    kind: str
    path: str


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def normalize(raw: str) -> str:
    name = re.sub(r'[\\"`\[\]]', "", raw).lower()
    return name.removeprefix("public.")


def skipped(path: str, extra: list[str]) -> bool:
    p = PurePosixPath(path)
    if any(part in SKIP_DIRS for part in p.parts[:-1]):
        return True
    return any(fnmatch.fnmatch(p.name, pat) for pat in SKIP_FILES) or any(fnmatch.fnmatch(path, pat) for pat in extra)


def scanned(path: str, extra: list[str]) -> bool:
    p = PurePosixPath(path)
    return (p.suffix in SCAN_SUFFIXES or p.name in WRANGLER_NAMES) and not skipped(path, extra)


def strip_jsonc(text: str) -> str:
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i : j + 1])
            i = j + 1
        elif text.startswith("//", i):
            i = text.find("\n", i)
            i = n if i < 0 else i
        elif text.startswith("/*", i):
            i = text.find("*/", i + 2)
            i = n if i < 0 else i + 2
        else:
            out.append(c)
            i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def binding_stores(text: str, path: str) -> set[Store]:
    try:
        config = json.loads(strip_jsonc(text))
    except json.JSONDecodeError as err:
        raise SystemExit(f"check_stores: cannot parse {path}: {err}")
    found: set[Store] = set()

    def walk(node: object) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key in BINDINGS and isinstance(value, list):
                    kind, field = BINDINGS[key]
                    found.update(Store(item[field], kind, path) for item in value if isinstance(item, dict) and field in item)
                elif key == "durable_objects" and isinstance(value, dict):
                    found.update(
                        Store(item["class_name"], "durable_object", path)
                        for item in value.get("bindings", [])
                        if isinstance(item, dict) and "class_name" in item
                    )
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(config)
    return found


def ddl_stores(text: str, path: str) -> set[Store]:
    text = LINE_COMMENT.sub("", BLOCK_COMMENT.sub("", text))
    found: set[Store] = set()
    for m in SQL_CREATE.finditer(text):
        if m["temp"]:
            continue
        kind = m["kind"].lower().split()
        found.add(Store(normalize(m["name"]), "matview" if kind[0] == "materialized" else kind[-1], path))
    for m in SQL_RENAME.finditer(text):
        found.add(Store(normalize(m["name"]), "table", path))
    for m in DRIZZLE.finditer(text):
        found.add(Store(normalize(m["name"]), DRIZZLE_KIND.get(m["fn"], "table"), path))
    return {s for s in found if not s.name.startswith(("__new_", "sqlite_"))}


def stores_in(files: dict[str, str]) -> dict[str, Store]:
    found: dict[str, Store] = {}
    for path in sorted(files):
        name = PurePosixPath(path).name
        stores = binding_stores(files[path], path) if name in WRANGLER_NAMES else ddl_stores(files[path], path)
        for store in sorted(stores, key=lambda s: (s.name, s.kind)):
            found.setdefault(normalize(store.name), store)
    return found


def worktree_files(root: Path, extra: list[str]) -> dict[str, str]:
    listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", cwd=root).split("\0")
    files = {}
    for path in filter(None, listed):
        full = root / path
        if scanned(path, extra) and full.is_file() and full.stat().st_size <= MAX_BYTES:
            files[path] = full.read_text(encoding="utf-8", errors="replace")
    return files


def tree_files(root: Path, ref: str, extra: list[str]) -> dict[str, str]:
    entries = git("ls-tree", "-r", "-z", "--long", ref, cwd=root).split("\0")
    wanted = []
    for entry in filter(None, entries):
        meta, path = entry.split("\t", 1)
        _, kind, sha, size = meta.split()
        if kind == "blob" and size != "-" and int(size) <= MAX_BYTES and scanned(path, extra):
            wanted.append((path, sha))
    if not wanted:
        return {}
    batch = subprocess.run(
        ["git", "cat-file", "--batch"], cwd=root, check=True, capture_output=True,
        input="".join(f"{sha}\n" for _, sha in wanted).encode(),
    ).stdout
    files, pos = {}, 0
    for path, _ in wanted:
        header_end = batch.index(b"\n", pos)
        size = int(batch[pos:header_end].split()[2])
        files[path] = batch[header_end + 1 : header_end + 1 + size].decode("utf-8", errors="replace")
        pos = header_end + 1 + size + 1
    return files


def read_registry(path: Path) -> tuple[dict[str, dict[str, str]], list[str]]:
    if not path.is_file():
        return {}, [f"{path}: the store registry does not exist. Make it with the columns in data_model.procedure."]
    lines = path.read_text(encoding="utf-8").splitlines()
    problems: list[str] = []
    if not lines or lines[0].split("\t") != COLUMNS:
        return {}, [f"{path}:1: the header must be exactly: {chr(9).join(COLUMNS)}"]
    rows: dict[str, dict[str, str]] = {}
    for number, line in enumerate(lines[1:], start=2):
        if not line.strip():
            continue
        cells = line.split("\t")
        if len(cells) != len(COLUMNS):
            problems.append(f"{path}:{number}: {len(cells)} cells, the header has {len(COLUMNS)}")
            continue
        row = {key: cell.strip() for key, cell in zip(COLUMNS, cells)}
        name = normalize(row["store"])
        if name in rows:
            problems.append(f"{path}:{number}: {name} has a second row")
        if row["kind"] not in KINDS:
            problems.append(f"{path}:{number}: {name}: kind {row['kind']!r} is not one of {sorted(KINDS)}")
        if row["status"] not in {"live", "dropped"}:
            problems.append(f"{path}:{number}: {name}: status must be live or dropped")
        for key in ("owner", "purpose"):
            if not row[key] or row[key] == "-":
                problems.append(f"{path}:{number}: {name}: {key} is empty")
        rows[name] = row
    return rows, problems


def trail_problem(root: Path, name: str, trail: str) -> str | None:
    if trail.startswith("https://github.com/"):
        return None
    target = root / trail.split("#", 1)[0]
    if not trail or trail == "-" or not target.is_file():
        return f"{name}: trail must be a GitHub URL or a file in this repo that records the decision, got {trail!r}"
    if name not in target.read_text(encoding="utf-8", errors="replace").lower():
        return f"{name}: the trail file {trail} does not name this store"
    return None


def check(root: Path, base: str, registry_path: Path, extra: list[str]) -> list[str]:
    merge_base = git("merge-base", base, "HEAD", cwd=root).strip()
    head = stores_in(worktree_files(root, extra))
    before = stores_in(tree_files(root, merge_base, extra))
    rows, problems = read_registry(registry_path)
    if not rows and problems:
        return problems
    rel = registry_path.relative_to(root) if registry_path.is_absolute() else registry_path
    for name, store in sorted(head.items()):
        row = rows.get(name)
        if row is None:
            problems.append(f"{store.name} ({store.kind}, {store.path}) has no row in {rel}")
            continue
        if row["kind"] != store.kind:
            problems.append(f"{name}: the row says kind {row['kind']}, but {store.path} defines a {store.kind}")
        if name in before:
            continue
        # A store that this branch adds needs the full record, not the legacy marker.
        if not APPROVAL.match(row["approved_by"]):
            problems.append(f"{name}: approved_by must be 'Rohan YYYY-MM-DD' from his explicit yes, got {row['approved_by']!r}")
        if not row["why_new"] or row["why_new"] == "-":
            problems.append(f"{name}: why_new is empty. Say why no existing store can hold this data")
        compared = [c.strip() for c in row["compared_with"].split(",") if c.strip() and c.strip() != "-"]
        if not compared:
            problems.append(f"{name}: compared_with is empty. Name the existing stores that you compared")
        for other in compared:
            if not other.startswith(OTHER_REPOS) and normalize(other) not in rows:
                problems.append(f"{name}: compared_with names {other!r}, which has no row in {rel}. Prefix a store of another repo with its repo name, as RealDose:evidence")
        if trouble := trail_problem(root, name, row["trail"]):
            problems.append(trouble)
    for name, row in sorted(rows.items()):
        if row["status"] == "live" and name not in head:
            problems.append(f"{name}: the row says live, but no file defines this store. Set status to dropped, or remove the row")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", help="integration branch ref, for example origin/staging")
    parser.add_argument("--registry", help="path of the store registry, relative to the repo root")
    parser.add_argument("--exclude", action="append", default=[], help="glob of more paths to skip; repeat as needed")
    parser.add_argument("--list", action="store_true", help="print the stores of the working tree and exit")
    args = parser.parse_args()
    root = Path(git("rev-parse", "--show-toplevel", cwd=Path.cwd()).strip())
    if args.list:
        for name, store in sorted(stores_in(worktree_files(root, args.exclude)).items()):
            print(f"{name}\t{store.kind}\t{store.path}")
        return 0
    if not args.base or not args.registry:
        parser.error("--base and --registry are required unless you give --list")
    problems = check(root, args.base, root / args.registry, args.exclude)
    for problem in problems:
        print(f"stores: {problem}", file=sys.stderr)
    if problems:
        print("stores: see data_model.procedure in kyaloonAI .claude/rulebooks/data-model/README.md", file=sys.stderr)
        return 1
    print(f"stores: each store has a registry row ({args.registry})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
