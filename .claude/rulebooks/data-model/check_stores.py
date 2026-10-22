#!/usr/bin/env python3
"""Fail when a branch adds a store that has no complete row in the store registry.

A store is a table, view, materialized view, or schema (SQL DDL or a Drizzle
table call), or a Cloudflare binding that keeps data (KV, R2, D1, AI Search,
Vectorize, Analytics Engine, rate limit, Durable Object class). The rule is
`rules.data_model`. The procedure and the registry columns are in README.md
beside this script.

  check_stores.py --base origin/staging --registry src/database/stores.tsv
  check_stores.py --list            prints each store of the working tree, live or dropped

The working tree is the head side, so the check also runs before a commit.
The base side is the merge base of --base and HEAD. Files are read in path
order and statements in text order, so a later DROP marks a store dropped and
a later CREATE makes it live again. Standard library only.
"""

from __future__ import annotations

import argparse
import datetime
import fnmatch
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

SCAN_SUFFIXES = {".sql", ".ts", ".tsx", ".js", ".mjs", ".cjs"}
WRANGLER_GLOBS = ("wrangler*.json", "wrangler*.jsonc", "wrangler*.toml")
SKIP_DIRS = {"test", "tests", "__tests__", "fixtures", "__fixtures__", "node_modules", "dist", "build", "coverage", ".wrangler", ".claude", ".worktrees", "docs"}
SKIP_FILES = ("*.test.*", "*.spec.*", "*.d.ts")
MAX_BYTES = 2_000_000

IDENT = r'\\?["`\[]?[A-Za-z_]\w*\\?["`\]]?'
QUALIFIED = rf"{IDENT}(?:\.{IDENT})?"
OBJECT = r"(?P<kind>virtual\s+table|foreign\s+table|table|materialized\s+view|view|schema)"
SQL_CREATE = re.compile(
    r"\bcreate\s+(?:or\s+replace\s+)?(?P<temp>(?:global\s+|local\s+)?temp(?:orary)?\s+)?(?:unlogged\s+)?"
    + OBJECT + rf"\s+(?:if\s+not\s+exists\s+)?(?P<name>{QUALIFIED})(?P<after>\$\{{)?",
    re.IGNORECASE,
)
SQL_DYNAMIC = re.compile(r"\bcreate\s+(?P<mods>[\w ]{0,40}?)\b(?:table|view|schema)\s+(?:if\s+not\s+exists\s+)?[\w.\"`]*\$\{", re.IGNORECASE)
SQL_DROP = re.compile(
    r"\bdrop\s+" + OBJECT + rf"\s+(?:if\s+exists\s+)?(?P<names>{QUALIFIED}(?:\s*,\s*{QUALIFIED})*)",
    re.IGNORECASE,
)
SQL_RENAME = re.compile(
    rf"\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?P<old>{QUALIFIED})\s+rename\s+to\s+(?P<name>{QUALIFIED})",
    re.IGNORECASE,
)
DRIZZLE = re.compile(
    r"\b(?P<fn>sqliteTable|pgTable|mysqlTable|sqliteView|pgView|pgMaterializedView|pgSchema)\s*\(\s*['\"`](?P<name>[\w$.]+)['\"`]"
)
# pgSchema('x').table('name', { ... }) and a schema object's .table('name', { ... }).
DRIZZLE_SCHEMA_TABLE = re.compile(r"\.(?P<fn>table|view|materializedView)\s*\(\s*['\"`](?P<name>[\w$]+)['\"`]\s*,\s*\{")
DRIZZLE_KIND = {"pgView": "view", "sqliteView": "view", "pgMaterializedView": "matview", "pgSchema": "schema", "view": "view", "materializedView": "matview"}
KEYWORDS = {"if", "not", "exists", "as", "select"}
COMMENT_BOUNDARY = set(" \t\r\n;,(){}[]=>")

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
APPROVAL = re.compile(r"^Rohan (\d{4}-\d{2}-\d{2})$")
OTHER_REPOS = ("RealDose:", "kyaloonAI:", "kyaloon-app:")
TRAIL_URL = re.compile(r"^https://github\.com/Ronitron007/(RealDose|kyaloonAI|kyaloon-app)/(blob|pull)/\S+$")


@dataclass(frozen=True)
class Store:
    name: str
    kind: str
    path: str
    live: bool


@dataclass(frozen=True)
class Event:
    pos: int
    live: bool
    name: str
    kind: str


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def normalize(raw: str) -> str:
    name = re.sub(r'[\\"`\[\]]', "", raw).lower()
    return name.removeprefix("public.")


def is_wrangler(path: str) -> bool:
    return any(fnmatch.fnmatch(PurePosixPath(path).name, pat) for pat in WRANGLER_GLOBS)


def scanned(path: str, extra: list[str]) -> bool:
    p = PurePosixPath(path)
    if not (p.suffix in SCAN_SUFFIXES or is_wrangler(path)):
        return False
    if any(part in SKIP_DIRS for part in p.parts[:-1]):
        return False
    return not any(fnmatch.fnmatch(p.name, pat) for pat in SKIP_FILES) and not any(fnmatch.fnmatch(path, pat) for pat in extra)


def strip_comments(text: str, sql: bool) -> str:
    """Remove comments outside string literals. Keep the strings, because inline DDL lives in them.

    In JS, a ' or " string ends at the line end, and a comment marker needs a
    boundary before it. So an apostrophe in JSX text or a regex literal cannot
    turn the rest of the file into a comment.
    """
    quotes, line = ("'\"", "--") if sql else ("'\"`", "//")
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        boundary = sql or i == 0 or text[i - 1] in COMMENT_BOUNDARY
        if c in quotes:
            j = i + 1
            while j < n:
                if not sql and text[j] == "\\":
                    j += 2
                elif not sql and text[j] == "\n" and c != "`":
                    break
                elif text[j] == c and sql and text.startswith(c, j + 1):
                    j += 2
                elif text[j] == c:
                    break
                else:
                    j += 1
            out.append(text[i : j + 1])
            i = j + 1
        elif boundary and text.startswith(line, i):
            i = text.find("\n", i)
            i = n if i < 0 else i
        elif boundary and text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def parse_wrangler(text: str, path: str) -> object:
    try:
        if path.endswith(".toml"):
            import tomllib

            return tomllib.loads(text)
        return json.loads(re.sub(r",(\s*[}\]])", r"\1", strip_comments(text, sql=False)))
    except ImportError:
        raise SystemExit(f"check_stores: {path} needs Python 3.11 or later (tomllib)")
    except (json.JSONDecodeError, ValueError) as err:
        raise SystemExit(f"check_stores: cannot parse {path}: {err}")


def binding_events(text: str, path: str) -> list[Event]:
    events: list[Event] = []

    def add(name: object, kind: str, live: bool = True) -> None:
        if isinstance(name, str):
            events.append(Event(len(events), live, name, kind))

    def walk(node: object) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key in BINDINGS and isinstance(value, list):
                    kind, field = BINDINGS[key]
                    for item in value:
                        if isinstance(item, dict):
                            add(item.get(field), kind)
                elif key == "migrations" and isinstance(value, list):
                    for step in value:
                        if not isinstance(step, dict):
                            continue
                        for name in step.get("new_classes", []) + step.get("new_sqlite_classes", []):
                            add(name, "durable_object")
                        for pair in step.get("renamed_classes", []):
                            if isinstance(pair, dict):
                                add(pair.get("from"), "durable_object", live=False)
                                add(pair.get("to"), "durable_object")
                        for name in step.get("deleted_classes", []):
                            add(name, "durable_object", live=False)
                elif key == "durable_objects" and isinstance(value, dict):
                    for item in value.get("bindings", []):
                        if isinstance(item, dict):
                            add(item.get("class_name"), "durable_object")
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(parse_wrangler(text, path))
    return events


def ddl_events(text: str, path: str) -> tuple[list[Event], bool]:
    if path.endswith(".sql"):
        text = strip_comments(text, sql=True)
    else:
        text = re.sub(r"(?m)(^|\s)--[^\n]*", r"\1", strip_comments(text, sql=False))
    events: list[Event] = []
    for m in SQL_CREATE.finditer(text):
        if not m["temp"] and not m["after"]:
            kind = m["kind"].lower().split()
            events.append(Event(m.start(), True, m["name"], "matview" if kind[0] == "materialized" else kind[-1]))
    for m in SQL_DROP.finditer(text):
        kind = m["kind"].lower().split()
        for name in m["names"].split(","):
            events.append(Event(m.start(), False, name.strip(), "matview" if kind[0] == "materialized" else kind[-1]))
    for m in SQL_RENAME.finditer(text):
        events.append(Event(m.start(), False, m["old"], "table"))
        events.append(Event(m.start() + 1, True, m["name"], "table"))
    for regex in (DRIZZLE, DRIZZLE_SCHEMA_TABLE):
        for m in regex.finditer(text):
            events.append(Event(m.start(), True, m["name"], DRIZZLE_KIND.get(m["fn"], "table")))
    events = [e for e in events if normalize(e.name) not in KEYWORDS and not normalize(e.name).startswith(("__new_", "sqlite_"))]
    dynamic = any("temp" not in m["mods"].lower() for m in SQL_DYNAMIC.finditer(text))
    return sorted(events, key=lambda e: e.pos), dynamic


def stores_in(files: dict[str, str]) -> tuple[dict[str, Store], list[str]]:
    """Return the stores by normalized name, and the files that build a store name at run time."""
    state: dict[str, Store] = {}
    dynamic: list[str] = []
    for path in sorted(files):
        if is_wrangler(path):
            events = binding_events(files[path], path)
        else:
            events, has_dynamic = ddl_events(files[path], path)
            if has_dynamic:
                dynamic.append(path)
        for event in events:
            key = normalize(event.name)
            if event.live:
                state[key] = Store(re.sub(r"(?i)^public\.", "", re.sub(r'[\\"`\[\]]', "", event.name)), event.kind, path, True)
            elif key in state:
                old = state[key]
                state[key] = Store(old.name, old.kind, path, False)
    return state, dynamic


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
        return {}, [f"{path}: the store registry does not exist. Make it with the columns in data_model.registry."]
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


def record_problems(root: Path, registry: Path, key: str, row: dict[str, str], rows: dict[str, dict[str, str]]) -> list[str]:
    """The full record that a store needs when this branch adds it, or makes a dropped store live again."""
    problems = []
    approval = APPROVAL.match(row["approved_by"])
    if not approval:
        problems.append(f"{key}: approved_by must be 'Rohan YYYY-MM-DD' from his explicit yes, got {row['approved_by']!r}")
    else:
        try:
            if datetime.date.fromisoformat(approval[1]) > datetime.date.today():
                problems.append(f"{key}: approved_by has a date in the future: {approval[1]}")
        except ValueError:
            problems.append(f"{key}: approved_by has no valid date: {approval[1]}")
    if not row["why_new"] or row["why_new"] == "-":
        problems.append(f"{key}: why_new is empty. Say why no existing store can hold this data")
    compared = [c.strip() for c in row["compared_with"].split(",") if c.strip() and c.strip() != "-"]
    if not compared:
        problems.append(f"{key}: compared_with is empty. Name the existing stores that you compared")
    for other in compared:
        if other.startswith(OTHER_REPOS):
            continue
        if normalize(other) == key:
            problems.append(f"{key}: compared_with names the store itself")
        elif normalize(other) not in rows:
            problems.append(f"{key}: compared_with names {other!r}, which has no row. Put the repo name before a store of another repo, as RealDose:products")
    trail = row["trail"]
    if trail.startswith("https://"):
        if not TRAIL_URL.match(trail):
            problems.append(f"{key}: a trail URL must be a blob or pull URL of RealDose, kyaloonAI, or kyaloon-app on github.com/Ronitron007, got {trail!r}")
        return problems
    target = (root / trail.split("#", 1)[0]).resolve()
    if not trail or trail == "-" or not target.is_file():
        problems.append(f"{key}: trail must be a GitHub URL or a file in this repo that records the decision, got {trail!r}")
    elif target == registry.resolve():
        problems.append(f"{key}: the trail cannot be the store registry")
    elif key not in target.read_text(encoding="utf-8", errors="replace").lower():
        problems.append(f"{key}: the trail file {trail} does not name this store")
    return problems


def check(root: Path, base: str, registry: Path, extra: list[str]) -> list[str]:
    merge_base = git("merge-base", base, "HEAD", cwd=root).strip()
    head, dynamic = stores_in(worktree_files(root, extra))
    before, _ = stores_in(tree_files(root, merge_base, extra))
    rows, problems = read_registry(registry)
    if not rows and problems:
        return problems
    rel = registry.relative_to(root)
    problems += [f"{path}: builds a store name at run time. The check cannot see the store. Use a fixed name" for path in dynamic]
    for key, store in sorted(head.items()):
        row = rows.get(key)
        state = "live" if store.live else "dropped"
        if row is None:
            problems.append(f"{store.name} ({store.kind}, {state}, {store.path}) has no row in {rel}")
            continue
        if row["kind"] != store.kind:
            problems.append(f"{key}: the row says kind {row['kind']}, but {store.path} defines a {store.kind}")
        if row["status"] != state:
            problems.append(f"{key}: the row says {row['status']}, but the files leave the store {state} ({store.path})")
        if store.live and not (key in before and before[key].live):
            problems += record_problems(root, registry, key, row, rows)
    for key, row in sorted(rows.items()):
        if row["status"] == "live" and key not in head:
            problems.append(f"{key}: the row says live, but no file defines this store. Set status to dropped, or remove the row")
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
        stores, _ = stores_in(worktree_files(root, args.exclude))
        for store in sorted(stores.values(), key=lambda s: normalize(s.name)):
            print(f"{store.name}\t{store.kind}\t{'live' if store.live else 'dropped'}\t{store.path}")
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
