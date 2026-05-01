# kyaloonAI

Cloudflare Workers backend. Migration of `supplement-chat-lambda` (Python AWS Lambda → TS Workers + DO).

Live spec: `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md`.

## Stack
- TypeScript Workers + Durable Objects (SQLite-backed)
- Drizzle ORM (`drizzle-orm/durable-sqlite`) — schemas in `src/database/schemas/`
- Workers AI (`@cf/moonshotai/kimi-k2.6`) behind AI Gateway
- AI Search ×2 (`facts`, `safety`) for RAG; R2 source bucket
- Wrangler for dev/deploy

## TypeScript
- Strict mode, no implicit any. `wrangler types` after every binding change.
- `npx tsc --noEmit` before considering a task complete.

## Drizzle conventions (from skills/drizzle)
- Tables: plural snake_case (`messages`, `user_chats`).
- Columns: snake_case.
- **Always `db.select()` builder. Never `db.query.*` relational API.**
- Type inference: `typeof t.$inferInsert` / `typeof t.$inferSelect`.
- One-to-many = two queries, not `with:`.

## DO discipline
- Constructor runs every wake (post-hibernation). Schema migrations idempotent and cheap.
- Wrap LLM tool loop in `ctx.blockConcurrencyWhile` (external `fetch` breaks input gates).
- WS upgrade path uses `ctx.acceptWebSocket(server)` — not `server.accept()`.
- Per-WS context via `ws.serializeAttachment({user_id, chat_id})`. JSON-only, small.
- No instance-var caches; reload from SQLite each handler.

## Git
- Branches prefixed `rohan/`. New branch per feature/fix/chore.
- Never commit directly to main.
- Never commit secrets — use `wrangler secret put` or Secrets Store binding.

## Debugging
- Address obvious cause first. No roundabout diagnostic logging.
- Per-session correlation via `correlationId = chat_id` on every log line.

## Dependencies
- Never `--legacy-peer-deps`. Resolve conflicts directly.

## Pre-existing issues
- Fix first, don't work around. Applies to deps, types, lints, configs.
