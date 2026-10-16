#!/bin/sh
# User-level SessionStart and SubagentStart hook. In a Kyaloon repo
# (kyaloonAI, kyaloon-app, RealDose) it prints the rulebooks beside this
# script as hook JSON. Elsewhere it prints nothing.
#
#   session-start.sh          hook mode: reads the hook JSON on stdin
#   session-start.sh --check  exits 1 if the rulebooks exceed the hook cap

# Byte mode, so no input can break tr, awk, or wc. A byte count is never
# below the character count that Claude Code measures.
export LC_ALL=C

dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P) || exit 1

# Claude Code caps hook context at 10,000 characters. Past the cap it keeps
# only a 2,000-character preview, so the end of the rulebooks never arrives.
cap=10000

topics() {
  for f in "$dir"/*.md; do
    [ -f "$f" ] && [ "$(basename -- "$f")" != README.md ] && printf '%s\n' "$f"
  done
}

rulebooks() {
  cat <<'HEADER'
# Kyaloon rulebooks

These rules apply to each agent session in kyaloonAI, kyaloon-app, and RealDose. "The user" is the person who runs the session. Source: kyaloonAI `.claude/rulebooks/`, changed by PR to `staging`.
HEADER
  topics | while IFS= read -r f; do
    printf '\n'
    # Drop invalid UTF-8 (the UTF-16 round trip also drops code points past
    # U+10FFFF), control characters that JSON would need escaped, and blank lines.
    iconv -c -f UTF-8 -t UTF-16LE < "$f" | iconv -c -f UTF-16LE -t UTF-8 | tr -d '\000-\010\013-\037\177' | grep -v '^[[:space:]]*$'
  done
  printf '\nrulebooks-end\n'
}

no_topics() {
  [ -z "$(topics)" ] || return 1
  echo "session-start.sh: no rulebooks in $dir" >&2
}

if [ "${1-}" = --check ]; then
  no_topics && exit 1
  n=$(rulebooks | wc -m | tr -d ' ')
  echo "rulebooks: $(topics | wc -l | tr -d ' ') files, $n of $cap characters"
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
no_topics && exit 1

rulebooks | awk -v event="$event" '
  {
    gsub(/\\/, "&&"); gsub(/"/, "\\\""); gsub(/\t/, "\\t")
    body = body $0 "\\n"
  }
  END {
    printf "{\"hookSpecificOutput\":{\"hookEventName\":\"%s\",\"additionalContext\":\"%s\"}}\n", event, body
  }'
