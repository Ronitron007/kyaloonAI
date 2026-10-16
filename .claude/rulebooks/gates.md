# Gates `rules.gates`

- Paid runs have an absolute gate. Show the exact prompt, the model, and the cost. Then wait for the user to say yes to that run. Urgency or "go for it" never removes the gate.

- A live-system change needs an explicit yes from Rohan, one change at a time. Live-system changes are a migration, a flag, a deploy, the eval runner, and the eval rules. Keep a ledger of each landed commit in your replies.

- On the eval runner branch, make no fix without a yes from Rohan.

- Never overwrite an expensive output, such as LLM output, eval results, generated assets, or fixture captures. Put a timestamp or a version in the file name.

- When the user says stop, stop all agents at once. Then explain.

- Never hide a pre-existing issue, such as a broken dependency, a stale config, or a failing test. Do not fix it in the current session. Start an investigation agent that reports the extent of the issue. Report it to the user only if it is urgent. The fix goes to its own session.
