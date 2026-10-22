# Data model `rules.data_model`

- A store is a table, view, materialized view, or schema in Postgres, Durable Object SQLite, or expo-sqlite. A KV, R2, D1, AI Search, Vectorize, or rate-limit binding, and a Durable Object class, are also stores.

- Rohan's ruling in RealDose `mvp.rulings`: add no table or column that other data already serves. Reuse before you add. Since 2026-09-01, RealDose added 27 tables and dropped 11 of them within 6 days.

- Before you add a store, read the stores of all three repos. Name each store that holds or could hold the data:
  - kyaloonAI: the store registry `src/database/stores.tsv`.
  - RealDose: `api/src/db/schema.sql`.
  - kyaloon-app: `src/agent/client/ledger.ts`.

- For a change that adds a store, apply each lens of the Helio `arch-design` skill, `~/.kyaloon-rulebooks/.claude/rulebooks/skills/arch-design/SKILL.md`. In lens 3, the boring option is an existing store or a new column. A new store is a one-way door.

- Do not copy data that a store already owns. For a cache, projection, or mirror, record its source, its writer, and how it stays current. Example: UserDO `turn_charges` repeats the times in `throttle_events`.

- Only Rohan approves a new store. Get his explicit yes before you commit its DDL. Put his words and the date in the trail row. Never write `approved_by` without that yes. No PR that added a store since 2026-09-01 had a GitHub review.

- In the PR that adds the store, add one row to the store registry of that repo. If the repo has no registry, put the same fields in the trail row.

- The `stores` CI job fails a PR that adds a store with no complete registry row. Before you commit DDL in kyaloonAI, run `python3 .claude/rulebooks/data-model/check_stores.py --base origin/staging --registry src/database/stores.tsv`.

- The reviewer of a unit that adds a store reads each store in `compared_with` and the code. The reviewer opens a finding if a reason in `why_new` is false.

- Procedure, registry columns, and the census cases: `data_model.procedure` in kyaloonAI `.claude/rulebooks/data-model/README.md`.
