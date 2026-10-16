# kyaloonAI — CLAUDE.md

TypeScript Cloudflare Workers backend. Migration target of `supplement-chat-lambda` (Python AWS Lambda → CF Workers + DO + Workers AI). **This file is an INDEX, not the full spec.** Before writing any code, find your task below and READ the linked file(s) front-to-back.

## Task → required reading (MANDATORY)

| Area | File(s) |
|---|---|
| Anything architectural — what to build, where it lives, why | `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md` |
| Implementing the in-flight phase | `docs/superpowers/plans/2026-05-01-foundation.md` (Plan 1) |
| Looking ahead at upcoming phases | `docs/superpowers/plans/README.md` (5-plan index + briefs) |
| Drizzle schemas / migrations / DB code | `.agents/skills/drizzle/SKILL.md` (skill) + spec §5 |
| Durable Objects (constructor, hibernation, locking, WS) | spec §3, §6.2–6.4, plus DO discipline rules below |
| Wire protocol (WS frames, content blocks) | spec §6.3, §6.4, §6.5 |
| Direct native chat socket (`/v1/chat/ws`, Supabase token, resume controls, alarm scheduler) | `docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-design.md` + `docs/superpowers/plans/2026-10-04-direct-chat-ws-phase-1.md` |
| Shared contracts and schemas (node 06): `src/contracts/`, `pnpm contracts:check`, mirror sync | `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md` + `docs/superpowers/plans/2026-10-04-node-06-shared-contracts.md` |
| Tool-call ledger, receipts, ACKs, deadlines, leases and crash recovery (node 07) | `docs/superpowers/specs/2026-10-04-tool-loop-v2-design.md` + `docs/superpowers/plans/2026-10-04-node-07-tool-loop.md` + `docs/operations/node-07-tool-loop.md` |
| Tool loop, dispatch, ack-only fast path | spec §7 |
| LLM call shape, prompt caching, AI Gateway | spec §11 (observability) + §6.5 (translator) |
| RAG (AI Search × 2, ingest/query) | spec §8 |
| Chat sharing (`temp-` flow, KV index, cloneInto) | spec §9 |
| Throttle (per-user sliding-window) | spec §10 |
| Observability (correlationId, structured logs, AI Gateway metadata) | spec §11 |
| Debugger endpoint port | `docs/reference/debugger.html` (file to serve as-is) |
| Local dev / wrangler / deploy / CI | spec §13 |
| Shared agent rulebooks for kyaloonAI, kyaloon-app, RealDose (content, hook setup, size check) | `.claude/rulebooks/README.md` |
| Frontend wire-protocol contract / what clients expect | `/Users/rohanmalik/RealDose/web/` (Next.js app — `WorkerWebSocketChatStreamConsumer.ts` is the source of truth for inbound frames) |

## Project-wide invariants (NEVER violate)

1. **Spec is authoritative.** If a plan or brief contradicts the spec, the spec wins. Plan-vs-spec drift has already cost us once (see the `seq` column saga). When in doubt, re-read the spec.
2. **Never commit or PR to `main`.** Branch as `<name>/<descriptor>` (your own short name, per `rules.git_prs` in `.claude/rulebooks/git-prs.md`) from `origin/staging` and open PRs with `--base staging`. `main` takes only `staging` → `main` PRs, because a merge to `main` deploys production (Workers Builds, spec §13.2). Every feature / fix / chore gets a new branch.
3. **Never overwrite expensive outputs** (per global CLAUDE.md). LLM eval files, AI-generated assets, fixture captures — always timestamp / version, never silently replace.
4. **Drizzle: `db.select()` builder ONLY.** Never `db.query.*` relational API (skill rule). One-to-many = two queries, not `with:`.
5. **Strict TS, no escapes.** `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any`. `pnpm typecheck` must pass before any commit.
6. **DO discipline:** constructor runs every wake from hibernation — keep it cheap and idempotent (use `blockConcurrencyWhile` for migration setup only). Never wrap LLM streaming or external fetch in `blockConcurrencyWhile`. ChatDO turn execution is scheduled through persisted SQLite `turn_runs` rows plus DO alarms, not instance-var queues or `ctx.waitUntil`. WS upgrade uses `ctx.acceptWebSocket(server)` (NOT `server.accept`) for hibernation. Per-WS context via `ws.serializeAttachment({user_id, chat_id})`. No instance-var caches; reload from SQLite each handler.
7. **Two auth models, never mixed.** The legacy `/chat*` routes are trust-proxy: the Worker reads `user_id` from the query and checks `x-kyaloon-proxy-secret` = `PROXY_SHARED_SECRET`. `/rag/*` needs `Bearer RAG_ADMIN_TOKEN`. The direct native route `GET /v1/chat/ws` (spec 1) verifies the Supabase access token itself, takes identity only from it, and refuses `user_id` and the proxy secret. Never let one credential stand in for the other. Never add a non-public route outside these gates (spec §6.1).
8. **Never `--legacy-peer-deps`.** Resolve conflicts directly.
9. **When delegating to subagents, include ALL relevant instructions.** Subagents don't inherit conversation context. Spawn prompts in the conversation log are designed to be self-contained for this reason.

## Stack (one-liner)

TypeScript Workers + Durable Objects (SQLite-backed) · Drizzle ORM (`drizzle-orm/durable-sqlite`) · Hono router · Workers AI (`@cf/moonshotai/kimi-k2.6`) behind AI Gateway · AI Search × 2 (replaces Bedrock KB) · R2 source bucket · KV for `chat_id → owner` index · Vitest with `@cloudflare/vitest-pool-workers` · Wrangler · pnpm.

## Quick commands

```bash
# Local dev — fully-local (`wrangler dev --local`); AI binding non-functional locally.
# For real Workers AI calls in dev, deploy or run `wrangler dev --remote` (needs `wrangler login`).
pnpm dev

# Tests + typecheck (run BOTH before any commit)
pnpm test
pnpm typecheck

# Regenerate types after wrangler.jsonc change
pnpm types

# Drizzle schema → migration SQL
pnpm db:generate
# (then manually rename to NNNN_initial.sql, fix meta/_journal.json tag,
#  and inline the SQL contents into src/database/migrations-list.ts)

# Deploy
pnpm wrangler deploy --env staging
pnpm wrangler deploy --env production
```

Per-task recipes (deploy flows, environment provisioning, etc) live in the spec's §13.

## How a chat request flows (TL;DR)

```
client ──wss──► Worker (src/index.ts, hono router)
                 │
                 │  /chat?chat_id=X&user_id=Y, Upgrade: websocket
                 │
                 ▼
            ChatDO.fetch (per-chat, idFromName(chat_id))
                 │  ctx.acceptWebSocket(server)
                 │  ws.serializeAttachment({user_id, chat_id})
                 │  side-effect-free connect (chat created on first user_msg)
                 │
            (frames flow client ↔ ChatDO directly via CF edge)
                 │
                 ▼
            ChatDO.webSocketMessage (per inbound frame)
                 │  parse + validate frame
                 │  persist user_msg to SQLite (seq = MAX+1)
                 │
                 ▼
            ChatDO.runTurn (Plan 3+)
                 │  translator: Anthropic blocks → OpenAI shape
                 │  env.AI.run('@cf/moonshotai/kimi-k2.6', ..., {gateway:{id, metadata}})
                 │  stream tokens → WS delta frames
                 │  dispatch tool_uses:
                 │    - local SQL (chat_state)
                 │    - UserDO RPC (profile)
                 │    - env.AI.autorag().search() (RAG)
                 │    - emit on WS, await tool_result (frontend tools)
                 │  loop until no tool_uses or 5-iter cap
                 │  persist final assistant turn
                 │  emit turn_end
```

UserDO (per-user, idFromName(user_id)) holds profile, chat index, throttle. Called by ChatDO via RPC for cross-chat data.

## Branch flow

- `staging` — integration branch. Every PR targets it. Workers Builds deploys it to `kyaloon-ai-staging`.
- `main` — production. Takes only `staging` → `main` PRs. Workers Builds deploys it to `kyaloon-ai`.
- `<name>/<descriptor>` — cut from `origin/staging`. Workers Builds uploads a preview version only (not live).

## Linear

[Cloudflare Migration project](https://linear.app/kyaloon/project/cloudflare-migration-58eb6f1a598b) — 13 phase issues (KYA-69, KYA-70, KYA-71, KYA-72, KYA-73, KYA-74, KYA-75, KYA-76, KYA-77, KYA-78, KYA-79, KYA-80, KYA-81) + 2 follow-ups (KYA-82, KYA-83 from Plan 1 review).

## How to edit this file

CLAUDE.md is the ROUTING INDEX. Treat it as a README for the spec/plans/skills, not a place to accumulate domain knowledge. Rules:

1. **Do NOT put domain content here.** If you find yourself writing more than 2–3 sentences on a topic, stop. That belongs in `docs/superpowers/specs/...md` (architecture / "what") or `docs/superpowers/plans/...md` (sequencing / "how to build").
2. **Every row in the routing table points to a real file.** If a task spans two, list both with `+`. No "see related docs."
3. **Project-wide invariants stay here** — they're cross-cutting and every contributor needs to see them every time. New invariants: add. Removed: delete.
4. **Quick commands stay here** — but only universal ones. Phase-specific commands belong in the relevant plan.
5. **Keep under ~150 lines.** If it grows past that, something drifted back to being domain content. Split it out.
6. **TL;DR diagram** stays here for new contributors. Update as the architecture lands (e.g., after Plan 3 the LLM section is no longer aspirational).
7. **When deleting or renaming a doc**, update the routing table in the same commit. Broken links are worse than missing docs.
