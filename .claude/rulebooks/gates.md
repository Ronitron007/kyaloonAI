# Gates `rules.gates`

- Paid runs have an absolute gate. Show the exact prompt, the model, and the cost, then wait for a yes to that run. Urgency or "go for it" never removes the gate.

- A live-system change needs an explicit yes from Rohan, one change at a time. A migration, a flag, a deploy, the eval runner, and the eval rules are live-system changes. If the user is not Rohan, stop and tell the user to get his yes. Keep a ledger of each landed commit in your replies.

- On a RealDose branch that changes the eval runner, make no fix without a yes from Rohan.

- Never overwrite an expensive output, such as LLM output, eval results, or fixture captures. Put a timestamp or a version in the file name.

- When the user says stop, stop all agents at once. Then explain.

- Never hide a pre-existing issue, such as a broken dependency or a failing test. Do not fix it in the current session. Start an agent that reports its extent. Report it only if it is urgent. The fix goes to its own session.
