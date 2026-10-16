# Documentation `rules.documentation`

- For now, the base for all Kyaloon docs is RealDose `docs/`. Put new docs for kyaloonAI and kyaloon-app there too. Docs that already live in another repo stay there until someone moves them.

- Start at the docs hub, RealDose `docs/README.md`. The rules for boards and cards are in `docs/practices/diagrams.md`.

- Give each doc one kind:

  - Evergreen, in `docs/practices/` or `docs/canvas/`. It changes with the code.

  - Dated, in `docs/superpowers/` (specs, plans, briefs, research). Start its file name with `YYYY-MM-DD-`. Freeze it after it ships.

  - Log. Only append to it.

- Keep each fact in one file, and link to it from other places. A board holds names and pointers. A doc holds the prose.

- Give each term one definition in `docs/practices/glossary.md`. Link each use of the term to it.

- When a spec ships, move its content into the evergreen doc and board. Then freeze the spec.

- Ship each mechanism change with a docs PR that updates the doc and the board. Name the docs PR after the code PR.

- Put a code stamp on each evergreen doc and board. The stamp gives the integration-branch SHA that you verified against, the date, and the code paths.

- Make each diagram a text file in git. Use Mermaid inside a doc. Use a JSON Canvas board in `docs/canvas/` for a system that people return to.

- Use the names from the code, verbatim excerpts, and relative markdown links. Do not use wikilinks.

- Before each docs commit, run `python3 docs/tools/check-docs-links.py docs`. After code lands, run `python3 docs/tools/check-docs-stale.py docs` to find the docs that it made stale.

- Record each design decision as one row in the `decisions.tsv` file of its spec folder: date, decision, why, evidence, result. Say who made each ruling, and when.

- Keep each CLAUDE.md a routing index. Add the row for a new topic doc in the same PR.

- Before you say that a thing has no doc, search the evergreen docs and the dated docs.

- For style, names, and reviews, follow `rules.writing`, `rules.naming`, and `rules.agents`.
