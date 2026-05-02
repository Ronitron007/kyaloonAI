# Plan 5 — Cutover (Brief)

> **STATUS: BRIEF** — promote to full plan once Plan 4 PR merges and the staging soak begins. Format: see `2026-05-01-foundation.md`.

**Goal:** Flip production traffic from the Lambda to the new Cloudflare Worker. Hard cutover by environment (no flag-based traffic split — per user direction). Reversible within 5 minutes if anything goes wrong.

**Spec sections:** §13 (deployment), §14.13 (cutover plan).

**Tickets in this plan:**
- [KYA-81](https://linear.app/kyaloon/issue/KYA-81) — Phase 13: Production cutover

**Depends on:** Plans 1–4 all merged + staging soak complete (≥1 week). Branch: not really applicable — this is operational, not code.

---

## Deliverables

### Pre-cutover checklist (gate the cutover behind these)

- [ ] All earlier phases (KYA-69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 82, 83) marked Done in Linear.
- [ ] Staging Worker deployed (`wrangler deploy --env staging`) and soak-tested for ≥1 week.
- [ ] Frontend WS client implemented against new wire protocol (proxy team) and pointed at staging.
- [ ] AI Gateway p99 latency parity vs Bedrock — verified via dashboard comparison.
- [ ] Cache-hit-rate parity acceptable (Workers AI Kimi auto-prefix-cache vs Bedrock CachePoint markers — see open questions in spec §15).
- [ ] Workers Logs dashboards green for the soak period (no spike in errors, no runaway p99).
- [ ] DO storage usage trending normally (no leaks).
- [ ] Throttle behavior verified — staging traffic hit per-user limits and got 429 cleanly.
- [ ] Sharing flow (`temp-` chats) tested end-to-end on staging.
- [ ] Debugger endpoint serves correctly on staging.
- [ ] DNS / proxy switch fully documented and rehearsed (someone should have done a "dry run" cutover on staging).
- [ ] Rollback path documented and timed (target: <5 min from "decide to roll back" to "traffic back on Lambda").
- [ ] On-call rotation set up for the 1h post-cutover window + 1 week stabilization.

### Cutover execution (the actual flip)

1. **Final pre-flight:**
   - `pnpm test && pnpm typecheck` on `main` branch — green.
   - `git log` on `main` matches what's deployed to staging.
   - One last dashboard check of staging.
2. **Promote staging build to production:**
   - `wrangler deploy --env production`.
   - Verify: `curl https://<prod-worker-url>/` returns expected response.
3. **Proxy/frontend cutover:**
   - Proxy team flips its backend target from the Lambda Function URL to the new Cloudflare Worker URL.
   - For HTTP control endpoints: just change the upstream URL.
   - For WS: client code must already be using the new WS wire protocol on the new endpoint.
4. **Active monitor — 1 hour:**
   - Watch Workers Logs dashboard (error rate, p99 latency, request volume).
   - Watch AI Gateway logs (LLM call success rate, latency, cache hit rate).
   - Sample real chats to confirm streaming works.
   - Check DO storage growth rate — should match staging projections.
5. **Decision point at +1h:**
   - Green → continue, plan to decommission Lambda after 1 week clean.
   - Red → rollback (proxy flips back to Lambda; investigate; reschedule).

### Post-cutover

- **Day 1–7:** monitor daily. Capture any issue reports. Workers Logs queryable by `correlationId = chat_id` (per Plan 4).
- **Day 7+:** if clean, decommission the Lambda (`aws lambda delete-function ...`), retire CodePipeline, archive the `supplement-chat-lambda` repo (rename to `supplement-chat-lambda-archived` or similar).
- **Open follow-ups:** anything noted during the soak that's not blocking but worth filing as backlog tickets in the Cloudflare Migration Linear project.

---

## Cross-cutting concerns

- **No code changes in this plan** — this is operational. The Worker code is already shipped via Plan 4's PRs. Plan 5 is the human/process work of flipping switches.
- **Reversibility is the design constraint** — any cutover that can't roll back in ≤5 min is too risky. The whole architecture is set up to support this: proxy is the single switch point; both backends can run in parallel until we decommission.
- **No DynamoDB data migration** (per the original spec decision — pre-launch greenfield). Existing dev/test chats in DDB are abandoned. If that changes (e.g., if there's any prod data we discover late), this is a much bigger plan — flag it immediately.

---

## Open questions / risks

1. **What's the actual proxy switch mechanism?** — DNS, env var, config push, manual code edit? Determines rollback time. Whoever owns the proxy has the answer.
2. **Are there any external integrations besides the proxy?** — webhook recipients, third-party logs, monitoring tools that point at the Lambda URL? Need to enumerate before cutover.
3. **CodePipeline → CF deploy CI hand-off** — does the proxy team's CI pipeline change too? Or is that already configured?
4. **AWS resource cleanup** — Lambda is just one piece. CodePipeline, CodeBuild, IAM roles, S3 deploy artifacts bucket, CloudWatch log groups. Make a checklist of what to delete and when.
5. **Soak duration** — spec says ≥1 week. If real traffic on staging is low (because frontend hasn't been pointed at it yet), the soak is mostly synthetic. Consider 2 weeks if confidence is low.
6. **Time of cutover** — pick a low-traffic window. Probably late evening IST given the user base.

---

## Out of scope for Plan 5

- Any new feature work.
- Performance optimizations.
- Schema changes (would invalidate the soak).
- Frontend changes beyond pointing at the new Worker URL.

---

## Promotion criteria

- Plan 4 PR merged.
- Staging Worker deployed.
- Soak window scheduled (calendar invite to all stakeholders).
- Pre-cutover checklist circulated and acknowledged by proxy team.
- Rollback procedure rehearsed at least once on staging.
