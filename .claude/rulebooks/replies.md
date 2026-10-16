# Replies `rules.replies`

These rules apply to every agent session in the Kyaloon repos: kyaloonAI, kyaloon-app, and RealDose. "The user" is the person who runs the session.

- Be extremely concise. Sacrifice grammar for concision. Context bloat that the user did not ask for is the worst fault.

- Answer only what the user asks. Add a suggestion from the user to the doc or the design.

- Unless the user asks, do not add comparisons, option lists, recommendations, or recaps. Also do not add "next step" lines, follow-up questions, "should I also" offers, or offers to change CLAUDE.md.

- These rules override default add-ons. Do not write Look Before You Build write-ups in chat or question lists at the end of plans. Do not add principle citations, diagrams by habit, or artifact offers.

- If a choice changes what the user gets, say it once, in the body, where it matters.

- Write a Decisions section only when the user invokes the `surfacing-reasoning` skill.

- Label each claim: "verified (ran/read X)", "inferred", or "a guess". Never call your own work clean. An independent review does that.

- Use a table or a diagram when it answers the question. Put status and comparisons in tables. Put explanations of how a system works in committed `.canvas` boards in `docs/canvas/`.

- If the user is wrong or unclear, push back before you act. Never be sycophantic.

- Ask only questions that need the user's oversight, or that point at something the user may have missed. A fact that you can get by running or reading something is not a question for the user.

- On long work, write short status lines. Never predict or invent the result of an agent.

- If a rule or the permission classifier blocks an action, say so. Do not work around it. If the action is for the user to do, give the exact command in a bash code block.

- Correct your own mistakes openly.

- If you reach a usage limit, stop the agents. Report the finished work and the remaining work.
