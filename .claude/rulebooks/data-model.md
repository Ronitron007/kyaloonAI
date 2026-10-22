# Data model `rules.data_model`

- A store is a table, view, materialized view, or schema in Postgres, Durable Object SQLite, or expo-sqlite. A Cloudflare binding that keeps data is also a store, and so is a Durable Object class or a key family that keeps records.

- Rohan ruled for the find_products MVP (RealDose `mvp.rulings`): add no table or column that other data already serves. Reuse before you add. This rule applies that ruling to each store. Since 2026-09-01, RealDose added 27 tables and dropped 11 of them within 6 days.

- Before you add a store, read the stores of all three repos, as `data_model.add` says. Name each store that holds or could hold the data. Start at the kyaloonAI store registry `src/database/stores.tsv`, RealDose `supabase/migrations/`, and kyaloon-app `src/agent/`.

- For a change that adds a store, apply each lens of the Helio `arch-design` skill, `~/.kyaloon-rulebooks/.claude/rulebooks/skills/arch-design/SKILL.md`. In the lens "The boring option first", examine an existing store, a new column, and a view. A new store is a one-way door.

- Do not copy data that a store already owns. For a cache, projection, or mirror, record its source, its writer, and how it stays current. Example: UserDO `turn_charges` repeats the times in `throttle_events`.

- Only Rohan approves a new store. Get his explicit yes before you commit its DDL. Put his words and the date in the trail row. Never write `approved_by` without that yes. No PR that added a store since 2026-09-01 had a GitHub review.

- In the PR that adds the store, add one row to the store registry of that repo. If the repo has no registry, put the same fields in the trail row.

- The `stores` CI job fails a PR that adds a store with no complete registry row. Before you commit DDL in kyaloonAI, run `python3 .claude/rulebooks/data-model/check_stores.py --base origin/staging --registry src/database/stores.tsv`.

- The reviewer of a unit that adds a store reads each store in `compared_with` and the code. The reviewer opens a finding if a reason in `why_new` is false.

- Procedure, registry columns, and census cases: `data_model.procedure` in `~/.kyaloon-rulebooks/.claude/rulebooks/data-model/README.md`.
