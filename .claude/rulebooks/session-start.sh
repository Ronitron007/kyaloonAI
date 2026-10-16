#!/bin/sh
# User-level SessionStart and SubagentStart hook. In a Kyaloon repo
# (kyaloonAI, kyaloon-app, RealDose) it prints the rulebooks beside this
# script as hook JSON. Elsewhere it prints nothing.
#
#   session-start.sh          hook mode: reads the hook JSON on stdin
#   session-start.sh --check  exits 1 if the rulebooks exceed the hook cap

dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P) || exit 0

# Claude Code caps hook context at 10,000 characters. Past the cap it keeps
# only a 2,000-character preview, so the end of the rulebooks never arrives.
cap=10000

rulebooks() {
  printf '# Kyaloon rulebooks\n\n'
  printf 'Source: %s. Edit the rulebooks there, never a copy.\n' "$dir"
  for f in "$dir"/*.md; do
    [ "$(basename -- "$f")" = README.md ] && continue
    printf '\n'
    grep -v '^[[:space:]]*$' "$f"
  done
  printf '\nrulebooks-end\n'
}

if [ "${1-}" = --check ]; then
  n=$(rulebooks | wc -m | tr -d ' ')
  echo "rulebooks: $n of $cap characters"
  [ "$n" -le "$cap" ]
  exit
fi

input=$(cat)
event=$(printf '%s' "$input" | sed -n 's/.*"hook_event_name"[[:space:]]*:[[:space:]]*"\([A-Za-z]*\)".*/\1/p' | head -n 1)
cwd=$(printf '%s' "$input" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
[ -n "$event" ] || event=SessionStart
[ -d "$cwd" ] || cwd=$PWD

git -C "$cwd" remote -v 2>/dev/null |
  grep -Eiq '[/:](kyaloonAI|kyaloon-app|RealDose)(\.git)?/?[[:space:]]' || exit 0

rulebooks | awk -v event="$event" '
  {
    gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); gsub(/\r/, "")
    body = body $0 "\\n"
  }
  END {
    printf "{\"hookSpecificOutput\":{\"hookEventName\":\"%s\",\"additionalContext\":\"%s\"}}\n", event, body
  }'
