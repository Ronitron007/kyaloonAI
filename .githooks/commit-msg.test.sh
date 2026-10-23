#!/bin/sh
# Test of the ci_skip commit-msg hook in the same folder. Spec:
# docs/superpowers/specs/2026-10-20-ci-skip-hook/01-design.md in Ronitron007/RealDose.
# Builds a throwaway repository, runs each case through `git commit`, and exits 1 when a case
# gives the wrong result. Run: sh commit-msg.test.sh, from any folder.
set -u
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com

here=$(cd "$(dirname "$0")" && pwd)
hook="$here/commit-msg"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failures=0

if [ ! -x "$hook" ]; then
  echo "FAIL $hook is not executable"
  exit 1
fi

# husky runs a hook as `sh -e <hook> "$@"`. The wrapper does the same, so a command that
# fails outside a condition fails the test in every repository. HOOK_SH picks the shell,
# for example HOOK_SH=dash for the /bin/sh of Debian and Ubuntu.
mkdir "$tmp/hooks"
printf '#!/bin/sh\nexec %s -e "%s" "$@"\n' "${HOOK_SH:-sh}" "$hook" > "$tmp/hooks/commit-msg"
chmod +x "$tmp/hooks/commit-msg"

# Editors: `prepend` puts the text of $tmp/editmsg above the template (for `git commit -v`),
# and `replace` writes it over the whole file (for a reword in `git rebase -i`).
printf '#!/bin/sh\n{ cat "%s/editmsg"; cat "$1"; } > "$1.new" && mv "$1.new" "$1"\n' "$tmp" > "$tmp/prepend"
printf '#!/bin/sh\ncat "%s/editmsg" > "$1"\n' "$tmp" > "$tmp/replace"
chmod +x "$tmp/prepend" "$tmp/replace"
export GIT_EDITOR="$tmp/prepend"

repo="$tmp/repo"
git init -q -b work "$repo"
cd "$repo" || exit 1
git config core.hooksPath "$tmp/hooks"
printf '# CI skip allowlist\n\ndocs/\nmy notes/\n' > .ci-skip-paths
mkdir docs src
echo a > docs/a.md
echo a > src/a.ts
git add -A
git commit -q --no-verify -m base
base=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/staging "$base"

# fresh [<start>]: a clean branch `case` at <start>, default the base commit.
fresh() {
  git reset -q --hard
  git clean -qfd
  git checkout -q -f -B case "${1:-$base}"
}
stage_docs() { fresh; echo "$1" >> docs/a.md; git add -A; }
stage_code() { fresh; echo "$1" >> src/a.ts; git add -A; }

# result <name> <want> <got> [<output file>]
result() {
  if [ "$3" = "$2" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: want $2, got $3"
    if [ -n "${4:-}" ]; then sed 's/^/       /' "$4"; fi
    failures=$((failures + 1))
  fi
}
# check <pass|fail> <name> <git commit arguments...>
# A "fail" counts only when the hook refused: its output starts each line with "ci_skip:".
check() {
  want=$1
  name=$2
  shift 2
  if git commit -q "$@" > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
  if [ "$got" = fail ] && ! grep -q '^ci_skip:' "$tmp/out"; then got="fail (not the hook)"; fi
  result "$name" "$want" "$got" "$tmp/out"
}
# out_has <name> <text>: the last hook output holds <text>.
out_has() {
  if grep -qF -- "$2" "$tmp/out"; then got=yes; else got=no; fi
  result "$1" yes "$got" "$tmp/out"
}

# The rule table.
stage_docs 1; check pass "docs only, marker" -m "d [skip ci]"
stage_docs 1; check fail "docs only, no marker" -m "d"
out_has "refusal asks for the marker" "add [skip ci]"
stage_code 1; check fail "code only, marker" -m "c [skip ci]"
stage_code 1; check pass "code only, no marker" -m "c"
fresh; echo 1 >> docs/a.md; echo 1 >> src/a.ts; git add -A
check fail "docs and code, marker" -m "x [skip ci]"
out_has "refusal lists the outside file" "src/a.ts"
fresh; check pass "no files, marker" --allow-empty -m "e [skip ci]"
fresh; check pass "no files, no marker" --allow-empty -m "e"

# The six markers, in other letter cases too.
for m in '[skip ci]' '[ci skip]' '[no ci]' '[skip actions]' '[actions skip]' \
  '[SKIP CI]' '[CI SKIP]' '[NO CI]' '[SKIP ACTIONS]' '[ACTIONS SKIP]' '[Ci Skip]'; do
  stage_docs 1; check pass "docs only, $m" -m "d $m"
  stage_code 1; check fail "code only, $m" -m "c $m"
done
for t in 'skip-checks: true' 'skip-checks:true' 'SKIP-CHECKS: TRUE'; do
  stage_code 1; printf 'c\n\n%s\nmore text\n' "$t" > "$tmp/msg"; check fail "code only, '$t' mid-message" -F "$tmp/msg"
  stage_docs 1; printf 'd\n\n\n%s\n' "$t" > "$tmp/msg"; check fail "docs only, '$t' as the only marker" -F "$tmp/msg"
done
stage_docs 1; check fail "docs only, bare words skip ci" -m "d skip ci"

# A rename from a code path into docs/ counts the old path.
fresh; git mv src/a.ts docs/b.ts; check fail "rename src -> docs, marker" -m "r [skip ci]"
fresh; git mv src/a.ts docs/b.ts; check pass "rename src -> docs, no marker" -m "r"

# The whole branch counts, because GitHub reads the markers of every commit in a push.
stage_code 1; git commit -q -m "c"
echo 2 >> docs/a.md; git add -A
check fail "docs commit after a code commit, marker" -m "d [skip ci]"
echo 3 >> docs/a.md; git add -A
check pass "docs commit after a code commit, no marker" -m "d"
stage_docs 1; git commit -q -m "d1 [skip ci]"
echo 2 >> docs/a.md; git add -A
check fail "second docs commit, no marker" -m "d2"

# git commit -a, git commit <path> and --amend: the hook reads the tree of the new commit.
fresh; echo 1 >> docs/a.md; check pass "commit -a docs, marker" -a -m "d [skip ci]"
fresh; echo 1 >> docs/a.md; check fail "commit -a docs, no marker" -a -m "d"
fresh; echo 1 >> src/a.ts; check fail "commit -a code, marker" -a -m "c [skip ci]"
fresh; echo 1 >> docs/a.md; echo 1 >> src/a.ts
check pass "commit <docs path> with a code change left out, marker" -m "d [skip ci]" -- docs/a.md
stage_code 1; git commit -q -m "c"
git checkout -q "$base" -- src/a.ts; echo 1 >> docs/a.md; git add -A
check pass "amend that removes the code of the last commit, marker" --amend -m "d [skip ci]"

# Comment lines count: with -m and -F git keeps them in the commit.
stage_code 1; printf 'c\n# [skip ci]\n' > "$tmp/msg"; check fail "code only, marker in a comment line" -F "$tmp/msg"
stage_docs 1; printf 'd\n# [skip ci]\n' > "$tmp/msg"; check pass "docs only, marker in a comment line" -F "$tmp/msg"

# git commit -v: the diff below the scissors line does not count.
stage_code '[skip ci]'; echo c > "$tmp/editmsg"
check pass "commit -v --cleanup=scissors, code, marker text only in the diff" -v -e --cleanup=scissors
stage_code '[skip ci]'; echo c > "$tmp/editmsg"
check pass "commit -v, code, marker text only in the diff" -v
stage_docs '[skip ci]'; echo d > "$tmp/editmsg"
check fail "commit -v, docs, marker text only in the diff" -v
git config core.commentChar ';'
stage_code '[skip ci]'; echo c > "$tmp/editmsg"
check pass "commit -v with core.commentChar ';', code, marker text only in the diff" -v
# auto: git may pick another comment character. git 2.54 picked # in each flow we tried, so
# this case calls the hook on the message that git writes when it picks ;.
git config core.commentChar auto
stage_code '[skip ci]'
printf 'c\n; ------------------------ >8 ------------------------\n+[skip ci]\n' > "$tmp/msg"
if "${HOOK_SH:-sh}" -e "$hook" "$tmp/msg" > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
result "core.commentChar auto with a ; scissors line, code, marker text only below it" pass "$got" "$tmp/out"
git config --unset core.commentChar

# Paths: a prefix match, names with a space, a quote and a non-ASCII letter.
fresh; mkdir docsy; echo a > docsy/a.md; git add -A; check fail "docsy/ is not docs/, marker" -m "x [skip ci]"
fresh; echo a > docs.md; git add -A; check fail "docs.md is not docs/, marker" -m "x [skip ci]"
fresh; echo a > "docs/a b.md"; git add -A; check pass "docs name with a space, marker" -m "d [skip ci]"
fresh; echo a > 'docs/a"b.md'; git add -A; check pass "docs name with a quote, marker" -m "d [skip ci]"
fresh; echo a > "docs/caf$(printf '\303\251').md"; git add -A; check pass "docs non-ASCII name, marker" -m "d [skip ci]"

# The allowlist: one prefix per line with spaces kept, read from the integration branch.
fresh; mkdir "my notes"; echo a > "my notes/a.md"; git add -A; check pass "allowlist line with a space, marker" -m "n [skip ci]"
fresh; mkdir notes; echo a > notes/run.ts; git add -A; check fail "notes/ is not 'my notes/', marker" -m "n [skip ci]"
fresh; echo 1 >> src/a.ts; git add src/a.ts; echo 'src/' >> .ci-skip-paths
check fail "an allowlist edit in the work tree does not count, code, marker" -m "c [skip ci]"

# Merges: no marker needed; a merge of the integration branch counts from the new fork.
fresh; echo 1 >> docs/a.md; git add -A; git commit -q -m "d1 [skip ci]"
git checkout -q -b side "$base"; echo 1 > docs/b.md; git add -A; git commit -q -m "d2 [skip ci]"
git checkout -q case
if git merge -q --no-ff -m "merge docs" side > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
result "merge of docs commits, no marker" pass "$got" "$tmp/out"
git merge --abort 2> /dev/null; git branch -q -D side
git checkout -q -b newer "$base"; echo 2 >> src/a.ts; git add -A; git commit -q --no-verify -m "code on staging"
git update-ref refs/remotes/origin/staging "$(git rev-parse HEAD)"
fresh; echo 1 >> docs/a.md; git add -A; git commit -q -m "d1 [skip ci]"
if git merge -q --no-ff -m "merge staging [skip ci]" origin/staging > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
result "merge of the integration branch into a docs branch, marker" pass "$got" "$tmp/out"
git merge --abort 2> /dev/null
git update-ref refs/remotes/origin/staging "$base"; git branch -q -D newer

# A reword in git rebase -i can remove a marker.
fresh; echo 1 >> docs/a.md; git add -A; git commit -q -m "d1 [skip ci]"
echo 1 >> src/a.ts; git add -A; git commit -q -m "c"
echo d1 > "$tmp/editmsg"
if GIT_EDITOR="$tmp/replace" GIT_SEQUENCE_EDITOR="sed -i.bak -e 1s/^pick/reword/" git rebase -q -i "$base" > "$tmp/out" 2>&1; then got=pass; else got=fail; fi
result "rebase -i reword removes a marker" pass "$got" "$tmp/out"
if git log --format=%B "$base..HEAD" | grep -q 'skip ci'; then got=marker; else got=clean; fi
result "rebase -i reword leaves no marker" clean "$got"
git rebase --abort 2> /dev/null

# More than 20 outside files.
fresh; i=1; while [ "$i" -le 25 ]; do echo a > "src/f$i.ts"; i=$((i + 1)); done; git add -A
check fail "25 code files, marker" -m "c [skip ci]"
out_has "refusal counts the files after the first 20" "and 5 more"

# An integration branch with no allowlist: no check.
fresh; git rm -q .ci-skip-paths; git commit -q --no-verify -m "drop allowlist"
noallow=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/staging "$noallow"
fresh "$noallow"; echo 1 >> src/a.ts; git add -A
check pass "integration branch with no allowlist, code and marker" -m "c [skip ci]"
git update-ref refs/remotes/origin/staging "$base"

# The integration branch: origin/main when origin/staging is absent.
git update-ref -d refs/remotes/origin/staging
git update-ref refs/remotes/origin/main "$base"
stage_code 1; git commit -q -m "c"
echo 2 >> docs/a.md; git add -A
check fail "origin/main base, docs commit after a code commit, marker" -m "d [skip ci]"
stage_docs 1; check pass "origin/main base, docs only, marker" -m "d [skip ci]"

# No integration branch: each marker is refused, and no marker is required.
git update-ref -d refs/remotes/origin/main
stage_docs 1; check fail "no integration branch, docs only, marker" -m "d [skip ci]"
out_has "refusal asks for git fetch" "git fetch origin"
stage_docs 1; check pass "no integration branch, docs only, no marker" -m "d"
stage_code 1; check pass "no integration branch, code only, no marker" -m "c"

echo
if [ "$failures" -eq 0 ]; then
  echo "all cases pass"
else
  echo "$failures case(s) failed"
  exit 1
fi
