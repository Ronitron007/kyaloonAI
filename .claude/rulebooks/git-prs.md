# Git and PRs `rules.git_prs`

- Make a new branch for each feature, fix, or chore. Name it `<name>/<descriptor>`, with your own short name as the prefix, for example `rohan/` or `abhay/`. Never commit directly to an integration branch or to `main`.

- Branch from the integration branch and open PRs against it. The integration branch is `staging` in kyaloonAI and RealDose, and `main` in kyaloon-app. A merge to `main` deploys production.

- Use the GitHub CLI (`gh`) for GitHub work.

- Merge with a merge commit, so that cited SHAs stay reachable.

- Put a code change and its docs in two PRs.

- For stacked PRs, base each PR on the branch of its parent. After the parent merges, run `gh pr edit <n> --base <integration branch>`. Then merge.

- After you open a PR, run `gh pr list --state open` and report the count.

- Known CI noise (2026-10-16): the RealDose "contract" job can fail on a next/font fetch, so run it again. The kyaloonAI "Workers Builds: kyaloon-ai" check fails on every PR.
