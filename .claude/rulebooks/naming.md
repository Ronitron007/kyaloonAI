# Naming `rules.naming`

- Refer to a thing by its name, never by its number. Do not write "step 4", "doc 03", "spec 09", "section 11", "rule 5", or "item 10". List numbers are local to one reply.

- Use dotted, code-like snake_case names. A name is the short name of the doc plus words from its heading: `schema.facts`, `retrieval.contract.rules`, `build.worker_tools`.

- Give names to rules (`rules.pack_binding`) and to stages (`resolve`, `find`, `narrow`, `rank`, `show`). The RealDose answer engine keeps its name map in `retrieval.names`.

- Put the name of a heading in backticks and give the heading no number: ``## What ships `build.outcome` ``.

- File names keep their numbers only because links use them. Never say the number.

- Use an id only when the team agreed on it and it is stable: Notion refs (C20, T166, O7), brief ids (R1 to R6), and lever letters that a committed spec defines.

- Name a new thing once. Then use that exact name every time.

- Write a PR reference as a full link: `[owner/repo#n](https://github.com/owner/repo/pull/n)`.
