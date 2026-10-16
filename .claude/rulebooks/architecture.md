# Architecture `rules.architecture`

- Today, the model is Kimi K2.6 on Cloudflare Workers AI. The chat tool loop runs in ChatDO, a Cloudflare Durable Object. Each user also has a UserDO. Peak use is about 1M tokens a day, from internal tests only.

- Direction, not decided (Rohan, 2026-10-16, "a plan just in my mind"). Do not build on it without a go from Rohan:

  - Each ChatDO becomes an AgentDO.

  - The UserDO becomes the orchestrator over the agents of one user.

  - The agent work moves to the Mastra framework.

- Mastra facts, from the mastra.ai docs. It deploys to Workers with `@mastra/deployer-cloudflare`. `CloudflareDOStorage` (`@mastra/cloudflare/do`) keeps threads, messages, and workflow state in a Durable Object. The docs do not say that the Mastra server itself runs as a Durable Object.

- Cloudflare announced on 2026-10-09 that the Deno team joins Cloudflare. Deno's `celld` is an open-source runtime for the Durable Objects model that you can host yourself. Each object is a cell with its own SQLite database, copied to object storage. An idle cell costs almost nothing. Cloudflare will merge `celld` into workerd. Deno says that Durable Objects suit agent harnesses.

- What this means for us (inferred). A design with one Durable Object for each agent can later run outside Cloudflare.

- The Deno runtime gets bug and security fixes for one year, and then its development stops. Deno Deploy shuts down after six months. Check each Deno-based code path that we run, such as Supabase Edge Functions (inferred).

- External text, such as pitches and emails to partners and investors, does not name Deno or `celld`. It uses no jargon to look credible. Describe the design in plain words.
