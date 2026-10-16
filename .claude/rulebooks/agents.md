# Agents and build process `rules.agents`

- Look Before You Build: before a spec or a big engineering step, find what already does a similar thing. Look at packages, open-source projects, SDKs, services, and our own code.

- Always record that research in the session scratchpad. Tell the user only if it matters to the answer. Build from scratch only with a recorded reason. A maintained package is the default choice. Try the smallest change that works first.

- Commit the spec and the plan to git before any code. The recorded decisions trail (for example `decisions.tsv`) outranks other specs and PRs. An outside spec is a source of parts, never the authority.

- One plan unit is one PR, with a check that can fail.

- Opus implements. A fresh Opus adversarial reviewer, never the implementer, reviews each unit. Fable has no role for now.

- A unit merges only when its checks pass and no review finding is open. After each fix round, a short verify confirms the fixes.

- Each agent brief carries these items:

  - The base SHA, with "reset if HEAD differs".

  - The branch name and the files to read.

  - The check that closes the unit.

  - "Capture exit codes. Commit only when every exit code is 0."

  - "Push normally. Never force-push."

  - "Add one PR comment that maps each finding to its commit."

  - A word cap for the report.

  - The Look Before You Build rule.

- Tell agents not to start background sub-delegates. A sub-delegate stops in a "waiting" state.

- Use one writer per worktree. Put manual worktrees at `.worktrees/<branch>` and exclude them through `.git/info/exclude`.

- Give each agent its own scratchpad subfolder. The filesystem ignores letter case, so two agents can overwrite one file.

- If an HTTP 429 or a DNS failure stops an agent, the worktree keeps the work. Check `git status` in the worktree, then resume the agent with SendMessage.
