# Architecture `rules.architecture`

- Today (2026-10-16), the kyaloonAI chat model is Kimi K2.6 on Cloudflare Workers AI. The chat tool loop runs in ChatDO, a Cloudflare Durable Object. Each user also has a UserDO. Peak use is about 1M tokens a day, from internal tests only (Rohan).

- Direction, not decided (Rohan, 2026-10-16, "a plan just in my mind"). Write no code, spec, or plan that assumes it, until Rohan says go. If the user is not Rohan, tell the user to get his go. The plan:

  - Each ChatDO might become an AgentDO, and the UserDO might orchestrate the agents of one user.

  - The agent work might move to the Mastra framework. Mastra deploys to Workers with `@mastra/deployer-cloudflare`. `CloudflareDOStorage` (`@mastra/cloudflare/do`) keeps threads, messages, and workflow state in a Durable Object. The Mastra docs do not say that the Mastra server runs as a Durable Object.

  - Cloudflare announced on 2026-10-09 that the Deno team joins it. Deno's `celld` is an open-source runtime for Durable Objects that you can host yourself. Each object is a cell with its own SQLite database, copied to object storage. An idle cell costs almost nothing. Cloudflare plans to merge code from `celld` into workerd. Deno says that Durable Objects suit agent harnesses.

  - Inferred: one Durable Object for each agent can later run outside Cloudflare. The Workers AI, AI Search, and AI Gateway bindings cannot. Outside Cloudflare, those calls need the REST APIs. The `celld` runtime does not support Workers AI or Vectorize.

- Deno gives its runtime bug and security fixes until about 2027-10, then stops its own work on it. Deno Deploy shuts down at about 2027-04. Check any Deno-based code that we run. The Kyaloon repos had none on 2026-10-16.

- These rules apply to all external text, such as pitches, emails to partners and investors, and site copy. Describe only the system that runs today, in plain words. Do not pitch the direction. Do not name Deno or `celld`, and use no jargon to look credible.
