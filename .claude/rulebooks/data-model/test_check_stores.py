"""Tests for check_stores.py. Run: python3 -m unittest discover -s .claude/rulebooks/data-model -p 'test_*.py'"""

import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("check_stores.py")
HEADER = "store\tkind\towner\tstatus\tpurpose\tcompared_with\twhy_new\ttrail\tapproved_by\n"
LEGACY_MESSAGES = "messages\ttable\tChatDO\tlive\tChat messages\t-\t-\t-\tlegacy\n"


def row(store, kind="table", compared="messages", why="No existing store keys by order id", trail="docs/decisions.tsv", approved="Rohan 2026-10-22", status="live"):
    return f"{store}\t{kind}\tChatDO\t{status}\tPurpose of {store}\t{compared}\t{why}\t{trail}\t{approved}\n"


class StoreCheck(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.git("init", "-q", "-b", "staging")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.write("src/migrations/0000.sql", "CREATE TABLE `messages` (id integer);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES)
        self.git("add", ".")
        self.git("commit", "-q", "-m", "base")
        self.git("checkout", "-q", "-b", "feature")

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def write(self, path, text):
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(textwrap.dedent(text))

    def run_check(self, *extra):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--base", "staging", "--registry", "stores.tsv", *extra],
            cwd=self.root, capture_output=True, text=True,
        )
        return result.returncode, result.stderr

    def test_base_registry_passes(self):
        self.assertEqual(self.run_check(), (0, ""))

    def test_new_table_without_row_fails(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE IF NOT EXISTS public.orders (id uuid);\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("orders (table, live, src/migrations/0001.sql) has no row in stores.tsv", err)

    def test_new_table_with_complete_row_passes(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE orders (id uuid);\n")
        self.write("docs/decisions.tsv", "2026-10-22\tAdd orders\tRohan: yes, add orders\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("orders"))
        self.assertEqual(self.run_check(), (0, ""))

    def test_new_table_marked_legacy_fails(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE orders (id uuid);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("orders", compared="-", why="-", trail="-", approved="legacy"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("orders: approved_by must be 'Rohan YYYY-MM-DD' from his explicit yes, got 'legacy'", err)
        self.assertIn("orders: why_new is empty", err)
        self.assertIn("orders: compared_with is empty", err)
        self.assertIn("orders: trail must be a GitHub URL or a file in this repo", err)

    def test_compared_store_must_be_registered_or_prefixed(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE orders (id uuid);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("orders", compared="carts, RealDose:evidence", trail="https://github.com/Ronitron007/RealDose/pull/1"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("compared_with names 'carts', which has no row", err)
        self.assertNotIn("names 'RealDose:evidence'", err)

    def test_trail_file_must_name_the_store(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE orders (id uuid);\n")
        self.write("docs/decisions.tsv", "2026-10-22\tAdd carts\tRohan: yes\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("orders"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("orders: the trail file docs/decisions.tsv does not name this store", err)

    def test_drizzle_inline_ts_and_wrangler_bindings_are_found(self):
        self.write("src/schema.ts", "export const t = sqliteTable(\n  'task_log', {});\nconst m = `CREATE TABLE \\`receipts\\` (x)`;\n")
        self.write("wrangler.jsonc", """\
            {
              // comment with "quotes"
              "kv_namespaces": [{ "binding": "KV_ALERT_STATE", "id": "https://x" },],
              "env": { "staging": { "durable_objects": { "bindings": [{ "name": "A", "class_name": "AgentDO" }] } } },
            }
            """)
        code, err = self.run_check()
        self.assertEqual(code, 1)
        for name, kind in [("task_log", "table"), ("receipts", "table"), ("KV_ALERT_STATE", "kv"), ("AgentDO", "durable_object")]:
            self.assertIn(f"{name} ({kind}, live,", err)

    def test_registered_binding_passes(self):
        self.write("wrangler.jsonc", '{ "r2_buckets": [{ "binding": "R2_KB", "bucket_name": "b" }] }')
        self.write("docs/decisions.tsv", "2026-10-22\tAdd R2_KB\tRohan: yes\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("R2_KB", kind="r2"))
        self.assertEqual(self.run_check(), (0, ""))

    def test_temp_tables_tests_comments_and_rebuild_names_are_ignored(self):
        self.write("scripts/load.sql", "CREATE TEMP TABLE copies AS SELECT 1;\n-- CREATE TABLE ghost (x);\n/* CREATE VIEW ghost_view AS SELECT 1 */\n")
        self.write("tests/fixture.sql", "CREATE TABLE fixture_a (x);\n")
        self.write("src/db.test.ts", "const s = 'CREATE TABLE fixture_b (x)';\n")
        self.write("src/migrations/0001.sql", "CREATE TABLE `__new_messages` (id integer);\nALTER TABLE `__new_messages` RENAME TO `messages`;\n")
        self.assertEqual(self.run_check(), (0, ""))

    def test_renamed_table_is_a_new_store(self):
        self.write("src/migrations/0001.sql", "ALTER TABLE messages RENAME TO chat_messages;\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("chat_messages (table, live, src/migrations/0001.sql) has no row", err)

    def test_live_row_without_store_fails(self):
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("ghost", approved="legacy"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("ghost: the row says live, but no file defines this store", err)

    def test_dropped_row_without_store_passes(self):
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("ghost", approved="legacy", status="dropped"))
        self.assertEqual(self.run_check(), (0, ""))

    def test_kind_mismatch_fails(self):
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES.replace("\ttable\t", "\tview\t"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("messages: the row says kind view, but src/migrations/0000.sql defines a table", err)

    def test_bad_header_fails(self):
        self.write("stores.tsv", "store\tkind\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("stores.tsv:1: the header must be exactly", err)

    def test_store_on_base_branch_after_fork_is_not_new_here(self):
        self.git("checkout", "-q", "staging")
        self.write("src/migrations/0002.sql", "CREATE TABLE audit (id integer);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES + row("audit", compared="-", why="-", trail="-", approved="legacy"))
        self.git("add", ".")
        self.git("commit", "-q", "-m", "staging adds audit")
        self.git("checkout", "-q", "feature")
        self.git("merge", "-q", "--no-edit", "staging")
        self.assertEqual(self.run_check(), (0, ""))


    def test_list_marks_a_dropped_store(self):
        self.write("src/migrations/0001.sql", "DROP TABLE IF EXISTS messages, ghost CASCADE;\n")
        out = subprocess.run([sys.executable, str(SCRIPT), "--list"], cwd=self.root, capture_output=True, text=True, check=True).stdout
        self.assertEqual(out, "messages\ttable\tdropped\tsrc/migrations/0001.sql\n")

    def test_row_status_must_match_the_files(self):
        self.write("src/migrations/0001.sql", "DROP TABLE messages;\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("messages: the row says live, but the files leave the store dropped (src/migrations/0001.sql)", err)

    def test_dropped_store_made_live_again_needs_the_full_record(self):
        self.write("src/migrations/0001.sql", "DROP TABLE messages;\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES.replace("\tlive\t", "\tdropped\t"))
        self.git("add", ".")
        self.git("commit", "-q", "-m", "drop messages")
        self.git("checkout", "-q", "-B", "staging")
        self.git("checkout", "-q", "-b", "recreate")
        self.write("src/migrations/0002.sql", "CREATE TABLE messages (id integer);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES)
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("messages: approved_by must be 'Rohan YYYY-MM-DD' from his explicit yes, got 'legacy'", err)

    def test_wrangler_variants_toml_and_migration_classes_are_found(self):
        self.write("wrangler.alerts.jsonc", '{ "kv_namespaces": [{ "binding": "KV_ALERT_STATE", "id": "x" }] }')
        self.write("wrangler.toml", '[[r2_buckets]]\nbinding = "R2_LOGS"\nbucket_name = "logs"\n')
        self.write("wrangler.jsonc", '{ "migrations": [{ "tag": "v2", "new_sqlite_classes": ["AgentDO"] }, { "tag": "v3", "deleted_classes": ["OldDO"] }] }')
        code, err = self.run_check()
        self.assertEqual(code, 1)
        for text in ("KV_ALERT_STATE (kv, live, wrangler.alerts.jsonc)", "R2_LOGS (r2, live, wrangler.toml)", "AgentDO (durable_object, live, wrangler.jsonc)"):
            self.assertIn(text, err)
        self.assertNotIn("OldDO", err)

    def test_comment_marker_inside_a_string_does_not_hide_ddl(self):
        self.write("src/routes.ts", "app.get('/chat/*', handler);\nexport const t = sqliteTable('hidden_before', {});\n// '*/' in a comment\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("hidden_before (table, live, src/routes.ts) has no row", err)

    def test_jsx_apostrophe_and_regex_literal_do_not_hide_ddl(self):
        self.write("src/Lab.tsx", "<Text>Don't</Text>; const u = 'https://x.y'; db.exec('CREATE TABLE lost_jsx (x)');\n")
        self.write("src/re.ts", "const r = /'/g; app.get('/chat/*', h); export const t = sqliteTable('hidden2', {});\nconst q = /'/g;\napp.get('/x/*', h);\nexport const u = sqliteTable('hidden3', {});\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        for name in ("lost_jsx", "hidden2", "hidden3"):
            self.assertIn(f"{name} (table, live,", err)

    def test_comment_after_a_bracket_is_a_comment(self):
        self.write("src/x.ts", "const a = b[0]// CREATE TABLE ghost_a (id int)\nconst c = <T>// CREATE TABLE ghost_b (id int)\n")
        self.assertEqual(self.run_check(), (0, ""))

    def test_a_store_name_built_at_run_time_fails(self):
        self.write("src/db.ts", "db.exec(`CREATE TABLE IF NOT EXISTS ${name}_log (x)`);\ndb.exec(`CREATE TEMP TABLE ${t} (x)`);\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("src/db.ts: builds a store name at run time", err)
        self.assertNotIn("if (table", err)

    def test_schema_table_calls_and_foreign_tables_are_found(self):
        self.write("src/schema.ts", "export const s = pgSchema('retrieval');\nexport const d = s.table('docs', { id: uuid() });\n")
        self.write("src/migrations/0001.sql", "CREATE FOREIGN TABLE remote_rows (id int) SERVER s;\n")
        code, err = self.run_check()
        self.assertEqual(code, 1)
        for text in ("retrieval (schema, live", "docs (table, live", "remote_rows (table, live"):
            self.assertIn(text, err)

    def test_cheap_holes_fail(self):
        self.write("src/migrations/0001.sql", "CREATE TABLE orders (id uuid);\nCREATE TABLE carts (id uuid);\nCREATE TABLE notes (id uuid);\n")
        self.write("stores.tsv", HEADER + LEGACY_MESSAGES
                   + row("orders", compared="orders", trail="stores.tsv")
                   + row("carts", trail="https://github.com/anything", approved="Rohan 2099-01-01")
                   + row("notes", trail="https://github.com/Ronitron007/RealDose/blob/staging/docs/x/decisions.tsv", approved="Rohan 2026-13-40"))
        code, err = self.run_check()
        self.assertEqual(code, 1)
        for text in ("orders: compared_with names the store itself",
                     "orders: the trail cannot be the store registry",
                     "carts: a trail URL must be a blob or pull URL",
                     "carts: approved_by has a date in the future: 2099-01-01",
                     "notes: approved_by has no valid date: 2026-13-40"):
            self.assertIn(text, err)
        self.assertNotIn("notes: a trail URL", err)

if __name__ == "__main__":
    unittest.main()
