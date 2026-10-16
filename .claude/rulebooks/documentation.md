# Documentation `rules.documentation`

- For now, the base for all Kyaloon docs is RealDose `docs/`. Put new docs for kyaloonAI and kyaloon-app there too. Docs that already live in another repo stay there until someone moves them.

- Write RealDose docs in a RealDose worktree. The eval runner runs from the RealDose main checkout. Run no git command there, and edit no tracked file there.

- Start at the docs hub, RealDose `docs/README.md`. The rules for boards and cards are in `docs/practices/diagrams.md`.

- Give each doc one kind:

  - Evergreen, in `docs/practices/`, `docs/canvas/`, or the `docs/` root. It changes with the code.

  - Dated, in `docs/superpowers/` (specs, plans, briefs, research). Start its file or folder name with `YYYY-MM-DD-`. After it ships, change only its stamp lines.

  - Log, in `docs/superpowers/progress/`. Only append to it.

- Keep each fact in one file, and link to it from other places. A board holds names and pointers. A doc holds the prose.

- Give each term one definition in `docs/practices/glossary.md`. Link each use of the term to it.

- When a spec ships, move its content into the evergreen doc and board.

- Ship each mechanism change with a docs PR that updates the doc and the board. Name the docs PR after the code PR.

- Put a code stamp on each evergreen doc and board. It gives the integration-branch SHA of the code repo that you verified against, the date, and the code paths. For RealDose code, use the format that `docs/tools/check-docs-stale.py` reads, and update stamps with `docs/tools/restamp.py`. For code in another repo, write the stamp by hand with the SHA and integration branch of that repo.

- Make each diagram a text file in git. Use Mermaid inside a doc.

- Use the names from the code and verbatim excerpts. Inside RealDose `docs/`, use relative markdown links, never wikilinks. Link to code in another repo with a GitHub URL.

- Before each docs commit, run `python3 docs/tools/check-docs-links.py docs` in a RealDose worktree. Fix each failure that your change adds. Staging already has some failures.

- After code lands, run `python3 docs/tools/check-docs-stale.py docs` in a RealDose worktree. It lists each stamped doc that is behind. It checks RealDose code only.

- Record each design decision as one row in the trail file of the design: date, decision, why, evidence, result. In RealDose, the trail is `decisions.tsv` in the design folder. Each design has one trail. If a design has no trail yet, make a folder beside its main spec, with the name of that spec without `.md`. Put `decisions.tsv` in it, and leave the specs where they are. Continue an existing trail in its own format, such as a kyaloon-app `decision-log.tsv`. Say who made each ruling, and when.

- Keep each CLAUDE.md a routing index. When you add a topic doc, add its routing row in the same PR. If the row belongs in the CLAUDE.md of another repo, open a PR there that names the RealDose path.

- Before you say that a thing has no doc, search the evergreen docs and the dated docs.

- For style, names, boards, and reviews, follow `rules.writing`, `rules.naming`, `rules.replies`, and `rules.agents`.
