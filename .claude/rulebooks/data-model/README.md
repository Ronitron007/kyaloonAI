# Data model procedure `data_model.procedure`

This folder holds the store check and its procedure. The rule is `rules.data_model` in [../data-model.md](../data-model.md). The hook loads that rule into each session. The hook does not load this folder. The spec, the census, and the trail are in RealDose `docs/superpowers/specs/2026-10-22-data-model-rules/`, from [Ronitron007/RealDose#463](https://github.com/Ronitron007/RealDose/pull/463).

A store is a table, view, materialized view, or schema in Postgres, Durable Object SQLite, or expo-sqlite. These items are also stores:

- A KV, R2, D1, AI Search, Vectorize, Analytics Engine, or rate-limit binding.

- A Durable Object class.

- A key family in SecureStore, AsyncStorage, KV, or Durable Object storage that keeps one record for each user, chat, or other entity.

A new column is not a new store. A Postgres domain or type is not a store.

## The store registry `data_model.registry`

A store registry is a TSV file with one row for each store of one repo. The DDL stays the source of each column. The registry is the index of the stores and the record of why each one exists.

| Repo | Registry | DDL |
|---|---|---|
| kyaloonAI | `src/database/stores.tsv` | `src/database/migrations/`, `src/database/schemas/`, `wrangler.jsonc` |
| RealDose | none yet | `supabase/migrations/`. The mirror `api/src/db/schema.sql` does not have `chat_metadata` and `user_profiles` |
| kyaloon-app | none yet | `src/agent/client/ledger.ts`, `src/agent/lab/AgentLab.tsx` |

The first line is the header. Each cell is plain text with no tab.

| Column | Value |
|---|---|
| `store` | The name in the DDL, or the binding name. The check ignores letter case and a `public.` prefix |
| `kind` | `table`, `view`, `matview`, `schema`, `kv`, `r2`, `d1`, `ai_search`, `vectorize`, `analytics_engine`, `ratelimit`, or `durable_object` |
| `owner` | The Durable Object class, the Postgres schema, `Worker`, or `app` |
| `status` | `live` or `dropped`. It must agree with the DDL |
| `purpose` | One line: what the store keeps |
| `compared_with` | The existing stores that could hold the data, with commas between them. Put the repo name before a store of another repo, as `RealDose:evidence` |
| `why_new` | For a new store, why each compared store cannot hold the data. For a `legacy` row, the overlap that the census found, or `-` |
| `trail` | The trail file in this repo that records the decision, or a GitHub URL of that file |
| `approved_by` | `Rohan YYYY-MM-DD` after his explicit yes. `legacy` for a store that existed before this rule |

## Add a store `data_model.add`

1. Read the kyaloonAI store registry. From another repo, use this command:

   ```bash
   gh api 'repos/Ronitron007/kyaloonAI/contents/src/database/stores.tsv?ref=staging' -H 'Accept: application/vnd.github.raw'
   ```

2. List the stores of RealDose and kyaloon-app. Run `python3 ~/.kyaloon-rulebooks/.claude/rulebooks/data-model/check_stores.py --list` in a worktree of each repo. The list shows dropped stores too.

3. Read the DDL of each store that holds or could hold the data.

4. Read the skill copy `../skills/arch-design/SKILL.md`. Apply each lens to the change. Write the result in the design doc of the change.

5. In the lens "Frame", write the gap between the data that you need and the data that exists.

6. In the lens "The boring option first", examine three options in this order. They are an existing store as it is, a new column, and a view over existing stores. Write why each option fails before you choose a new store.

7. In the lens "Components and contracts", name the one writer of each fact. For a copy, write its source, its writer, and how it stays current.

8. In the lens "Trade-off analysis", record each rejected store as a rejected alternative.

9. Skip the `/ship:` handoffs and the `../shared/` files of the skill. This copy does not include them. For the red-team step, use the reviewer that `rules.agents` names.

10. Add one row to the trail of the design. The row records the decision to add the store and links the design doc.

11. Show Rohan the new store, the compared stores, and the reasons. Wait for his explicit yes. Put his words and the date in that trail row.

12. In one PR, add the DDL and the registry row. If the trail is in another repo, put the GitHub URL of the trail file in `trail`.

13. Run the check. Commit only when its exit code is 0.

## Review a store `data_model.review`

The adversarial reviewer of a unit that adds a store opens a finding for each failed item:

- The design doc has the result of each lens: the gap, the numbers, and each rejected store with its reason.

- Each store in `compared_with` exists. The reviewer reads its DDL.

- Each reason in `why_new` is true in the code.

- The trail row quotes the yes of Rohan with a date.

- Each copy names its source, its writer, and how it stays current.

## The check `data_model.check`

`check_stores.py` compares the stores of the working tree with the stores of the merge base. It reads the files in path order and the statements in text order. Thus a later `DROP` marks a store dropped, and a later `CREATE` makes it live again. It uses the Python standard library only.

It finds these definitions:

- SQL `CREATE TABLE`, `CREATE FOREIGN TABLE`, `CREATE VIEW`, `CREATE MATERIALIZED VIEW`, and `CREATE SCHEMA`. It skips a `TEMP` table.

- SQL `DROP` and `ALTER TABLE ... RENAME TO`.

- Drizzle calls such as `sqliteTable('name'`, `pgTable('name'`, `pgSchema('name')`, and `schema.table('name', {`.

- The bindings and the Durable Object classes in each `wrangler*.json`, `wrangler*.jsonc`, and `wrangler*.toml` file, in each environment. It reads the classes from `durable_objects` and from `migrations`.

It reads `.sql`, `.ts`, `.tsx`, `.js`, `.mjs`, and `.cjs` files. It removes comments outside string literals. It skips the folders `test`, `tests`, `fixtures`, `docs`, `node_modules`, `.claude`, and `.worktrees`, and the files `*.test.*` and `*.spec.*`. It skips the Drizzle rebuild names that start with `__new_`. Use `--exclude <glob>` to skip more paths.

It fails in these conditions:

- A store, live or dropped, has no row.

- A row has the wrong kind or status, an empty owner or purpose, or a `live` status with no store.

- A store is live, and the merge base does not have it live. The row then needs all of these items:

  - A `compared_with` list that does not name the store itself. Each name has a row or a repo name before it.

  - A `why_new` text.

  - A `trail` file in this repo that names the store and is not the registry. Or a blob or pull URL of one of the three repos.

  - An `approved_by` of the form `Rohan YYYY-MM-DD`, with a real date that is not in the future.

- A file builds a store name at run time, for example `CREATE TABLE ${name}`.

It cannot do these things. The reviewer covers them:

- Judge a reason in `why_new`.

- Prove that Rohan said yes. Agent sessions also use his GitHub account.

- Read a trail URL or a store of another repo.

- Tell apart two stores with the same name and different owners. Each repo has one row for each name.

- Find a JSON column that copies another store, a key family, DDL that string concatenation builds, or a table from `sqliteTableCreator`.

The CI job `stores` in `.github/workflows/stores.yml` runs the tests and the check on each PR. It runs again when the PR base changes. GitHub does not block a merge on a failed job until Rohan makes the job a required check. RealDose and kyaloon-app do not run the job yet. To run the tests, use this command:

```bash
python3 -m unittest discover -s .claude/rulebooks/data-model -p 'test_*.py'
```

## The census cases `data_model.cases`

The census of 2026-10-22 found 43 new stores on the three integration branches since 2026-09-01. Each rule comes from these cases.

| Case | What happened |
|---|---|
| `case.dropped_in_days` | RealDose added 27 tables and dropped 11 of them 1 to 6 days after the live apply. `search_aliases` repeated `active_families.aliases` |
| `case.one_eval_many_copies` | `product_evals.envelope` is copied into `evidence`, `criterion_scores`, `projected_page`, and `products.tags` |
| `case.evidence_four_times` | Product evidence with sources was designed four times: `product_verifications`, `facts`, `evidence`, and `fact_assertions` in [Ronitron007/RealDose#404](https://github.com/Ronitron007/RealDose/pull/404) |
| `case.two_category_trees` | RealDose `categories` and `category_nodes` both stay live |
| `case.turn_charges` | UserDO `chargeTurnOnce` writes the same time to `throttle_events` and `turn_charges` in one transaction |
| `case.cross_repo_ledger` | kyaloon-app `agent_call` keeps the same key, task, submission, and ack values as ChatDO `tool_calls` and `tool_result_receipts` |
| `case.no_review` | No PR that added a store had a GitHub review. Approvals lived only in prose |
| `case.mirror_drift` | RealDose `schema.sql` does not have `chat_metadata` and `user_profiles`. No CI job compares it with the migrations |
| `case.ruling_buried` | The ruling "Reuse before you add" was only in one dated RealDose design |

## The skill copy `data_model.skill`

`../skills/arch-design/SKILL.md` is Helio `arch-design` from [heliohq/ship](https://github.com/heliohq/ship/blob/59c3341c500f/skills/arch-design/SKILL.md) at commit `59c3341c500f`, with its MIT license in `../skills/arch-design/LICENSE`. It is byte-equal to the copy that the system-design comparison of 2026-10-18 tested. The spec gives the reasons for the choice in `data_model.skill`.

To update the copy, do these steps:

1. Get the upstream file with `gh api repos/heliohq/ship/contents/skills/arch-design/SKILL.md --jq .content | base64 -d`.

2. Compare it with the copy.

3. Open a PR to `staging` that gives the new commit in this section.
