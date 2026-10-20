#!/bin/sh
# Test of the ci_skip pre-push hook in the same folder. Spec:
# docs/superpowers/specs/2026-10-20-ci-skip-hook/01-design.md in Ronitron007/RealDose.
# Builds a throwaway repository and a bare remote, runs each case through `git push`, and
# exits 1 when a case gives the wrong result. Run: sh pre-push.test.sh, from any folder.
set -u
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com

here=$(cd "$(dirname "$0")" && pwd)
hook="$here/pre-push"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failures=0

if [ ! -x "$hook" ]; then
  echo "FAIL $hook is not executable"
  exit 1
fi

# husky runs a hook as `sh -e <hook> "$@"`. The wrapper does the same. HOOK_SH picks the
# shell, for example HOOK_SH=dash for the /bin/sh of Debian and Ubuntu.
mkdir "$tmp/hooks"
printf '#!/bin/sh\nexec %s -e "%s" "$@"\n' "${HOOK_SH:-sh}" "$hook" > "$tmp/hooks/pre-push"
chmod +x "$tmp/hooks/pre-push"

git init -q --bare "$tmp/remote.git"
repo="$tmp/repo"
git init -q -b work "$repo"
cd "$repo" || exit 1
git remote add origin "$tmp/remote.git"
printf '# CI skip allowlist\n\ndocs/\n' > .ci-skip-paths
mkdir docs src
echo a > docs/a.md
echo a > src/a.ts
git add -A
git commit -q -m base
base=$(git rev-parse HEAD)
git push -q origin "$base:refs/heads/staging"
git fetch -q origin
git config core.hooksPath "$tmp/hooks"

fresh() {
  git reset -q --hard
  git clean -qfd
  git checkout -q -f -B case "${1:-$base}"
}
# Each commit gets new file text. Two cases in the same second would otherwise make the same
# commit, and a commit that a remote branch already holds changes what the hook sees.
seq=0
commit_docs() { seq=$((seq + 1)); echo "$1 $seq" >> docs/a.md; git add -A; git commit -q -m "$2"; }
commit_code() { seq=$((seq + 1)); echo "$1 $seq" >> src/a.ts; git add -A; git commit -q -m "$2"; }

result() {
  if [ "$3" = "$2" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: want $2, got $3"
    if [ -n "${4:-}" ]; then sed 's/^/       /' "$4"; fi
    failures=$((failures + 1))
  fi
}
# check <pass|fail> <name> [<refspec>...]: push the refspecs, default HEAD to a new branch.
# A "fail" counts only when the hook refused: its output starts each line with "ci_skip:".
n=0
check() {
  want=$1
  name=$2
  shift 2
  n=$((n + 1))
  if [ "$#" -eq 0 ]; then set -- "HEAD:refs/heads/t$n"; fi
  if git push -q origin "$@" > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
  if [ "$got" = fail ] && ! grep -q '^ci_skip:' "$tmp/out"; then got="fail (not the hook)"; fi
  result "$name" "$want" "$got" "$tmp/out"
}
out_has() {
  if grep -qF -- "$2" "$tmp/out"; then got=yes; else got=no; fi
  result "$1" yes "$got" "$tmp/out"
}
out_lacks() {
  if grep -qF -- "$2" "$tmp/out"; then got=yes; else got=no; fi
  result "$1" no "$got" "$tmp/out"
}
# reset_remote: origin holds staging at the base commit and no main.
reset_remote() {
  git push -q --no-verify -f origin "$base:refs/heads/staging"
  git push -q --no-verify origin :refs/heads/main 2> /dev/null
  git fetch -q --prune origin
}

fresh; commit_docs 1 "d [skip ci]"; check pass "docs branch, marker"
fresh; commit_code 1 "c"; check pass "code branch, no marker"
fresh; commit_code 1 "c [skip ci]"; check fail "code commit, marker"
fresh; commit_docs 1 "d1 [skip ci]"; commit_code 1 "c"; check fail "docs commit with a marker, then a code commit"
out_has "refusal names the marked commit" "d1 [skip ci]"
out_has "refusal names the outside file" "src/a.ts"
out_has "refusal tells how to reword" "git rebase -i $base"
fresh; commit_code 1 "c"; commit_docs 1 "d [ci skip]"; check fail "code commit, then a docs commit with a marker"
fresh; commit_code 1 "c"; printf 'c2\n\nskip-checks: true\n' > "$tmp/msg"; echo 2 >> src/a.ts; git add -A; git commit -q -F "$tmp/msg"
check fail "code commit with a skip-checks line"

# Markers that commit-msg cannot see: kept comment lines and text below a scissors line.
fresh; echo 1 >> src/a.ts; git add -A; printf 'c\n# [skip ci]\n' > "$tmp/msg"; git commit -q -F "$tmp/msg"
check fail "code commit, marker in a kept comment line"
fresh; echo 1 >> src/a.ts; git add -A
printf 'c\n# ------------------------ >8 ------------------------\n[skip ci]\n' > "$tmp/msg"; git commit -q -F "$tmp/msg"
check fail "code commit, marker below a kept scissors line"

# Commits that never run commit-msg: cherry-pick and revert.
fresh; commit_docs 1 "d [skip ci]"; marked=$(git rev-parse HEAD)
fresh; commit_code 1 "c"; git cherry-pick "$marked" > /dev/null
check fail "cherry-pick of a docs commit with a marker onto a code branch"
fresh; commit_docs 1 "d [skip ci]"; git push -q --no-verify origin HEAD:refs/heads/staging; git fetch -q origin
merged=$(git rev-parse HEAD)
fresh "$merged"; commit_code 1 "c"; git revert --no-edit "$merged" > /dev/null
check fail "revert of a docs commit with a marker, on a code branch"
git push -q --no-verify -f origin "$base:refs/heads/staging"; git fetch -q origin

# A deleted branch and a tag are not checked.
fresh; commit_code 1 "c"; check pass "code branch to delete later" "HEAD:refs/heads/gone"
check pass "deleted branch" ":refs/heads/gone"
fresh; commit_code 1 "c [skip ci]"; git tag t-marked
check pass "tag on a code commit with a marker" "refs/tags/t-marked:refs/tags/t-marked"

# Two branches in one push: the refusal names the bad branch only.
fresh; commit_docs 1 "d [skip ci]"; good=$(git rev-parse HEAD)
fresh; commit_code 1 "c [skip ci]"; bad=$(git rev-parse HEAD)
check fail "push of two branches, the second with a marker on code" "$good:refs/heads/two-good" "$bad:refs/heads/two-bad"
out_has "refusal names the bad branch" "two-bad changes files"
out_lacks "refusal does not name the good branch" "two-good"

# The push range: a push of staging to main, a clean promotion, and a push to staging.
fresh; commit_docs 1 "d [skip ci]"; commit_code 1 "c"; promoted=$(git rev-parse HEAD)
git push -q --no-verify origin "$base:refs/heads/main" "$promoted:refs/heads/staging"; git fetch -q origin
check fail "push of staging to main, marker in the push range" "origin/staging:refs/heads/main"
out_has "refusal points to a pull request" "pull request"
reset_remote
fresh; commit_code 1 "c"; clean=$(git rev-parse HEAD)
git push -q --no-verify origin "$base:refs/heads/main" "$clean:refs/heads/staging"; git fetch -q origin
check pass "push of staging to main, no marker" "origin/staging:refs/heads/main"
reset_remote
fresh; commit_docs 1 "d [skip ci]"; commit_code 1 "c"
check fail "push to staging, marker on a branch with code" "HEAD:refs/heads/staging"
reset_remote

# A feature branch on a newer staging that holds a docs commit with a marker and a code commit:
# no push-range check, because no workflow runs on a feature-branch push.
fresh; commit_code 1 "c"; git push -q origin HEAD:refs/heads/feature
fresh; commit_docs 1 "d [skip ci]"; echo b > src/b.ts; git add -A; git commit -q -m "other code"
git push -q --no-verify origin HEAD:refs/heads/staging; git fetch -q origin
git checkout -q -f -B case origin/feature
if git merge -q --no-edit origin/staging > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
result "merge of a newer staging into a feature branch" pass "$got" "$tmp/out"
check pass "push of a feature branch that merged a newer staging" "HEAD:refs/heads/feature"
git checkout -q -f -B case origin/feature
git rebase -q origin/staging > "$tmp/out" 2>&1
check pass "force push of a feature branch rebased onto a newer staging" "+HEAD:refs/heads/feature"
reset_remote

# A stale origin/staging: the marked commits are already on staging.
fresh; commit_docs 1 "d [skip ci]"; commit_code 1 "c"; newer=$(git rev-parse HEAD)
git push -q --no-verify origin "$newer:refs/heads/staging" "$newer:refs/heads/mate"
git update-ref refs/remotes/origin/staging "$base"
fresh "$newer"; commit_code 2 "c2"
check fail "stale origin/staging, the marked commits are on staging"
out_has "refusal asks for git fetch when origin/staging is stale" "is stale: run git fetch origin"
git fetch -q origin
check pass "the same push after git fetch origin"
reset_remote

# An integration branch with no allowlist: no check.
fresh; git rm -q .ci-skip-paths; git commit -q -m "drop allowlist"; noallow=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/staging "$noallow"
fresh "$noallow"; commit_code 1 "c [skip ci]"; check pass "integration branch with no allowlist, code commit, marker"
git update-ref refs/remotes/origin/staging "$base"

# The integration branch: origin/main when origin/staging is absent.
git update-ref -d refs/remotes/origin/staging
git update-ref refs/remotes/origin/main "$base"
fresh; commit_docs 1 "d1 [skip ci]"; commit_code 1 "c"; check fail "origin/main base, docs commit with a marker, then code"
fresh; commit_docs 1 "d [skip ci]"; check pass "origin/main base, docs branch, marker"

# No integration branch: a marker in a commit that no remote branch holds is refused.
git update-ref -d refs/remotes/origin/main
fresh; commit_docs 1 "d [skip ci]"; check fail "no integration branch, docs commit, marker"
out_has "refusal asks for git fetch" "git fetch origin"
fresh; commit_code 1 "c"; check pass "no integration branch, code commit, no marker"

echo
if [ "$failures" -eq 0 ]; then
  echo "all cases pass"
else
  echo "$failures case(s) failed"
  exit 1
fi
