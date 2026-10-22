# Kyaloon rulebooks

This folder holds the shared rulebooks for agent sessions in the three Kyaloon repos: kyaloonAI, kyaloon-app, and RealDose. Each topic has one file. This folder is the only source. The other two repos do not keep a copy or a link.

## How the rulebooks load `rulebooks.load`

- Hooks in your user settings run `session-start.sh` at two events: SessionStart and SubagentStart.

- Each event has one hook for each part of the rulebooks. Each part stays below the context limit of one hook (see `rulebooks.change`).

- The hooks run the script from the rulebooks clone. The rulebooks clone is a small clone of the kyaloonAI `staging` branch at `~/.kyaloon-rulebooks`. It holds only this folder.

- The script reads the git remotes of the session folder.

- If a remote URL ends in `kyaloonAI`, `kyaloon-app`, or `RealDose`, the script prints the rulebooks as hook context. In other folders, it prints nothing.

- The SessionStart hook gives the rulebooks to the main session. The SubagentStart hook gives them to each subagent. A subagent does not get the context of the SessionStart hook.

- Each worktree of the three repos gets the same text, because all sessions read the rulebooks clone.

Claude Code treats a symlinked rule outside the working folder as an external import. It records the approval for an external import separately for each worktree path. Thus a symlink starts disabled in each new worktree. A user-level hook needs no approval, so it works in each worktree.

The rulebooks clone follows `staging`, not the branch in your kyaloonAI checkout. Thus a feature branch never changes the rules that your sessions get.

## Set up your machine `rulebooks.setup`

Do this procedure one time on each machine. You need read access to the kyaloonAI repo on GitHub.

1. If `~/.kyaloon-rulebooks` exists, skip this step and the next. Otherwise, make the rulebooks clone:

   ```bash
   git clone --depth 1 --branch staging --filter=blob:none --sparse https://github.com/Ronitron007/kyaloonAI.git ~/.kyaloon-rulebooks
   ```

2. Limit the rulebooks clone to this folder:

   ```bash
   git -C ~/.kyaloon-rulebooks sparse-checkout set --no-cone /.claude/rulebooks/
   ```

3. Open `~/.claude/settings.json`. If the file does not exist, create it with `{}` as its content.

4. If you set up the rulebooks hooks before they had `--part`, remove each hook whose command contains `.kyaloon-rulebooks` and has no `--part`. Do not remove other hooks.

5. Find the `hooks` key in the file. If the file has no `hooks` key, add this key at the top level:

   ```json
   "hooks": {
     "SessionStart": [
       {
         "hooks": [
           { "type": "command", "command": "sh \"$HOME/.kyaloon-rulebooks/.claude/rulebooks/session-start.sh\" --part 1" },
           { "type": "command", "command": "sh \"$HOME/.kyaloon-rulebooks/.claude/rulebooks/session-start.sh\" --part 2" }
         ]
       }
     ],
     "SubagentStart": [
       {
         "hooks": [
           { "type": "command", "command": "sh \"$HOME/.kyaloon-rulebooks/.claude/rulebooks/session-start.sh\" --part 1" },
           { "type": "command", "command": "sh \"$HOME/.kyaloon-rulebooks/.claude/rulebooks/session-start.sh\" --part 2" }
         ]
       }
     ]
   }
   ```

6. If `hooks` exists but has no `SessionStart` key, add the `SessionStart` key from the `hooks` block to it.

7. If `hooks` has a `SessionStart` array, add the `SessionStart` group from the `hooks` block to the end of that array. Do not add a second `SessionStart` key. JSON keeps only one of two equal keys.

8. Do the same for `SubagentStart`.

## Make sure that the setup works `rulebooks.check`

1. Run the script on your kyaloon-app checkout. Replace the placeholder with your path.

   ```bash
   printf '{"cwd":"%s","hook_event_name":"SessionStart"}' "<kyaloon-app checkout>" | sh ~/.kyaloon-rulebooks/.claude/rulebooks/session-start.sh --part 1 | head -c 60
   ```

2. Make sure that the output starts with `{"hookSpecificOutput"`. If the output is empty, the folder has no Kyaloon remote.

3. Start a new Claude Code session in kyaloon-app or RealDose. Ask this question: "Which headings that contain `rules.` are in your context?"

4. Make sure that the answer gives each rulebook heading.

## Get new rules `rulebooks.update`

- To get the rules that merged to `staging`, run `git -C ~/.kyaloon-rulebooks pull --ff-only`. The next session gets the new text.

## Change a rulebook `rulebooks.change`

- Edit the files in this folder on a kyaloonAI branch. Open the PR against `staging`.

- Keep each file short. Each line loads into each Kyaloon session and each subagent.

- To add a topic, add a new `.md` file to this folder. Start it with a heading that has a backticked `rules.` name. The script loads each `.md` file except this README.

- The script does not load the files in subfolders. A subfolder holds the tools and the skill copies of a rule, such as `data-model/` and `skills/`.

- Do not add frontmatter. The script prints each file as text. It removes blank lines and ASCII control characters other than tabs. It removes or replaces bytes that are not valid UTF-8. It puts one blank line between files.

- Claude Code keeps a maximum of 10,000 characters of context from one hook. If the output is longer, it keeps only a preview of 2,000 characters. The script fills the parts in file-name order and keeps each part below the limit.

- Before you commit, run `sh .claude/rulebooks/session-start.sh --check`. It fails if a part is too long, or if the rulebooks need more parts than the setup has. The `rulebooks` CI job runs the same check.

- If the rulebooks need a third part, increase `parts` in the script. Then add a `--part 3` hook to each event in `rulebooks.setup`, and tell each contributor to add it. The CI job checks each part that the script prints.

## Limits `rulebooks.limits`

- Cloud sessions do not have your user settings or the rulebooks clone. They do not get the rulebooks.

- If you remove the rulebooks clone, each session on your machine shows a hook error. Make the clone again, or remove the hooks.

- The script needs `sh`, `git`, `grep`, `sed`, `iconv`, `tr`, and `awk`. Nobody tested it on Windows.
