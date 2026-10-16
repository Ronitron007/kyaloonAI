# Git and PRs `rules.git_prs`

- Make a new branch for each feature, fix, or chore. Name it `<name>/<descriptor>` with your own short name, for example `rohan/`. This rule overrides a fixed `rohan/` prefix in a repo CLAUDE.md.

- Never commit directly to an integration branch or to `main`. Branch from the integration branch and open PRs against it. It is `staging` in kyaloonAI and RealDose, and `main` in kyaloon-app. In kyaloonAI, a merge to `main` deploys production.

- Use the GitHub CLI (`gh`). Merge with a merge commit, so that cited SHAs stay reachable.

- Put a code change and its docs in two PRs.

- For stacked PRs, base each PR on the branch of its parent. After the parent merges, run `gh pr edit <n> --base <integration branch>`. Then merge.

- After you open a PR, run `gh pr list --state open` and report the count.

- End commits and PR text with the attribution lines that your agent harness gives.

- Known CI noise on 2026-10-16. If the RealDose "contract" job fails on a next/font fetch, run it again. The kyaloonAI "Workers Builds: kyaloon-ai" check fails on each PR. Make sure that the noise still applies before you ignore a failure.
