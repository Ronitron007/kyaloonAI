# Plans

Migration of `supplement-chat-lambda` (Python AWS Lambda) to TypeScript Cloudflare Workers + Durable Objects. Sequenced into 5 plans, executed serially. Each "brief" gets promoted to a full plan after the prior plan's PR merges.

| Plan | File | Status | Tickets | Outcome |
|---|---|---|---|---|
| 1: Foundation | `2026-05-01-foundation.md` | **Full plan** (in flight) | [KYA-72](https://linear.app/kyaloon/issue/KYA-72), [KYA-73](https://linear.app/kyaloon/issue/KYA-73), [KYA-69](https://linear.app/kyaloon/issue/KYA-69) | scaffold + Drizzle schemas + migration runner + auth + HTTP routing + WS upgrade scaffold |
| 2: Data layer | `2026-05-02-data-layer-brief.md` | Brief | [KYA-70](https://linear.app/kyaloon/issue/KYA-70), [KYA-74](https://linear.app/kyaloon/issue/KYA-74), [KYA-82](https://linear.app/kyaloon/issue/KYA-82), [KYA-83](https://linear.app/kyaloon/issue/KYA-83) | echo-chat persists, two windows resume independently, throttle works |
| 3: LLM layer | `2026-05-02-llm-layer-brief.md` | Brief | [KYA-75](https://linear.app/kyaloon/issue/KYA-75), [KYA-76](https://linear.app/kyaloon/issue/KYA-76), [KYA-77](https://linear.app/kyaloon/issue/KYA-77) | streaming Kimi K2.6 with internal tools + frontend tool emit/wait |
| 4: Features | `2026-05-02-features-brief.md` | Brief | [KYA-71](https://linear.app/kyaloon/issue/KYA-71), [KYA-78](https://linear.app/kyaloon/issue/KYA-78), [KYA-79](https://linear.app/kyaloon/issue/KYA-79), [KYA-80](https://linear.app/kyaloon/issue/KYA-80) | RAG + chat sharing + observability + debugger — feature parity |
| 5: Cutover | `2026-05-02-cutover-brief.md` | Brief | [KYA-81](https://linear.app/kyaloon/issue/KYA-81) | flip prod traffic, decommission Lambda |

## Why JIT plan writing?

Each plan above the in-flight one is a brief. We only promote a brief to a full plan after the prior plan's PR merges, so the new plan incorporates whatever we learned (platform quirks, drift between spec and reality, etc). Plan 1 alone surfaced 5 such things — workers-types redundancy, vitest-pool-workers API change, `?raw` SQL import unreliability, the `seq`/`messages_seq_idx` redundancy, and the migrate-test reframe needed once the constructor pre-applied.

## Brief vs full plan

A **brief** is a shape/scope doc — goals, deliverables-by-ticket, cross-cutting concerns, open questions, promotion criteria. ~150–300 lines. Sufficient to know what's coming and to write tickets, NOT executable by an agent.

A **full plan** is the executable artifact — TDD-shaped tasks with bite-sized steps, exact file paths, complete code blocks, and verification commands. ~1000+ lines. An agent reads it and runs it.

## Source-of-truth for the design

`../specs/2026-05-01-cloudflare-migration-design.md` — the spec is authoritative. If a plan or brief contradicts the spec, the spec wins (this has happened — see the `seq` saga in Plan 1's history).
