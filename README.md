# kyaloonAI

Cloudflare Workers backend. **Migration target** of `supplement-chat-lambda` (Python AWS Lambda).

## Read first

| File | Purpose |
|---|---|
| `CLAUDE.md` | Project conventions: stack, TS strict, Drizzle rules, DO discipline, git rules |
| `docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md` | Full design spec (architecture, schemas, wire protocol, RAG, sharing, observability, migration plan) |
| `docs/superpowers/plans/2026-05-01-foundation.md` | Step-by-step implementation plan for phases 1–3 |
| `docs/reference/lambda-frontend-integration.md` | Current Lambda's wire-protocol contract (the thing being migrated) |
| `docs/reference/debugger.html` | Current Lambda's debug page — port target for Phase 12 |

## Linear

[Cloudflare Migration project](https://linear.app/kyaloon/project/cloudflare-migration-58eb6f1a598b) — 13 phase issues KYA-69 through KYA-81.

## Status

Not yet implemented. See plan + spec.
