# Kyaloon rulebooks

This folder holds the shared rulebooks for agent sessions in the three Kyaloon repos: kyaloonAI, kyaloon-app, and RealDose. Each topic has one file. This folder is the only source. The other two repos do not keep a copy or a link.

## How the rulebooks load `rulebooks.load`

- Two hooks in your user settings run `session-start.sh`: a SessionStart hook and a SubagentStart hook.

- The script reads the git remotes of the session folder.

- If a remote URL ends in `kyaloonAI`, `kyaloon-app`, or `RealDose`, the script prints the rulebooks as hook context. In other folders, it prints nothing.

- The SessionStart hook gives the rulebooks to the main session. The SubagentStart hook gives them to each subagent. A subagent does not get the context of the SessionStart hook.

- The script reads the rulebooks from your kyaloonAI checkout. Thus each worktree of the three repos gets the same text.

Claude Code treats a symlinked rule outside the working folder as an external import. It records the approval for an external import separately for each worktree path. Thus a symlink starts disabled in each new worktree. A user-level hook needs no approval, so it works in each worktree.

## Set up your machine `rulebooks.setup`

Do this procedure one time on each machine.

1. Clone kyaloonAI, if you do not have a clone. Keep its main checkout on `staging`.

2. In your kyaloonAI main checkout, run this command. It prints the full path of the script.

   ```bash
   echo "$PWD/.claude/rulebooks/session-start.sh"
   ```

3. Open `~/.claude/settings.json`. If the file does not exist, create it with `{}` as its content.

4. Add the two hooks below. Replace `<script path>` with the path that the command printed.

   ```json
   {
     "hooks": {
       "SessionStart": [
         { "hooks": [{ "type": "command", "command": "<script path>" }] }
       ],
       "SubagentStart": [
         { "hooks": [{ "type": "command", "command": "<script path>" }] }
       ]
     }
   }
   ```

5. If the file has a `hooks` key already, add the two events to it. Do not remove the hooks that are there.

## Make sure that the setup works `rulebooks.check`

1. Run the script on your kyaloon-app checkout. Replace the two placeholders with your paths.

   ```bash
   printf '{"cwd":"%s","hook_event_name":"SessionStart"}' "<kyaloon-app checkout>" | "<script path>" | head -c 60
   ```

2. Make sure that the output starts with `{"hookSpecificOutput"`. If the output is empty, the folder has no Kyaloon remote.

3. Start a new Claude Code session in kyaloon-app or RealDose. Ask this question: "Which headings that contain `rules.` are in your context?"

4. Make sure that the answer gives the eight rulebook headings.

## Change a rulebook `rulebooks.change`

- Edit the files in this folder on a kyaloonAI branch. Open the PR against `staging`.

- Keep each file short. Each line loads into each Kyaloon session and each subagent.

- To add a topic, add a new `.md` file to this folder. The script loads each `.md` file except this README.

- Do not add frontmatter. The script prints each file as it is.

- Claude Code keeps a maximum of 10,000 characters of context from one hook. If the output is longer, it keeps only a preview of 2,000 characters. Before you commit, run `sh .claude/rulebooks/session-start.sh --check`. The `rulebooks` CI job runs the same check.

- To update your machine, pull `staging` in your kyaloonAI main checkout. The next session gets the new text.

## Limits `rulebooks.limits`

- Cloud sessions do not have your user settings or your kyaloonAI checkout. They do not get the rulebooks.

- The script needs `sh`, `git`, `grep`, `sed`, and `awk`. Nobody tested it on Windows.
