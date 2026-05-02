# Tracker

<!-- Schema: - [scope] type: title | key:value key:value -->
<!-- Metadata: started:<date>, done:<date>, blocked:<reason>, pr:#<num>, ref:<file>, dropped:<date>, see:<linear-id> -->
<!-- Use plain bullets for small/local items. Phase-sized work lives in Linear (KYA-XX). Don't duplicate Linear here. -->
<!-- T<id> notation reserved for tracker-owned work items that AREN'T Linear-tracked. -->

## Active
<!-- moved here when work starts; include started:<date> -->
<!-- (currently empty — active work is in Linear; see project: https://linear.app/kyaloon/project/cloudflare-migration-58eb6f1a598b) -->

## Backlog

### P0
<!-- Things blocking or about-to-block phase work. Should be rare here — most P0s become Linear tickets. -->

### P1
<!-- Real follow-ups that don't fit a Linear phase ticket but matter. -->
- [docs] note: when Plan 3 ships, update CLAUDE.md TL;DR — `ChatDO.runTurn` block stops being aspirational, becomes the live data flow

### P2
<!-- Optimizations / nice-to-haves. Pick up between phases or whenever there's slack. -->
- [opt] perf: alarm-on-first-event optimization for UserDO daily prune — currently every UserDO pays 1 alarm/day even when `throttle_events` is empty. Lazier pattern: set alarm on first INSERT into throttle_events; cancel/no-op on alarm if table is empty. Cost saved is tiny per-DO but compounds at scale (thousands of idle UserDOs paying for empty prunes). Revisit when DO compute cost shows up in observability.
- [opt] db: add `CHECK (id = 1)` constraint on singleton tables (`chat_meta`, `profile`) — defense-in-depth against accidental `id=2` inserts. Currently only enforced by primary-key + caller discipline. Trivial migration (additive constraint), but waits until we have a reason to touch the schema.
- [opt] db: cache UserProfile in ChatDO via `serializeAttachment` for tools that read profile every turn — avoids cross-DO RPC. Hibernation-safe (attachment survives wake). Only worth doing if profiling shows the per-turn RPC is a real cost. Don't pre-optimize.

## Dropped
<!-- Tracked here for memory; PR/ref to where the decision was made. -->

## Done
<!-- Closed items. Keep recent ones; archive (or delete) old ones periodically. -->
