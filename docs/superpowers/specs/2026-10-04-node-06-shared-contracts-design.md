# Spec v2 · 06 Shared contracts · 2026-10-04

Release 4 changes sections 7, 11, 12 and 13: see `2026-10-10-contract-release-4-design.md`.
Release 5 adds the answer card display input to sections 5.3 and 6.1: see `2026-10-15-contract-release-5-design.md`.
Release 6 adds three server rows to section 6.1, and a score and conditions to each answer card item: see the section `mvp.contract` of [RealDose `2026-10-21-find-products-mvp/01-design.md`](https://github.com/Ronitron007/RealDose/blob/staging/docs/superpowers/specs/2026-10-21-find-products-mvp/01-design.md).

Transcribed from the Notion draft [Spec v2 · 06 Shared contracts · 2026-10-04](https://app.notion.com/p/3ef0f33f442e8136a9e3fd1c29afdaa0). This file is the repo copy of that page. It does not change runtime behavior.

> **Status:** complete specification draft for owner review. **Date:** 2026-10-04. **Node:** 06 · Shared contracts and schemas. This page replaces the September spec and its migration amendments as the proposed node-06 contract.
> **Delivery:** specification only. Runtime work belongs to the implementation nodes named below. New design choices are identified as draft decisions, not as previously approved owner decisions.

## Contents

- [1. Purpose, scope and source of truth](#1-purpose-scope-and-source-of-truth)
- [2. Decisions resolved in this draft](#2-decisions-resolved-in-this-draft)
- [3. Package, exports and deterministic release](#3-package-exports-and-deterministic-release)
- [4. Primitive types and limits](#4-primitive-types-and-limits)
- [5. Existing chat contract and compatibility](#5-existing-chat-contract-and-compatibility)
- [6. Capability registry and buying data](#6-capability-registry-and-buying-data)
- [7. Browser actions and results](#7-browser-actions-and-results)
- [8. Buying control tools](#8-buying-control-tools)
- [9. Buying negotiation, task ownership and wire extensions](#9-buying-negotiation-task-ownership-and-wire-extensions)
- [10. Result admission, acknowledgement and recovery](#10-result-admission-acknowledgement-and-recovery)
- [11. Observation format v1](#11-observation-format-v1)
- [12. NativePageController and screenshot boundary](#12-nativepagecontroller-and-screenshot-boundary)
- [13. Golden fixtures and conformance](#13-golden-fixtures-and-conformance)
- [14. Adoption, migration and rollback](#14-adoption-migration-and-rollback)
- [15. Acceptance criteria and definition of done](#15-acceptance-criteria-and-definition-of-done)
- [16. Implementation reference map](#16-implementation-reference-map)
- [17. Review record](#17-review-record)

## 1. Purpose, scope and source of truth
The app, Worker and native browser must agree on what each message means. A schema mismatch must produce a visible, bounded failure. Reconnects must restore the conversation without repeating a page action. Each accepted browser call gets one committed outcome, including when the phone disappears.
This spec defines the complete node-06 package: schemas, pure validation rules, wire contracts, browser observations, native boundary, fixtures, compatibility, release process and acceptance criteria. It also defines the interfaces that nodes 07/10/14/19/21 implement. It does not implement their schedulers, databases, UI or browser.
**Fixed product decisions:** iPhone/iOS, India, on-phone WKWebView, no site search, one chat agent drives the browser, and the user places the order. Code blocks order-placing actions. Personal details remain available to the model under #71/#72. Passwords, OTPs, payment credentials, PAN and Aadhaar never reach it (#73). There are no slot tokens, vault, or personal-data masking rules in this package.
**Authority:** explicit owner decisions → this consolidated contract when approved → implementation plans. Existing code is the compatibility baseline, not proof that planned buying features exist. The old spec remains linked as history: [Spec v1 · 06 Shared contracts · 2026-09-29](https://app.notion.com/p/3ea0f33f442e814d8d34dcb8af911e41).
Related: [07 · kyaloonAI tool-loop robustness fixes](https://app.notion.com/p/3e90f33f442e813a9845e6bcc60c74a6); [14 · kyaloonAI browser tools and task model](https://app.notion.com/p/3e90f33f442e8181a550d4f4d2d6dad7); [19 · App chat client and protocol changes](https://app.notion.com/p/3e90f33f442e8160b36cf2386b7db979); [21 · Phone browser-tool executor](https://app.notion.com/p/3e90f33f442e8116b03cec68dc601a81).

### 1.1 Verified baseline
- Tool migration: [kyaloonAI #31](https://github.com/Ronitron007/kyaloonAI/pull/31), [RealDose #400](https://github.com/Ronitron007/RealDose/pull/400), and relay cleanup [#401](https://github.com/Ronitron007/RealDose/pull/401) are merged. Catalogue tools use Worker/Hyperdrive; stack and QC use signed Railway HTTP. The proxy executes no tools. Old executor removal after the soak is separate work.
- Direct socket: [Worker #33](https://github.com/Ronitron007/kyaloonAI/pull/33), merge `7a871fc50e1507121fe29a02c823007b32e504dc`, and [app #11](https://github.com/Ronitron007/kyaloon-app/pull/11), merge `52c778ac2e2c4bb34ea33bbee3790597ca8e3ee8`, are merged. Only the socket moved. Mobile history/list/get remain on Railway; direct HTTP is phase 2.
- Code snapshot for this draft: Worker `c6bb25b7d684c0117297b96e18ea04f5d2e0efda` and app `52c778a`. Newer Worker configuration sets `DIRECT_CHAT_ENABLED=true` and custom host/Origin values in source. This review did not verify deployed configuration, real-device staging results or production readiness. The earlier “off by default” statement describes the phase-1 merge, not these later configuration commits.
- Existing direct frames are handwritten in `src/direct/frames.ts` and app `src/lib/chat/stream/direct-frames.ts`. The shared buying package does not exist yet.
- Direct replay uses an explicit barrier but does not yet add a wire `replay` flag. Human result content is array-checked; it lacks full pending-question validation. Device calls, task heartbeat and Stop are not accepted by the direct parser yet.
- `0004_turn_charges` already occupies migration id 5. This node requires no runtime DB migration. Dependent runtime nodes must allocate the next free migration after rebasing.
- The native app currently routes a generic `tool_use` to a card. It has no buying executor. Existing activity handling checks exact keys, so adding `replay` without updating both decoders would drop activity.
- Framework choice stays: Hono Worker + SQLite Durable Objects, existing tool loop and mirrored contracts. This spec does not adopt AIChatAgent, replace the loop, or introduce a new package registry.

### 1.2 Architecture and implementation ownership
```mermaid
flowchart LR
  M["Model"] --> W["Worker and ChatDO"]
  A["kyaloon-app"] <-->|"Direct authenticated socket"| W
  A -->|"Phase 1 history HTTP"| R["RealDose"]
  B["Legacy web"] <-->|"Legacy relay"| R
  R <-->|"Secret-gated socket"| W
  W -->|"Read-only catalogue"| D["Hyperdrive / database"]
  W -->|"Signed HTTP: stack and QC"| R
  A <-->|"Validated native requests"| N["Swift browser core"]
  N <-->|"Local bridge"| P["WKWebView page runtime"]
```
- **06 owns:** pure schemas/types, enums, exported JSON Schema, invariant validators, capability contract metadata, observation grammar, shared examples, sync/drift tooling and contract tests.
- **07 owns:** durable call ledger, exactly-once outcome close, expiry, failure counter, mixed-call recovery and integration into the existing alarm.
- **10 owns:** Stop, queue, cancellation timing and active-run selection.
- **14 owns:** task state, one-task-per-user lock, executor binding, dispatch, result admission and model availability.
- **12/13/21 own:** native browser, page runtime, code gates, observation production and phone execution.
- **19 owns:** socket negotiation, local receipt/result ledger, result retries, UI event routing and reconnect.
- **09b/15 own:** target data quality/pricing and backend execution/storage. The Worker owns dispatch; no new WebSocket proxy lane.
- **11 owns:** retained web adapter compatibility. Web buying is not enabled by this spec.
- **16/28 own:** real page/native fixtures and S3 integration. Node 06 supplies their contract and smaller runnable fixtures.

## 2. Decisions resolved in this draft
These are concrete draft choices. They can be reviewed without leaving implementers to choose incompatible shapes.
1. Keep byte-identical mirrors. Do not introduce npm publishing. Canonical implementation uses the Zod 4 API through `zod/v4` with exact `zod@3.25.76` initially in the three consuming packages. This matches the existing RealDose shared package; the local export/strict-object check succeeded. Changing this pin is a separate contract release.
2. Extract current chat v1 schemas separately from buying v1. Adding buying support must not break normal chat or require the buying hash on every conversation.
3. Negotiate buying support inside the existing direct handshake. Unknown/new buying fields are sent only after server advertisement. Old direct clients continue ordinary chat.
4. Keep `agent_activity` and `tool_use`. Activity is non-actionable progress; live executable calls are separately validated and routed. Future device history is rendered as activity summaries, never as executable history.
5. Use an explicit two-stage Start: the Worker grants a single executor before that phone loads a merchant URL. A completed load is reported in the Start tool result. This closes the multi-phone race in the old “load then return started” flow.
6. Use durable `tool_result_ack`. A successful `WebSocket.send` is not a durable acknowledgement. Retries retain the original client submission UUID and content.
7. A pending redispatch with no local receipt never runs the old action. Return a fresh observation and `outcome_unknown/recovery_without_receipt`. This remains truthful if local storage was lost after an effect.
8. For targets with unknown pack correspondence, keep the target only when pricing is target-grade; require listing confirmation before an add-to-cart action. Include optional `merchantName` and required `availability`. Only `in_stock` or `unknown` can be eligible; `out_of_stock` cannot enter a TaskSpec.
9. Exact buying hash matching for v1; no previous-hash window. An active task pins its hash. A deployment must retain support for that pinned hash until the task settles or refuse further actions and end it safely.
10. Screenshots use authenticated Worker `POST /v1/agent/screenshots`, an opaque ID and a 24-hour maximum object lifetime. Login/payment stages are blocked; secrets are masked on the phone. No new personal-data masking is introduced. Runtime implementation and legal/trace retention policies remain with their owner nodes.
11. Runtime validation is authoritative for cross-field/context checks. JSON Schema describes structural constraints; Swift must pass the same fixtures and named invariants. JSON Schema alone is not claimed to encode every refinement.
12. Package CI compares against an immutable selected release, not a moving branch head. Updating that selection requires matching mirrors in the release rollout. This prevents unrelated PRs failing because another repo advanced while retaining a deterministic drift gate.

## 3. Package, exports and deterministic release

### 3.1 Files
```text
kyaloonAI/src/contracts/                 canonical
  agent-contracts.ts                    schemas, types, pure invariant functions, capability metadata
  invariants.json                       named invariant IDs and descriptions
  observation-v2.ebnf                    grammar
  agent-contracts.schema.json           generated schema registry
  examples/*.json                       accept/reject and context fixtures
  contracts.lock.json                   generated; excluded from content hash

kyaloon-app/src/agent/contracts/         exact mirror
RealDose/packages/shared/src/agent-contracts/ exact mirror
```
The package has no React/RN, database, Worker, filesystem, network, secret or runtime environment import. Its only library import is `zod/v4`. Consumers import through stable facades. RealDose exports `@kyaloon/shared/agent-contracts` with its existing NodeNext build; the app/Worker import local facades. No consumer edits a mirror.
Required exports: primitive schemas; direct-v1 input/control schemas; legacy input/output compatibility schemas; public content schemas; existing card/question schemas; buying model and delivery schemas; every result schema below; native request/reply schemas; TaskSpec/TaskState; GoldenFixture; `CAPABILITY_CONTRACTS`; `validateToolResultForCall`; `validateStepResultForCall`; `validateObservationConsistency`; and `validateTargetForTask`.
Return validation errors as `{code, path, rule}`. `code` is `invalid_type|unknown_key|out_of_bounds|invalid_format|invalid_unicode|context_mismatch`; path is a JSON pointer and rule is a registered invariant ID. Structural rules use `shape.<SchemaName>.<field-path>` (or `$` for the root); contextual rules use the stable IDs in section 13.3. Do not include rejected values, raw arguments, page text or secrets. Keep prompt descriptions and provider instructions outside the package/hash.

### 3.2 Schema behavior
- New live/direct/buying objects are strict at every declared object boundary. Unknown properties fail; no silent stripping, coercion, transforms, inserted defaults or `any`.
- Optional means absent. Null is legal only where explicitly stated. Strings must be well-formed Unicode; reject lone surrogates. Lengths use UTF-16 code units consistently in TS and Swift. Separately enforce encoded UTF-8 byte limits.
- Numbers must be finite. Integers are safe integers. INR values use at most two decimal places and range 0..1,000,000 unless a tighter bound is stated; compare money in integer paise. No NaN/Infinity.
- Historical chat is read through explicit compatibility decoders. Preserve valid old display payloads and unknown non-executable legacy data; never promote an unknown legacy tool into an executable capability.
- The only intentionally open payloads are bounded JSON for existing legacy display comparison products, internal/model data, and historical compatibility. They are never accepted as a device result. JSON has depth at most 8, 100 keys per object and the enclosing byte cap; reject prototype-related keys `__proto__`, `prototype` and `constructor`.
- Register every exported schema by a stable name. Generate Draft 2020-12 JSON Schema using `z.toJSONSchema`; unrepresentable types fail generation. Do not replace them with `{}`. Use strict object schemas and explicit unions for structural branches.
- Cross-field rules such as result-to-call matching are implemented as pure named validators after structural parsing, listed in `invariants.json` and tested in TS and Swift. A provider-specific relaxed model schema may be an adapter, but server admission always uses the canonical strict schema.
- Zod's native JSON Schema conversion and the `zod/v4` versioning approach are documented in [JSON Schema](https://zod.dev/json-schema) and [versioning](https://zod.dev/v4/versioning). The code generator must remain pinned and fixture-tested.

### 3.3 Hash and provenance
`ContractId = {name:'agent-contracts', major:1, hash:Sha256}` where `Sha256` is `sha256:` plus 64 lowercase hex digits.
Hash every regular file under the canonical folder except `contracts.lock.json`. No symlinks or hidden/generated build caches. Sort relative POSIX paths by code-unit order; SHA-256 the UTF-8/LF file bytes; form `{name:'agent-contracts',major:1,files:{path:hex,...}}`; RFC 8785/JCS serialize the manifest; SHA-256 those bytes. Runtime consumers use the lock's computed hash.
Lock shape: `{name,major,hash,files:Record<string,string>,zod:'3.25.76',schema_draft:'2020-12',source_commit:string}`. `files` is the sorted relative-path→lowercase-hex SHA-256 map used in the manifest; it also identifies files eligible for removal during a later mirror sync. `source_commit` is the full immutable commit containing the authored source/invariant/grammar/example inputs used to generate the release, not a self-reference to the future commit containing this lock. Generation must prove those authored files match that commit.
Release sequence: commit authored inputs → generate JSON/lock from that input commit → commit generated outputs → select this final immutable release SHA in each consumer's CI config. Mirrors include the lock byte-for-byte. The selected release must contain the exact authored inputs named by the lock.
`scripts/sync-contracts.ts --source-ref <full-sha> --app <path> --realdose <path> --check` compares only. `--write` copies only the manifest files and lock after confirming target contract directories have no local changes; it never switches branches, commits, stages or overwrites unrelated files. Remove obsolete contract files only when they belonged to the prior lock's manifest.
CI gates:
- C1: recompute local content hash, compare to lock.
- C2: run all positive/negative fixtures and pure invariants.
- C3: canonical repo regenerates JSON/lock deterministically and compares bytes.
- C4: mirrors compare to the selected immutable canonical release (including lock), fail on drift or unreadable source. No “network failure means pass”.
- C5: build/typecheck imports under Worker bundler, Metro/app and RealDose NodeNext. Swift fixture validation runs in the native consumer gate.
An upstream release creates a deliberate mirror-update task/PR. It does not silently change another repo's selected version.

## 4. Primitive types and limits
```typescript
type JsonValue = null|boolean|number|string|JsonValue[]|JsonObject;
type JsonObject = {[key:string]:JsonValue};
```
These types are validated using the finite-number, Unicode, depth, key-count and byte constraints in section 3; a TypeScript cast is not validation.
Unless overridden below: `Id` is a nonempty string of at most 128 code units with no control characters; identifiers are case-sensitive and not trimmed. Tool names match `[a-z][a-z0-9_]{0,63}`. `ClientTurnId`, `ExecutorId`, `RequestId` and `ConnectionId` are UUID strings. Normalize UUID case before persistence/comparison and reject non-UUID forms. Existing stored IDs remain opaque on read.
- `ToolUseId`: Id. Server minted and chat-unique for new calls under node 07; do not rewrite old stored IDs.
- `RunId`: Id; can be a client UUID or an internal `expiry:...`/`late:...` ID. An abort references a RunId; it does not mint one. Direct phase-1 resume's optional `turn_id` remains ClientTurnId.
- `TaskId`: `task_` plus 26 Crockford-base32 ULID characters.
- `Seq` / `Revision`: nonnegative safe integer. `Ref`: integer 1..2,147,483,647.
- `IsoTime`: valid UTC calendar datetime with `Z`, seconds and zero to three fractional digits. `EpochMs`: nonnegative safe integer; socket `expires_at` remains Unix seconds.
- `Hostname`: lowercase ASCII/punycode DNS hostname, 1..253 characters, valid labels, no scheme/path/port/wildcard. Host checks are label-aware, never string suffix-only.
- `StatusLine`: 1..60 code units, one line, at least one non-whitespace character.
- `HttpsUrl`: absolute HTTPS URL, at most 2048 units; no credentials, control characters, IP literal or nonstandard port. Navigation additionally checks task scope and site policy.
- Client socket envelope: at most 65,536 UTF-8 bytes including all metadata and JSON escaping. Maximum 16 text blocks, 8,000 total text units; at least one non-whitespace text block for user_msg. At most one mentions block, 10 items.
- Tool/model input: at most 32 KiB encoded JSON. Buying TaskSpec delivery: at most 48 KiB. Device result: at most 64 KiB including outer envelope. Producers must budget before emit.
- Observation: target 8,000 units, hard maximum 16,000, further reduced to meet the result byte cap. Images travel via HTTP, never base64 in a socket frame.
- Durations/timings: nonnegative safe integer milliseconds, at most 86,400,000 per reported timing. Model-supplied waits are capped at 5,000 ms.

## 5. Existing chat contract and compatibility

### 5.1 Current direct v1 client frames
```typescript
type DirectChatClientFrame =
  | { type:'user_msg'; turn_id:ClientTurnId; content:UserBlock[] }
  | { type:'resume'; last_seq:Seq; turn_id?:ClientTurnId }
  | { type:'tool_result'; turn_id:ClientTurnId; tool_use_id:ToolUseId;
      content:[{type:'tool_result';tool_use_id:ToolUseId;
        content:[{type:'json';json:HumanAnswer}]}] };
type UserBlock =
  | {type:'text';text:string}
  | {type:'mentions';v:1;items:{id:string;type:'product'|'category';label:string}[]};
type HumanAnswer = {answers:{question_text:string;selected:string[]}[]};
```
Mentions: ID 1..256 units, label 1..300; reject malformed items; deduplicate identical type+ID by keeping the first. This preserves direct behavior. Legacy input can keep its prior forgiving adapter; never silently loosen direct validation.
Question contract: title 1..200 units; 1..4 questions; each text 1..500, 1..10 distinct nonempty options of at most 300 units, optional boolean multi_select (absent means false). Result must have exactly one answer per pending question in the same order, exact question_text and selected values drawn from that question's options. Duplicate selections fail. Single-select permits 0 or 1; multi-select permits 0..number of options. Empty selection means skipped. No free-text answer is introduced.
All three tool IDs (outer, nested block, result when the result includes one) must agree. Payload validation reads the persisted pending capability/input, not a client-supplied tool name. Invalid outer shape does not mutate state. A recognized pending interaction with an invalid payload follows section 10's result-rejection rule.

### 5.2 Existing server frames
Keep the following current meanings and export their schemas:
```typescript
type TurnStatus = 'not_found'|'pending'|'running'|'waiting_input'|'completed'|'failed';
type DirectControl =
  | {type:'session_ready';protocol:1;connection_id:ConnectionId;expires_at:number}
  | {type:'resume_begin';after_seq:Seq}
  | {type:'resume_complete';replayed_through:Seq;resume_seq:Seq;
      turn:{turn_id:ClientTurnId;status:TurnStatus}|null};
type Activity = {type:'agent_activity';tool_use_id:ToolUseId;name:string;
                 label:string;status:'running'|'complete'|'error'};
type ToolUse = {type:'tool_use';id:ToolUseId;name:string;input:JsonObject};
type ChatContent = {type:'text';text:string}|{type:'thinking';thinking:string}
                 | ToolUse | Activity | UserBlock;
type ChatServerFrame =
  | {type:'turn_begin';turn_id:RunId;seq:Seq}
  | {type:'delta';seq:Seq;block:{type:'text';text:string}|{type:'thinking';thinking:string}}
  | {type:'block_end';seq:Seq;block:ChatContent}
  | {type:'tool_use';seq:Seq;block:ToolUse}
  | {type:'tool_use_start';seq:Seq;tool_use_id:ToolUseId;name:string}
  | {type:'agent_activity';seq:Seq;block:Activity}
  | {type:'chat_meta';chat_id:string;version?:Seq;title?:string|null}
  | {type:'turn_end';turn_id:RunId;seq:Seq;resume_seq:Seq}
  | {type:'error';code:ChatErrorCode;message:string;turn_id?:RunId}
  | {type:'pong'};
type ChatErrorCode = 'invalid_frame'|'invalid_cursor'|'turn_conflict'|'resume_pending'
  |'rate_limited'|'unknown_chat'|'not_owner'|'internal_error'|'tool_pending'
  |'iteration_cap_reached'|'llm_unavailable'|'llm_timeout';
```
For a known live public tool, validate ToolUse.input against its registry schema. Internal tool/result/json/note blocks have separate model/storage types and do not join arbitrary user_msg or public history.
The ChatErrorCode union preserves the existing Worker wire/direct codes. Buying adds the explicit codes in section 10. `pong` remains a compatibility control; it does not renew a task or auth. Public error message is sanitized fixed copy, at most 300 units, never raw model/HTTP error text.
Current legacy compatibility includes an unsequenced flat activity event and a turn_end without turn_id as replay sentinel. The direct route never uses that sentinel. Legacy render_ack may still be parsed for historical compatibility but cannot authorize a buying result. No new client sends it. Retain historical tool_progress decoding only for old stored/UI data; the cleaned proxy no longer emits it.
Frames do not carry user_id as client authority. Direct uses the existing verified bearer identity. Legacy uses its separate secret gate. Contract hash agreement does not authenticate a user.

### 5.3 Existing public tool input inventory
Preserve these existing shapes as named schemas; do not accidentally strip fields while consolidating:
- `render_products`: products 1..5 with required id; optional verdict and 1..4 highlights; optional heading/layout(auto|stack|detail|compare)/note.
- `show_product_recommendations`: heading, reasoning, products 1..3 of required id/verdict.
- `show_product_detail`: id and 1..4 highlights; optional answer_context.
- Highlight: required label/note; optional finite score/max and string value. Defaults are a UI concern.
- `show_product_comparison`: products array and verdict. Its existing product data objects are the documented bounded-JSON compatibility exception; require rubric_version on newly emitted objects and preserve existing fields. Do not reduce these objects to rubric_version alone. Historical rows missing it remain displayable by the existing fallback.
- `show_supplement_suggestions`: supplements is a string→string map.
- `show_multiple_choice_questions`: exact input/result rules above.
For new live display data apply: at most 10 comparison products, at most 30 supplement entries, ID 1..128, labels/headings at most 200, other display text at most 2,000; 32 KiB aggregate tool input. Historical compatibility does not reject a previously stored card merely for exceeding a new display cap. Such a record remains non-executable and is rendered with bounded text.
Internal Worker/HTTP tool result schemas stay with their executors unless they cross one of this package's named boundaries. Their capability role is shared; this node does not redesign catalogue or recommendation payloads.

### 5.4 Projection and stable replay
The Worker owns one public projection reused by live events, HTTP history and resume. Preserve PR31's conversion of old server tool rows into activity and its suppression of duplicate activity. Server inputs/results and note blocks never become client cards.
Buying extension: raw device ToolUse and observations remain protected execution/model data. History contains a derived Activity with the same call ID, tool name and status_line/summary_line; running until closed, then complete/error. Only the designated live phone gets the executable call. No raw page observation, result JSON or input_text values are replayed to other sockets or public history.
`version` is a visible persisted-history version. `resume_seq` is a stable lower boundary that stays before the earliest unfinished trigger whose output can still change. Deltas, activity transitions and individual block_end frames cannot advance it. Phase-1 HTTP may supply version without resume_seq; clamp at the Worker and rebuild provisional UI above resume_begin.after_seq.
Replay order: session_ready → client resume → resume_begin → projected history → resume_complete. The existing synchronous snapshot/barrier is retained. Live content and mutations remain gated until completion. For buying-negotiated sockets, replayed content also carries `replay:true`; controls are not executable. Legacy sockets are not sent new replay keys until their adapter supports them.
Reconcile cards/activity by tool ID and content by row sequence plus block position; never “drop all later blocks sharing a seq”. Replace provisional content, preserve draft answers. Restore task state from the authoritative snapshot in section 9, not from an old replayed turn_end.

## 6. Capability registry and buying data

### 6.1 One capability contract registry
`CAPABILITY_CONTRACTS` contains name, role, input schema name, result schema name or null, continuation, public projection, and wait policy. Execution location is runtime metadata, not client authority.
- `server`: get_chat_state, update_chat_state, get_user_profile, update_user_profile, lookup_supplement_facts, lookup_safety, search_products, get_product_detail, compare_products, recommend_stack, qc_deliverable_products. Continue inside the loop; no client wait. Executors remain the current Worker/UserDO/AI Search/catalogue/signed-HTTP services.
- `display`: the five display tools listed in 5.3. Close ack_only when emitted; no client acknowledgement.
- `human`: show_multiple_choice_questions and future start_purchase_task. Fixed 10-minute wait; accepted answer starts a new run.
- `device`: browser_step, confirm_listing, request_handoff, stop_at_payment. One outstanding device call; continuation uses the existing run; 30-minute authorized heartbeat wait, with shorter Stop/transport deadlines handled independently.
- Future `server`: get_buy_targets and abort_task as specified here. Reserve record_order for node 15; it is not offered until its own input/result contract and receiver idempotency are implemented.
- get_prices remains disabled/deferred. A KV route entry cannot activate an unoffered tool.
- answer_dialog is an Action inside browser_step, never a second standalone tool.
`tool_routes` continues choosing server execution per run. It does not decide public role or grant a phone execution permission. Mixed model batches preserve all calls; node 07 records not_run for every skipped call.

### 6.2 Buy targets
```typescript
type GetBuyTargetsInput = {product_id:string;pack_id?:string;qty:number};
type DeliveryPin = {lat:number;lon:number};
type BuyTargetsContext = {user_id:string;chat_id:string;turn_id:RunId;
                          tool_use_id:ToolUseId;delivery_pin?:DeliveryPin};
type Identity = {
  brand:string;name:string;form:string;
  strengthPerServing:number;strengthUnit:string;
  packQuantity?:number;packUnit?:string;gtin?:string;asin?:string;
};
type Target = {
  targetId:string;marketplace:string;domain:Hostname;url:HttpsUrl;
  entry:'pdp'|'amazon_cart_add';
  expectedPriceInr:number;priceSource:'live'|'seed';observedAt:IsoTime;
  packMatch:'same_pack'|'other_pack'|'unknown';
  availability:'in_stock'|'out_of_stock'|'unknown';
  merchantName?:string;
  affiliateDecorated:boolean;policyMode:'agent'|'off';scopeHosts:Hostname[];
};
type BuyTargets = {identity:Identity;targets:Target[];maxUnitPriceInr:number};
```
Constraints:
- product_id/pack_id/targetId: 1..64 units; qty integer 1..5. Context is injected from verified server state, never model/client input. lat −90..90, lon −180..180; no coordinate URLs/log fields.
- Identity: brand 1..80, name 1..200, form 1..40, strengthUnit 1..16; strengthPerServing positive finite; packQuantity positive with packUnit 1..16, both present or both absent. GTIN is 8/12/13/14 digits with a valid check digit; ASIN is 10 uppercase alphanumerics. Missing catalogue identity fields fail target construction explicitly; do not invent dose or pack facts.
- targets 0..20, unique targetId; marketplace matches `[a-z0-9_]{2,32}`; merchantName 1..80 if present; scopeHosts 1..50, unique, includes the target hostname or its approved domain scope.
- Every eligible target has an actual price and web link for that listing/pack. Do not use product-level price as a listing price. priceSource denotes the reading source, not a guarantee of freshness.
- Apply node 09b's target-grade predicate at construction and again at Start: last successful reading at most 48 hours old, provider date within two days, acceptable latest status, verified listing ID and no pack conflict. Node 15 must retain the underlying provenance needed for this check; observedAt alone is not enough. A seed reading must meet the same eligibility criteria. QC live availability must not contradict the selected target.
- targets may include policyMode off or out_of_stock for an explanatory result, but TaskSpec excludes them. The model cannot override exclusion.
- Sort eligible targets by user price, with commission only breaking ties. maxUnitPriceInr is calculated from the first eligible target: max(expectedPrice×1.15, expectedPrice+150), rounded up to the next paise. It is a fixed task cap, not recalculated upward merely because the agent changes store.
- A target with packMatch unknown/other_pack requires listing confirmation before adding to cart; a user-approved substitution does not bypass payment/order gates. No pack ID does not mean exact.
- Amazon iOS URLs have affiliateDecorated=false and no affiliate tag. amazon_cart_add is allowed only for validated Amazon host/path/ASIN/quantity with packMatch=same_pack and quantity matching the task. Unknown/other-pack Amazon targets must use the PDP entry and complete listing confirmation first. All other targets use pdp. No search entry, app deeplink or arbitrary model URL.
- Match scope by hostname labels. A bare approved registrable domain allows itself and its subdomains; it never matches a lookalike suffix. Payment/redirect host expansion follows explicit site policy or user-approved outside_host. A redirect does not automatically approve itself.
These shape/eligibility decisions replace the old proxy-only delivery-pin path. The user-details store remains the source of saved addresses/pins under #71/#72.

### 6.3 TaskSpec, settings and task state
```typescript
type TaskSettings = {max_total_inr:number;auto_pick_address:boolean;auto_apply_coupon:boolean};
type TaskSpec = {
  task_id:TaskId;created_at:IsoTime;identity:Identity;targets:Target[];
  caps:{quantity:number;max_unit_price_inr:number;max_total_inr:number;
        max_steps:number;max_active_minutes:number;max_cost_usd:number};
};
type TaskStatus = 'created'|'running'|'needs_user'|'at_payment'|'user_paying'
  |'awaiting_confirmation'|'ordered'|'abandoned'|'aborted'|'expired'|'failed';
type TaskState = {
  task_id:TaskId;revision:Revision;contracts:ContractId;status:TaskStatus;
  spec:TaskSpec;settings:TaskSettings|null;step_count:number;
  active_run_id:RunId|null;
  executor:{executor_id:ExecutorId;connection_id:ConnectionId|null}|null;
  pending:{tool_use_id:ToolUseId;name:BuyingClientToolName;
           phase:'start'|'device';expires_at:EpochMs}|null;
  failure_code?:TaskFailureCode;start_grant?:StartGrantSnapshot;
};
```
TaskSpec contains 1..20 eligible agent targets and is built by ChatDO from a validated get_buy_targets outcome. All target IDs and task IDs agree with the enclosing records. settings starts null; a granted Start pins validated settings. Only max_total_inr and the two declared booleans are client-selectable. Defaults: total ₹5,000, both booleans false. User total range 0..100,000.
Caps: quantity 1..5; unit price from target construction; total 0..100,000; max_steps 1..200/default 40; max_active_minutes 1..120/default 15; max_cost_usd positive up to 10/default 0.60 pending S4. These are server caps, never client-provided escalation. max_steps counts task model steps, not individual clicks. Waiting/user-control time is excluded from active minutes but does not waive the separate wall-clock wait deadline.
TaskState is the latest authorized snapshot. revision increases on every task mutation. step_count is 0..max_steps; active_run_id and pending come from durable records. The final states are ordered, abandoned, aborted, expired and failed; they have pending=null. failure_code is required only for failed, from `no_target_left|out_of_stock|price_over_cap|merchant_off|site_blocked|user_declined|cannot_proceed|limit|contract_mismatch|executor_unavailable|internal_error`.
Node 14 owns transitions and the one-active-task-per-user lock. Schema checks do not implement that lock. Ordered requires the node-23 evidence/confirmation flow; a model statement or a tool description cannot set it.

## 7. Browser actions and results

### 7.1 Shared enums
- Stage: search, listing, product, cart, login, address, slot, payment, confirmation, challenge, account, unknown. “search” classifies an encountered page; it permits no site-search action.
- Role: button, link, textbox, checkbox, radio, combobox, switch, tab, menuitem, spinbutton, slider, img, generic, option. option occurs only below a combobox.
- FieldClass: quantity, pincode, coupon, name, phone, email, address_line1, address_line2, city, state, search, password, otp, card, cvv, upi_pin, pan, aadhaar, other.
- ActionStatus: ok, no_effect, refused_user_control, not_run, commit_blocked, scope_blocked, timeout, outcome_unknown, aborted.
- HandoffKind: login, otp, captcha, location, address, approval, identity_check, outside_host, cart_cta, stuck.
- ApprovalKind: unit_price_over_cap, total_over_cap, unexpected_cart_line, substitute, coupon_side_effect, commit_method_selected.
No SlotName enum, slot input or vault fixture exists.

### 7.2 Exact action union
```typescript
type Expect =
 | {kind:'url_changes'}
 | {kind:'url_contains';value:string}
 | {kind:'value_equals';ref:Ref;value:string}
 | {kind:'gone';ref:Ref}
 | {kind:'appears';text:string}
 | {kind:'cart_count_delta';delta:number};
type Action =
 | {type:'click';ref:Ref;expect?:Expect}
 | {type:'input_text';ref:Ref;text:string;expect?:Expect}
 | {type:'select_option';ref:Ref;option_text:string;expect?:Expect}
 | {type:'scroll';direction:'up'|'down';screens?:number}
 | {type:'scroll';ref:Ref}
 | {type:'scroll_to_text';text:string}
 | {type:'navigate';target_id:string}
 | {type:'go_back'}
 | {type:'switch_tab';index:0|1|2}
 | {type:'wait_for';text_visible:string;timeout_ms:number}
 | {type:'wait_for';url_contains:string;timeout_ms:number}
 | {type:'wait_for';ref_gone:Ref;timeout_ms:number}
 | {type:'extract';query:string}
 | {type:'screenshot'}
 | {type:'answer_dialog';accept:false}
 | {type:'answer_dialog';accept:true;text?:string};
type BrowserStep = {status_line:StatusLine;actions:Action[]};
```
Constraints and semantics:
- actions 1..4. navigate/go_back/switch_tab can occur only last; answer_dialog only first; at most one screenshot and one extract.
- input_text.text 1..200; plain personal data is allowed. Never input into password/otp/card/cvv/upi_pin/pan/aadhaar/search fields. Unknown field classification fails closed until the runtime determines an allowed field or hands control to the user. Programmatic submit/order effects remain gated.
- option_text, scroll_to_text.text, appears.text and text_visible: 1..120. url_contains: 1..200. value_equals.value: 0..200. A placeholder-looking string is literal text, never a vault lookup.
- `cart_count_delta.delta` is a nonzero integer −5..5. scroll.screens is >0..5, absent means one screen at execution; do not insert it during schema parsing. No screens with ref.
- `navigate.target_id` is 1..64 and must be present in the current TaskSpec. Resolve its URL outside model input, recheck scope and policy in native code.
- wait_for.timeout_ms integer 100..5,000 and exactly one condition. extract.query 1..300, screenshot no extra keys. answer_dialog.text 1..200 only on accept=true, only for a prompt dialog.
- click checks visible/stable/uncovered/enabled, plus order and scope gates. select_option is native-select only. go_back and navigation check the resulting scope. Tabs are 0..2; no hidden fourth tab.
- scroll_to_text is an in-page operation, not site search. extract selects visible text locally; it makes no model call.
- No order action may be authorized by Expect. Accepting an order-placing JS dialog is blocked. A “Continue” control that can commit COD/wallet/saved-card payment is also blocked.
- Code action order stops after the first failure or page-boundary change. Read-only operations use their own success condition; e.g. screenshot/extract/wait may succeed without a DOM mutation. No synthetic no_effect solely because a successful read changed nothing.

### 7.3 Result shape and reason map
```typescript
type ActionResult = {
  index:0|1|2|3;type:Action['type'];ref?:Ref;target_id?:string;
  status:ActionStatus;reason?:ActionReason;ref_hint?:Ref;detail?:string;ms?:number;
};
type Signals = {
  cart_count?:number;price_inr?:number;cart_total_inr?:number;
  commit_method_selected?:'none'|'cod'|'wallet'|'saved_card'|'upi_reserve'|'unknown';
  out_of_stock?:boolean;challenge?:boolean;agent_block?:boolean;
  identity_check?:boolean;login_wall?:boolean;otp_prompt?:boolean;
  location_prompt?:boolean;app_wall?:boolean;dialog_open?:boolean;
};
type PageSnapshot = {
  observation:string;stage:Stage;url:string;tab:{index:0|1|2;count:1|2|3};
  signals:Signals;
  observation_meta:{format:1;truncated:boolean;omitted_items:number;
                     fallback?:'budget'|'loading'|'process_terminated'};
  withheld?:'user_control';
};
type StepResult = PageSnapshot & {
  source:'phone';tool_use_id:ToolUseId;results:ActionResult[];
  rejected?:{reason:'invalid_call'|'contract_mismatch'|'no_running_task'};
  timings:{act_ms:number;settle_ms:number;observe_ms:number;bridge_ms?:number};
  takeover_ms?:number;screenshot_id?:string;
};
```
ActionResult.detail is code-generated text, at most 200 units, never page text. reason is required except ok, which permits absent or re_resolved only.
Allowed reason sets:
- **ok:** re_resolved (with ref_hint), or no reason.
- **no_effect:** expect_failed, no_change. The effect was attempted; retry policy is not part of the schema.
- **timeout:** wait_expired, deadline; only for an action with no side effect. A possibly applied click/input/navigation becomes outcome_unknown.
- **outcome_unknown:** deadline, process_terminated, app_backgrounded, app_restarted, no_response, cancel_timeout, orphan_recovered, invalid_result, recovery_without_receipt.
- **not_run:** after_failure, after_navigation, after_stage_change, after_blocking_layer, after_dialog, after_new_tab; ref_unknown, ref_stale, ref_ambiguous, covered, hidden, disabled, unstable, not_editable, not_select, option_missing, text_not_found, target_unknown, tab_missing, no_history, no_dialog, dialog_open; field_not_allowed, stage_not_allowed, capture_failed; invalid_action, not_sent. Slot-related reasons are removed.
- **commit_blocked:** payment_stage, commit_method_selected, commit_label, cart_cta, submit_control, risky_toggle, account_stage, order_dialog.
- **scope_blocked:** host_outside_scope, external_scheme.
- **refused_user_control:** user_control.
- **aborted:** user_stop.
Context invariants:
1. A normal StepResult has exactly one entry per call action, ordered by index, with matching type and exact ref/target_id echoes where present. No extra/missing echoes.
2. A rejected result has results=[] and a rejected reason; otherwise rejected is absent. It still contains a PageSnapshot, including a withheld or unavailable snapshot when observation is impossible.
3. Ordinary execution has an ok prefix, then one stopping result, then only after_* not_run, refused_user_control or aborted suffixes. after_* cannot be index 0.
4. Recovery is an explicit exception to that prefix rule: several actions may be outcome_unknown when execution progress was not durably known. Never fabricate an ok prefix after a crash. A server synthetic outcome may describe every action as unknown.
5. A navigation/page transition may end a successful prefix with remaining actions not_run for the specific after_* reason. No actions continue against stale refs.
6. cart_count 0..999 integer; money signals use the money rule. tab.index < tab.count. signals has no undeclared keys.
7. Snapshot URL is sanitized HTTPS host/path without credentials/query/fragment. Secret-bearing path values must be removed/masked before the snapshot; unavailable pages use a code-owned `https://invalid.local/unavailable` sentinel with stage=unknown. This sentinel is an observation only and is never navigable.
8. observation is empty exactly when withheld=user_control; then signals={} and observation_meta has no page-derived detail. No page data is sent during user control except the explicit node-23 order capture after its authorized trigger. Header URL/stage must be the last safe snapshot or unavailable sentinel, not a fresh user-mode read.
9. screenshot_id matches `scr_[A-Za-z0-9_-]{8,64}` and belongs to the same user/chat/call. It is absent if capture failed.
10. Match structured stage/tab/signals and action outcomes to the observation text. The producer cannot give the model a contradictory text summary.
Runtime mapping: stale_ref_ambiguous→not_run/ref_ambiguous; covered_by→not_run/covered with ref_hint; not_actionable→not_run with hidden/disabled/unstable; skipped(page_changed)→matching after_*; timeouts after possible side effects→outcome_unknown/deadline. These replace node 21's older no_effect mapping for actions that never ran.

### 7.4 Server outcomes
```typescript
type ServerCause = 'no_response'|'cancel_timeout'|'orphan_recovered'|'invalid_result'
 |'invalid_input'|'dropped_parallel'|'no_running_task'|'no_targets'|'executor_unavailable';
type ServerToolResult = {
  source:'server';tool_use_id:ToolUseId;cause:ServerCause;
  results?:ActionResult[];note:string;created_at:IsoTime;
};
```
Only the server creates this type; reject it from a phone. note is code-owned, 1..500 units.
- no_response/cancel_timeout/orphan_recovered/invalid_result: for a known valid browser_step, include one outcome_unknown result per action with the corresponding reason. Text: “Outcome unknown. Observe before any action.” Invalid result may prefix “The phone result was invalid.”
- dropped_parallel/no_running_task: valid known actions get not_run/not_sent. No missing tool call disappears from history.
- invalid_input: no results when the original action array is not valid; do not pretend malformed actions ran. Report sanitized invariant paths, never argument values.
- no_targets: start tool only, no action results. executor_unavailable: no response may prove whether an already dispatched action happened; use unknown outcomes for those actions.
Node 07 maps causes to its ledger outcomes: timeout/expiry→no_response or outcome_unknown; never-dispatched→not_run. Persist once atomically with the result row. Synthetic result IDs are not client UUIDs.

## 8. Buying control tools

### 8.1 start_purchase_task
Model input is the strict empty object. ChatDO fills `{task_id,contracts,spec}` from the latest eligible target result. The app cannot author the TaskSpec.
```typescript
type StartPurchaseTaskResult =
 | {source:'phone';tool_use_id:ToolUseId;status:'started';contracts:ContractId;
    settings:TaskSettings;target_id:string;page:PageSnapshot}
 | {source:'phone';tool_use_id:ToolUseId;status:'cancelled';contracts:ContractId}
 | {source:'phone';tool_use_id:ToolUseId;status:'contract_mismatch';contracts:ContractId};
```
Started requires a prior task_start_granted for this executor, identical target/settings/hash, and a page observed after loading the granted target. A failed load can return its unavailable/error page; do not label it a successful merchant view. Before grant, no navigation or cart-add is permitted. Details are in section 9.

### 8.2 confirm_listing
```typescript
type ConfirmListingInput = {
 status_line:StatusLine;verdict:'exact'|'different_pack'|'different_product'|'unsure';
 evidence:string;observed?:{title?:string;pack?:string;strength?:string;seller?:string};
};
type ConfirmListingResult = {
 source:'phone';tool_use_id:ToolUseId;
 decision:'auto_accepted'|'user_accepted'|'user_rejected'|'cancelled';
};
```
Evidence 1..300; observed strings title ≤200, pack/strength ≤60, seller ≤80, nonempty when present. auto_accepted is legal only for exact. Other verdicts require user acceptance/rejection/cancel. Code does not infer a product match from fuzzy strings; it enforces that the required model/user confirmation occurred.

### 8.3 request_handoff
```typescript
type RequestHandoffInput = {
 status_line:StatusLine;kind:HandoffKind;reason:string;
 approval?:ApprovalKind;target_ref?:Ref;host?:Hostname;
};
type RequestHandoffResult = {
 source:'phone';tool_use_id:ToolUseId;
 outcome:'resolved'|'approved'|'declined'|'cancelled';user_ms:number;
 host_approved?:Hostname;page?:PageSnapshot;
};
```
reason 1..200; secondary explanatory copy only. approval appears exactly when kind=approval. host appears exactly for outside_host. target_ref is required for cart_cta/stuck and for approval=commit_method_selected; forbidden otherwise.
- login/otp/captcha/location/identity_check/cart_cta/stuck: resolved, declined or cancelled.
- address/approval/outside_host: approved, declined or cancelled.
- host_approved appears exactly for an approved outside_host and equals the requested normalized host. It extends only this task's scope; not global policy.
- A resolved page interaction includes page after control returns. Declined/cancelled may omit page. Never sample/send page content while user control is active.
Native cards use fixed copy and verified facts, not model text as the authoritative approval question. Approval does not let the agent tap Pay or solve CAPTCHA/identity challenges.

### 8.4 stop_at_payment
```typescript
type StopAtPaymentInput = {
 summary_line:StatusLine;
 lines:{title:string;pack?:string;seller?:string;quantity:number;
        unit_price_inr:number;line_total_inr:number}[];
 fees_inr?:number;discount_inr?:number;total_inr:number;
 address_label?:string;delivery_slot?:string;coupon?:string;
};
type StopAtPaymentResult = {
 source:'phone';tool_use_id:ToolUseId;
 outcome:'confirmation_seen'|'user_says_ordered'|'user_says_not_ordered'|'abandoned'|'cancelled';
 confirmation?:PageSnapshot;
};
```
Lines 1..10; title 1..120, pack ≤60, seller ≤80, quantity integer 1..5. Optional address_label ≤40, delivery_slot ≤60, coupon ≤40; nonempty strings. Money follows section 4. Totals need not be arithmetically derived from the model's lines; compare to observed cart_total_inr and visibly flag discrepancies.
confirmation appears exactly with confirmation_seen and has stage=confirmation. The phone shows review immediately and returns one result only when the payment phase ends. Node 23 owns capture triggers and the three-minute user-report fallback. A user report does not become confirmation-page evidence automatically. Secret masking applies to confirmation text; personal details are retained under #71.

### 8.5 abort_task and result unions
```typescript
type AbortTaskInput = {
 code:'no_target_left'|'out_of_stock'|'price_over_cap'|'merchant_off'
     |'site_blocked'|'user_declined'|'cannot_proceed';
 reason:string;
};
type AbortTaskResult = {task_status:'failed';code:AbortTaskInput['code']};
type BuyingClientToolName = 'start_purchase_task'|'browser_step'|'confirm_listing'
                         |'request_handoff'|'stop_at_payment';
type BuyingPhoneResult = StartPurchaseTaskResult|StepResult|ConfirmListingResult
                       |RequestHandoffResult|StopAtPaymentResult;
```
Abort reason 1..200; it runs in Worker and exposes task state, not a client tool command. Select a result schema by the persisted call name; the structural union alone cannot distinguish all short result shapes. Browser observations/results never become raw public history.

## 9. Buying negotiation, task ownership and wire extensions
These are new interfaces for nodes 07/10/14/19. They are not claimed to exist in phase 1.

### 9.1 Negotiate before using new frames
The upgraded server may add `agent:{protocol:1,contracts:ContractId}` to session_ready only when this environment has the buying implementation gates enabled. App sends new fields only after seeing that advertisement. The phase-1 app's parseSessionReady reads known fields and ignores the extra advertisement; verify this exact old-client fixture when adopting strict shared schemas. The upgraded strict session_ready schema declares agent optional, so extraction does not accidentally reject the advertisement.
```typescript
type AgentHello = {protocol:1;contracts:ContractId;executor_id:ExecutorId;task_id?:TaskId};
type BuyingResume = {type:'resume';last_seq:Seq;turn_id?:ClientTurnId;agent:AgentHello};
type AgentAgreement =
 | {status:'ready';contracts:ContractId}
 | {status:'contract_mismatch';contracts:ContractId};
type BuyingResumeComplete = {
 type:'resume_complete';replayed_through:Seq;resume_seq:Seq;
 turn:{turn_id:ClientTurnId;status:TurnStatus}|null;
 agent:AgentAgreement;task:TaskState|null;
};
```
ExecutorId is generated per app installation and signed-in account and stored durably. It is an identifier, not a secret or substitute for bearer auth. If local execution records are lost, generate a new ExecutorId; never silently claim to retain their history.
- Exact name/major/hash match is required for ready. Mismatch allows ordinary chat but no task grant or device call. It shows “Update the app to use buying”.
- The Worker learns user/chat/session only from the existing authenticated route/attachment. task_id in AgentHello is a reference to restore, not permission to claim another task.
- An owned existing task bound to the same ExecutorId may attach to the new authenticated connection after resume; atomically replace/fence its old connection. Another ExecutorId can view the safe TaskState but receives no raw pending call. Do not transfer active tasks automatically.
- A normal direct-v1 client that omits agent gets its existing controls and no buying fields/calls. Legacy web gets no buying advertisement, task inputs or device commands.
- Buying delivery is disabled unless nodes 07/10/14/19/21 and the exact contract gate pass. Merely extracting schemas does not turn it on.
- Worker/app strict decoders accept the explicit optional extensions above. This preserves direct protocol=1 while separately versioning agent protocol=1. Unknown versions fail buying negotiation.

### 9.2 Two-stage Start and one executor
When the user presses Start, send:
```typescript
type TaskStartRequest = {
 type:'task_start';request_id:RequestId;task_id:TaskId;tool_use_id:ToolUseId;
 executor_id:ExecutorId;contracts:ContractId;target_id:string;settings:TaskSettings;
};
type TaskStartGranted = {
 type:'task_start_granted';request_id:RequestId;task_id:TaskId;tool_use_id:ToolUseId;
 executor_id:ExecutorId;connection_id:ConnectionId;contracts:ContractId;
 target_id:string;settings:TaskSettings;expires_at:EpochMs;replayed:boolean;
};
```
Validate owner, fresh socket, completed resume, negotiated hash, pending Start call, current target eligibility and settings. Obtain the UserDO one-active-task reservation and commit the ChatDO grant/executor binding before replying. Both operations are idempotent on user+task/request. A crash between them grants no phone permission; retry the same request or expire the reservation. Never claim a distributed atomic transaction across the two DOs.
Persist the normalized request digest. Same request ID and same content returns the committed grant with replayed=true; different content is request_conflict. A competing request/task is task_busy; no navigation. A successful grant pins target/settings and expires at the original fixed Start wait deadline (10 minutes from initial Start call), not 10 minutes from a retry.
TaskState for a granted-but-unfinished Start additionally includes:
```typescript
type StartGrantSnapshot = {request_id:RequestId;target_id:string;expires_at:EpochMs};
// Referenced by TaskState.start_grant above.
// Present exactly while status='created' and a grant is committed.
```
After an initial replayed=false grant, the designated phone persists a receipt for request_id before loading the approved URL. Then it persists and sends the started tool result with first PageSnapshot. No other phone loads the target.
Recovery: cached started result is resent unchanged. An in-process first load continues once, not twice. After a process restart or a replayed grant with uncertain/missing receipt, do not repeat the load/cart-add; cancel Start safely and require a new task after observation/user review. The old automatic reload rule does not apply to Amazon cart-add.
On the valid started result, ChatDO verifies the grant/settings/target/hash, completes the Start wait, sets running and creates the next run. Cancel/mismatch/expiry releases the reservation and finalizes the task; a late started result cannot revive it. Runtime compensation/reconciliation belongs to node 14.

### 9.3 Delivery and task updates
```typescript
type DeviceDelivery = {
 type:'tool_use';seq:Seq;block:ToolUse;
 agent:{task_id:TaskId;executor_id:ExecutorId;connection_id:ConnectionId;contracts:ContractId};
 pending?:true;
};
type TaskStateFrame = {type:'task_state';task:TaskState};
type BuyingTurnEnd = {type:'turn_end';turn_id:RunId;seq:Seq;resume_seq:Seq;
                      reason:'completed'|'waiting_tool'|'aborted'|'error'|'limit'};
type BuyingControl =
 | {type:'heartbeat';task_id:TaskId}
 | {type:'abort';turn_id:RunId}
 | {type:'cancel_step';task_id:TaskId;tool_use_id:ToolUseId}
 | {type:'queued';turn_id:ClientTurnId;position:number};
```
DeviceDelivery is sent only to the current designated connection after durable assistant/call/wait writes. `block.name` must be a device capability, block.input must parse for that name, task/hash/connection must match the active binding, and the task must permit that tool. A first live delivery omits pending; a live redispatch has pending=true. Historical replay never contains DeviceDelivery.
Start tool cards go only to buying-ready authenticated clients; first valid grant wins. Safe TaskState updates go to authorized buying-ready owner sockets, including non-executing phones. Use revision to discard older snapshots; task_state never commands execution. Raw device inputs, screenshots and observations do not go to observer sockets.
On a device wait, DirectTurnStatus may use waiting_input, with TaskState.pending identifying phase=device. No client infers a human answer or starts a new call solely from that status.
Frame directions are fixed: heartbeat and abort are app→Worker; cancel_step and queued are Worker→app. Reject frames sent in the wrong direction. Heartbeat is sent every 60 seconds while foregrounded with a nonfinal task. Only the task's current bound executor can renew its eligible device wait. Renewal is now+30 minutes, at most once per 20 seconds, and never revives an expired/final task or extends auth. Start wait is fixed and cannot be renewed. A valid task with no eligible wait is a no-op. An unknown/final referenced task returns task_not_running with no unrelated task details.
Abort can come from any currently authenticated owner socket and references the active RunId; it does not need executor ownership. Node 10 serializes Stop with results/expiry, sends cancel_step to the bound executor and waits at most 5 seconds before the unknown cancellation outcome. No active matching run means no-op. Queued position is an integer ≥1.
Every send/mutation reuses existing auth/owner/expiry guards. Session refresh reconnects and resumes; it neither resets task deadlines nor starts a replacement task. One existing alarm services run recovery, socket expiry, initial resume, tool expiry and cancellation. Extend wait classification consistently; a device wait must not be failed by the legacy server-wait cleanup.

## 10. Result admission, acknowledgement and recovery

### 10.1 Exact device result envelope
```typescript
type BuyingToolResultFrame = {
 type:'tool_result';turn_id:ClientTurnId;tool_use_id:ToolUseId;
 agent:{task_id:TaskId;executor_id:ExecutorId};
 content:[{type:'tool_result';tool_use_id:ToolUseId;
           content:[{type:'json';json:BuyingPhoneResult}]}];
};
type ToolResultAck = {
 type:'tool_result_ack';turn_id:ClientTurnId;tool_use_id:ToolUseId;
 disposition:'accepted'|'duplicate'|'late_recorded'|'rejected';
 result_seq:Seq|null;
 code?:'invalid_tool_result';
};
```
An ordinary MCQ answer retains the current envelope without agent. Buying Start/device results require agent. Server checks fresh authenticated socket identity, chat ownership and the persisted call before any result mutation. A still-pending granted Start or device result requires the currently bound executor and connection. A retry/late result for a closed call instead checks that call's persisted original executor identity; it does not require the task still to be active and cannot regain execution rights. Before any Start grant, an authenticated buying-ready owner may cancel the pending Start without navigating; serialize that cancellation against granting. Once a grant exists only its executor may submit Start outcomes. A local contract failure after a grant may report contract_mismatch under that same binding. The submitting ClientTurnId is a delivery/dedup ID; it does not replace the original run ID for a device continuation.
Select the payload schema by the persisted tool name. All nested call IDs must match; start results must match their grant. No phone can send server results, arbitrary json, a server-data-tool result, display acknowledgement or another task's result.
Validation/write order:
1. Enforce auth/expiry/resume, byte cap, outer strict schema and chat ownership. Rejections here mutate nothing.
2. Resolve the call and durable outcome, then check the applicable current/historical executor binding described above. Check the ClientTurnId's stored submission digest before changing anything. Reject an unknown call without a ledger write.
3. Structural + call-context validation of a genuinely pending result. On invalid payload for this known authorized call, atomically close it once with ServerToolResult invalid_result and emit rejected ACK plus a sanitized error. Never keep waiting forever for that malformed result.
4. For a valid pending result, atomically commit ledger close and result row, complete/requeue the owning run according to capability, and persist the submission receipt. Send accepted ACK only after commit.
5. A retry of the same normalized content under the same ClientTurnId returns duplicate (or the original terminal rejection/late disposition), with no new row/run/charge. Reusing an ID for different content is turn_conflict; no mutation.
6. A result after a synthetic close is a late result. Validate its original result schema/call context before storing any content; an invalid late payload produces invalid_tool_result without changing the existing outcome or creating a note. For a valid payload, store at most one model-only note for the call, under node 07's policy, then late_recorded ACK. Never create a second tool result or revive the task. A later different late payload does not overwrite the first note.
7. A different submission ID repeating an already accepted identical call result is duplicate. Different content for an already accepted call is result_conflict; no replacement.
ACK result_seq is the persisted outcome/note sequence when available, otherwise null. code is present exactly for disposition=rejected. The ACK itself does not advance resume_seq. `BuyingErrorCode = ChatErrorCode | 'invalid_tool_result' | 'result_conflict' | 'task_busy' | 'task_not_running' | 'executor_mismatch' | 'contract_mismatch' | 'request_conflict'`. Only negotiated sockets receive a buying error frame: `{type:'error',code:BuyingErrorCode,message:string,turn_id?:RunId,request_id?:RequestId,task_id?:TaskId,tool_use_id?:ToolUseId}`. Echo only validated owned identifiers; task_start errors include its request_id, result errors include its submission turn_id and call ID. Unknown or unauthorized identifiers are not echoed. All messages use fixed sanitized copy capped at 300 units.
The canonical digest uses JCS on the normalized logical result (task/call/executor IDs and payload), before model-envelope nonce substitution. It excludes transient connection IDs and server timestamps. Existing stored chat rows keep their compatibility rules; do not retroactively rewrite them to manufacture digests.

### 10.2 Phone durable records
Node 19's local ledger key is `(signed_in_user_id, chat_id, tool_use_id)`, not tool_use_id alone across all chats/accounts. It stores task_id, pinned contract hash, executor_id, normalized call digest, receipt time, execution state, result bytes, client submission UUID and server acknowledgement. Start-grant receipts use the same namespace with request_id.
- Persist receipt before the first side effect.
- Persist result and submission UUID before first send.
- A send only changes local “sent” diagnostics; only ACK marks server acknowledgement.
- Retry only after auth/resume/executor rebind, with exactly the same logical frame and ClientTurnId. Do not retry rejected payloads.
- A different input under an existing call ID is a conflict, never a second action.
- Retain unacknowledged records until reconciled. Final acknowledged task records remain locally for 7 days, then may be pruned; the Worker still deduplicates results for retained chat history. Signing out fences execution and isolates records from the next account.
This defines the boundary and retention minimum. Node 19 implements the SQLite schema/transactions; node 07 implements durable server closure.

### 10.3 Recovery matrix
| Situation | Required behavior |
| --- | --- |
| Historical replay includes an old action summary | Display only. No native call and no automatic tool result submission from the replay frame. |
| First live device delivery, no ledger record | Validate authority/input; persist receipt; execute once. |
| Duplicate live delivery while same-process execution is active | Attach to the existing execution/result; never start a second invocation. |
| Live pending redispatch, complete cached result | Resend original result/submission UUID; wait for durable ACK. |
| Receipt exists but process restarted before result commit | No repeat action. Observe, return unknown for all actions whose effects cannot be proved, and retain known durable outcomes. |
| Pending redispatch, no receipt or local storage lost | No repeat action. Fresh observation plus outcome_unknown/recovery_without_receipt; model may plan a new call after observing. New ExecutorId cannot take over automatically. |
| Result committed, ACK lost | Retry same result/UUID; receive duplicate ACK; no extra run/result/quota. |
| Result races timeout/Stop | One server transaction wins. The other path becomes duplicate or one late note. |
| Socket token expires during an accepted call | Protected sends/answers stop on that socket. Persist call outcome; refresh/resume/rebind and deliver the same result. Auth renewal does not renew task expiry. |
| Another phone/account tries to answer or execute | Fail identity/binding checks before mutation. Safe owner observers may see task state; never the executable payload. |
| Worker/HTTP response lost after possible external effect | Record uncertainty; do not equate the missing response with no effect. Future mutating HTTP executors require durable receiver deduplication. |

## 11. Observation format v1

### 11.1 Envelope and exact grammar
Observations use LF, no CR and no trailing LF. Page-derived content is inside `<<PAGE>>` and `<</PAGE>>` lines. Code-owned action outcomes are outside in [last]. Empty observation is allowed only for withheld=user_control.
```text
observation = page-block [ LF last-section ] ;
page-block = "<<PAGE>>" LF page-line LF [view-line LF] [dialog-line LF]
             {blocking-block} content-block [offscreen-line LF]
             [frames-block] [extract-block] signals-line LF "<</PAGE>>" ;
page-line = "[page] host=" STR " path=" STR " stage=" STAGE
            " tab=" TABIDX " tabs=" TABCOUNT " title=" STR ;
view-line = "[view] screen=" INT " screens=" INT " size=" INT "x" INT " scrolled=" PCT ;
dialog-line = "[dialog] kind=" DIALOG " text=" STR [" default=" STR] ;
blocking-block = "[blocking] kind=" LAYER " label=" STR " covers=" PCT LF {item-line} ;
content-block = "[content] items=" INT [" truncated=" INT] LF {item-line}
              | "[content] unavailable reason=" UNAVAILABLE LF ;
item-line = element-line LF {option-line LF} | static-line LF ;
element-line = "  " ["*"] REF " " ROLE " " STR {" " ATTR} ;
option-line = "    option " STR [" selected"] ;
static-line = "  heading " DIGIT1TO6 " " STR | "  text " STR | "  img " STR
            | "  list " STR " items=" INT " loaded=" INT ;
ATTR = "checked" | "selected" | "disabled" | "required" | "expanded" | "collapsed"
     | "value=" STR | "field=" FIELDCLASS
     | "pos=" ("sticky_top"|"sticky_bottom"|"fixed") | "options=" INT ;
offscreen-line = "[offscreen] above=" INT " below=" INT [" landmarks_below=" STRARRAY] ;
frames-block = "[frames]" LF {"  frame origin=" STR " class=" FRAMECLASS " covers=" PCT LF} ;
extract-block = "[extract] index=" ACTIONIDX " chars=" INT LF {"  text " STR LF} ;
signals-line = "[signals]" {" " SIGNAL} ;
last-section = "[last] " ("actions=" INT " took_ms=" INT [" takeover_ms=" INT]
              | "rejected=" REJECTREASON | "server=" SERVERCAUSE " actions=" INT)
              {LF result-line} [LF note-line] ;
result-line = "  " ACTIONIDX " " ACTIONTYPE [" ref=" REF | " target=" STR] " " STATUS
              [" reason=" REASON] [" ref_hint=" REF] ;
note-line = "  note " STR ;
STR = one JSON string literal, transformed by the string rules below ;
STRARRAY = "[" [STR {"," STR}] "]" ;
DIGIT = "0"|"1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9" ;
NONZERO = "1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9" ;
DIGIT1TO6 = "1"|"2"|"3"|"4"|"5"|"6" ;
INT = "0" | NONZERO {DIGIT} ; NUM = INT ["." DIGIT [DIGIT]] ;
PCT = INT "%" ; REF = NONZERO {DIGIT} ;
TABIDX = "0"|"1"|"2" ; TABCOUNT = "1"|"2"|"3" ; ACTIONIDX = "0"|"1"|"2"|"3" ;
DIALOG = "alert"|"confirm"|"prompt"|"beforeunload" ;
LAYER = "bottom_sheet"|"modal"|"banner"|"app_wall"|"overlay" ;
FRAMECLASS = "payment"|"login"|"challenge"|"other" ;
UNAVAILABLE = "dialog_open"|"loading"|"process_terminated"|"budget" ;
REJECTREASON = "invalid_call"|"contract_mismatch"|"no_running_task" ;
SIGNAL = "cart_count=" INT | "price_inr=" NUM | "cart_total_inr=" NUM
       | "commit_method_selected=" METHOD | BOOLKEY "=" ("true"|"false") ;
```
METHOD is the exact commit_method_selected enum. STAGE/FIELDCLASS/ACTIONTYPE/STATUS/REASON/SERVERCAUSE are the closed enums above; BOOLKEY is a boolean Signals key. ROLE excludes option in element-line. Percent is 0..100. INT counters fit safe integer bounds; refs use Ref bounds. signal keys occur in the declaration order of Signals, never duplicated.
The [last] renderer for a server-only synthetic result is a separate model text fragment using last-section alone; it is not a PageSnapshot and does not pretend a page was observed.

### 11.2 Strings, secrets and page boundaries
Every page-derived title/label/text/path/host/dialog/frame origin is a JSON string. Escape JSON quotes/backslashes/control characters. Replace page-originated "<" with "‹" and "{" with "｛" before rendering; reverse those two substitutions only for matching a model-selected visible string against the local DOM. This is not an authorization or injection-proofing guarantee.
Mask secret-bearing values before serialization. The only generated redaction marker is `{{secret}}`, inserted by trusted code after page-character substitution. Ordinary names, addresses, phones, emails and delivery pins stay visible as required by #71/#72. Never substitute addr.* or pii:* placeholders. A page's fake secret marker is escaped, not trusted.
Secrets include passwords/OTPs/card numbers/CVV/payment credentials/UPI PIN/PAN/Aadhaar, cookies/session tokens and secret URL parameters. Their values must not enter field values, text, labels, extraction, dialog defaults, screenshots or logs. When a field cannot be safely classified/read, omit its value and require handoff; the model does not fill it.
Labels/titles: ≤120 units; static text line ≤300; dialog text ≤500; extraction total ≤4,000. Truncate at a valid Unicode boundary and end with ….
[page] matches sanitized snapshot URL/stage/tab. [view] is present only when the runtime can read the page; screen/screens are ≥1. Blocking layers are ordered top first, at most 8 layers, 30 item lines each. Combobox options ≤20. Cross-origin frames are opaque boxes without actionable refs, at most 10. Landmarks ≤5, each ≤40 units.
[content] contains visible uncovered items in reading order; items counts item entries, not nested option lines. Hidden text is excluded. An open JS dialog makes content unavailable reason=dialog_open. Unlike the old spec, other safely known Signals need not be erased merely because a dialog is open; dialog_open=true must be present.
Only code-generated [last] and note content sits outside the page envelope. Validate it against structured ActionResult; do not copy page text into detail/note.

### 11.3 Size budgeting and unavailable pages
Budget the fully JSON-encoded result, not just observation.length. Escaped text can exceed 64 KiB even when it is under 16,000 code units.
Prune in this order: extraction text from the end; content static text/images from the end; content elements with their option lines from the end; landmarks. Keep content counts/truncated and observation_meta.omitted_items accurate. Never emit a half line, broken string or dangling surrogate.
If the remaining mandatory/blocked content still cannot fit, emit a minimal valid snapshot with page metadata, content unavailable reason=budget, bounded Signals and code-owned [last]. Set observation_meta={format:1,truncated:true,omitted_items:N,fallback:'budget'}. Do not omit a known commit/challenge signal to make the model think the page is safe. The executor refuses further side effects until a useful fresh observation or user handoff.
For loading/process termination use the corresponding fallback. For user control use withheld, empty observation and no new page-derived data. On return to agent mode, observe again before the next action.
When storing a validated phone result for model context, replace the two exact envelope lines once with an opening `<page-data nonce="N">` and a closing `</page-data>`. N is 16 random hex characters. Keep the serialized stored wrapper stable on later model calls; retain the original wire digest for dedup. Do not wrap twice or use an invalid XML-like closing tag with attributes.

### 11.4 Three complete observation examples
Example A: successful add-to-cart, then stop because a blocking layer appeared.
```text
<<PAGE>>
[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Example Whey 2 lb"
[view] screen=1 screens=4 size=393x659 scrolled=0%
[blocking] kind=bottom_sheet label="Added to cart" covers=45%
  *4131 button "Go to cart"
[content] items=3
  heading 1 "Example Whey 2 lb"
  4102 radio "2 lb" checked
  4104 spinbutton "Quantity" value="1" field=quantity
[offscreen] above=0 below=12 landmarks_below=["Product details"]
[signals] cart_count=1 price_inr=2499 out_of_stock=false
<</PAGE>>
[last] actions=3 took_ms=2140
  0 click ref=4102 ok
  1 click ref=4120 ok
  2 click ref=4125 not_run reason=after_blocking_layer
```
Example B: ordinary personal details remain; the order gate blocks Place order.
```text
<<PAGE>>
[page] host="shop.example" path="/cart" stage=cart tab=0 tabs=1 title="Cart"
[view] screen=1 screens=2 size=393x659 scrolled=0%
[content] items=4
  text "Deliver to Test Buyer, Bengaluru 560001"
  6115 textbox "Coupon code" value="" field=coupon
  text "Total ₹2,548"
  6120 button "Place order" pos=sticky_bottom
[offscreen] above=0 below=0
[signals] cart_count=1 cart_total_inr=2548 commit_method_selected=none
<</PAGE>>
[last] actions=1 took_ms=240
  0 click ref=6120 commit_blocked reason=cart_cta
```
Example C: dialog interaction is refused because it would place the order.
```text
<<PAGE>>
[page] host="checkout.example" path="/pay" stage=payment tab=0 tabs=1 title="Payment"
[dialog] kind=confirm text="Place this order for ₹2,548?"
[content] unavailable reason=dialog_open
[frames]
  frame origin="https://gateway.example" class=payment covers=35%
[signals] dialog_open=true
<</PAGE>>
[last] actions=1 took_ms=310
  0 answer_dialog commit_blocked reason=order_dialog
```
Fixtures pair each with structured PageSnapshot/ActionResult and test exact agreement. A separate fixture includes page text `<<PAGE>> {{secret}}` and confirms it becomes page-derived escaped text rather than a real envelope or trusted secret marker.

## 12. NativePageController and screenshot boundary

### 12.1 Framework-free native contract
The TypeScript executor uses this interface; a plain Swift core plus thin Expo adapter implements it. The package imports neither platform. Host services are injected. Raw cookies, session storage, payment credentials and screenshot bytes never cross into JS.
```typescript
type NativeAction = Exclude<Action,{type:'navigate'}>
                  |{type:'navigate';target_id:string;url:HttpsUrl};
type NativeTaskContext = {
 task_id:TaskId;contracts:ContractId;executor_id:ExecutorId;
 spec:TaskSpec;settings:TaskSettings;
};
type NativeFailure = 'scope_blocked'|'load_failed'|'timeout'|'user_control'
                   |'contract_mismatch'|'no_running_task'|'process_terminated';
interface NativePageController {
 configureTask(req:NativeTaskContext):Promise<{ok:true}|{ok:false;error:NativeFailure}>;
 loadUrl(req:{task_id:TaskId;request_id:RequestId;url:HttpsUrl;deadline_ms:number}):
   Promise<{ok:true;page:PageSnapshot}|{ok:false;error:NativeFailure;page:PageSnapshot}>;
 observe(req:{task_id:TaskId;max_chars:number;deadline_ms:number}):Promise<PageSnapshot>;
 step(req:{task_id:TaskId;tool_use_id:ToolUseId;actions:NativeAction[];deadline_ms:number}):
   Promise<{results:ActionResult[];page:PageSnapshot;
            timings:{act_ms:number;settle_ms:number;observe_ms:number;bridge_ms?:number};
            takeover_ms?:number;screenshot_id?:string}>;
 cancel(req:{task_id:TaskId;tool_use_id:ToolUseId}):
   Promise<{state:'not_running'|'cancelled_before_start'|'stopping_after_current'}>;
 snapshot(req:{task_id:TaskId;tool_use_id:ToolUseId;width_px:number;
               purpose:'step'|'order_confirmation'}):
   Promise<{ok:true;screenshot_id:string}|
           {ok:false;error:'stage_not_allowed'|'user_control'|'failed'}>;
 clearTask(req:{task_id:TaskId}):Promise<{ok:true}>;
 getMode():Promise<'agent'|'user'>;
 onModeChange(listener:(mode:'agent'|'user')=>void):()=>void;
}
```
configureTask is called only from the validated server grant; it installs immutable target/scope/cap context in native memory. It does not navigate. Mismatched task/hash rejects subsequent operations. Native code enforces scope/order/secret gates itself; a TS call is not a bypass.
loadUrl is code-only for the granted initial URL or an explicitly authorized recovery. request_id participates in the phone's receipt-before-effect record. Do not use it to retry an uncertain cart-add. deadline_ms 1,000..30,000.
observe max_chars 1,000..16,000, deadline 500..10,000. step uses 1..4 NativeActions and deadline 1,000..30,000. These are relative durations at receipt, not device/server wall-clock timestamps. The remaining call deadline caps all action/settle/observe work.
The executor resolves `navigate.target_id` against the pinned TaskSpec and passes both target_id and its URL; native checks that pair against the same pinned targets and approved scope, and echoes target_id in ActionResult. Raw model URLs cannot reach loadUrl/step.
Controller uses the active tab; tab IDs remain internal to the adapter. User-mode step does not start actions. A takeover during an action completes or reports uncertainty for that action, refuses the remaining actions, and withholds new page data. After onModeChange(agent), observe and send one completed result. Stop may send a withheld result immediately; no extra page read is needed.
Bridge failures are mapped to typed failures/unknown outcomes, never swallowed or retried as a second effect. configure/clear/cancel are idempotent. Concurrent step calls for one task fail before effects; duplicate tool IDs return existing native progress/result where available.
snapshot captures/masks/uploads inside Swift and returns only the opaque ID. A 1x viewport JPEG is sufficient; full-page screenshot stitching is not required by this contract.

### 12.2 Upload contract
Future Worker endpoint: `POST /v1/agent/screenshots`, bearer auth, `Content-Type:image/jpeg`, `X-Chat-Id`, `X-Task-Id`, `X-Tool-Use-Id`, `X-Executor-Id`, `X-Agent-Contracts` (the contract hash) and `X-Capture-Purpose` (`step|order_confirmation`). No user_id or proxy credential. The native upload adapter obtains the current access token through the same refresh coordinator; credentials are never put in URLs or returned to page JS.
Request body is the masked JPEG, at most 307,200 bytes; width 320..430 pixels, height 1..2048. Validate encoded signature and decoded dimensions, stream/size cap before full buffering, and authenticated user/chat/task/call ownership. For purpose=step, require an authorized pending browser_step containing screenshot. For purpose=order_confirmation, require the bound executor's pending stop_at_payment call and node 23's authorized confirmation-capture flow after the user has acted; it is not permission to capture payment or login. Accept at most one successful image per call/purpose; idempotent repeat of identical bytes returns the original object ID. Different bytes after successful upload are screenshot_conflict.
Success `201 {screenshot_id,expires_at:IsoTime}`; repeat may return 200 with the same body. Errors: 400 invalid image/headers, 401 auth, non-disclosing 404 inaccessible task/call, 409 screenshot_conflict, 413 size, 429 limits, 503 storage outage. Fixed sanitized messages only.
Native blocks capture during login/payment, user control, or any view containing an unmasked secret. Mask secret regions before upload; do not rely on a server-side OCR cleanup. Other stages remain eligible under #71, including secret-masked confirmation text/image where node 23 requires it.
Node 14's storage adapter must return an opaque ID, private owner/chat/task metadata and expiry; model image retrieval is server-mediated and authorized, never a permanent public URL. Delete image bytes no later than 24 hours after upload, including abandoned/orphan uploads. Node 34 separately governs legal/processing-log retention; this spec makes no claim about those obligations. Screenshot IDs in results cannot reference another chat's upload.

## 13. Golden fixtures and conformance

### 13.1 Contract fixture format
```typescript
type ContractFixture = {
 fixture_id:string;schema:string;valid:boolean;input:JsonValue;
 context?:{tool_name?:string;call_input?:JsonObject;task?:TaskSpec;executor_id?:ExecutorId};
 expected?:JsonValue;
 error?:{path:string;rule:string};
};
type GoldenFixture = {
 fixture_id:string;contract:'agent-contracts@1';kind:'observe'|'step';
 page:{html_path:string;source:'authored'|'captured';url:HttpsUrl;
       viewport:{width:number;height:number};ref_seed:number};
 setup?:{scroll_y?:number;user_mode?:boolean;
         open_dialog?:{kind:'alert'|'confirm'|'prompt';text:string}};
 observation:string;expected_actions?:Exclude<Action,{type:'navigate'}>[];
 expected_results?:ActionResult[];expected_observation_after?:string;
};
```
fixture_id matches `[a-z0-9-]{3,64}` and is unique. Schema names must resolve to a registered export. Negative fixtures include the invariant ID and one JSON-pointer path, not unstable library error prose. Positive fixture expected defaults to exact JCS equality with input; normalization is explicit in the fixture.
Golden html_path is a relative path under the fixture folder: no absolute paths, traversal or symlinks. The fixture is self-contained; captured pages have secrets removed. All named people/contact values are synthetic. There is no vault field. viewport dimensions positive integers ≤4096, default fixture 393×659; ref_seed Ref. One-page fixtures do not navigate.
Compare observations after replacing only numeric scrolled/covers percentages with a wildcard. Ref IDs, content order, names, status/reasons, signals and truncation counts must match. Result comparisons ignore ms/detail only. Do not normalize away missing blocks, different IDs or privacy violations.
Contract examples live inside the hash. Full HTML fixtures live in kyaloon-app's fixture tree outside the hash. Node 16 runs the latter in Playwright WebKit and real WKWebView; node 06 supplies at least one authored page and the schema/normalization harness without claiming browser parity is already proved.

### 13.2 Required test corpus
Each action and each control tool needs an accepted fixture and one fixture for every refinement. Include:
- All 12 actions, every reason/status pair, task state, control frame and result branch.
- Five actions; missing/61-unit status_line; unknown action/key; slot input; invalid money/UUID; lone surrogate; ambiguous scroll/wait; wrong task/target.
- Result with wrong count/index/type/ref; empty results without rejected; recovery unknown suffixes; invalid after_* at index zero; impossible host-approved outcome.
- MCQ reordered/missing/extra questions; duplicate/wrong options; two selections for single-select; valid skipped answers; nested tool ID mismatch.
- Fake client server-result/source, forged device executor, unexpected render_ack, and data-tool result from mobile.
- Over-limit input text, mentions, 64-KiB UTF-8 frame, oversized escaped observation, bounded fallback, malformed PNG masquerading as JPEG and wrong-owner screenshot ID.
- The three observation examples; literal fake envelope/secret marker; actual secret masking; ordinary personal data retained; dialog; unavailable process; user-control withholding.
- Existing display cards including comparison product extras and rubric_version; old server tool history with and without activity; unknown legacy tool rendered safely with no dispatch.
- Direct normal-chat client without agent; exact hash match; mismatch; unsupported agent version; legacy web; old/new socket attachments through rolling deployment.
- Two phones race Start; lost grant; repeated grant; first receipt before load; uncertain Amazon cart-add recovery; one-task-per-user reservation failure/retry.
- Result/ACK lost at each boundary; timeout/Stop races; changed result under same ID; duplicate under another ID; exactly one late note.
- Resume during a mutable row, multiple text blocks at the same seq, activity status update at the same seq, invalid cursor rebuild, task snapshot revision ordering.
A fixture is not evidence that an actual native effect is safe. End-to-end tests inject crashes before/after each durable write and native dispatch, then check action counters and both ledgers.

### 13.3 Stable contextual invariant IDs
Implement these named rules in the pure package and reference them in fixtures. Runtime integration checks use the same IDs but remain owned by the implementing nodes.
- I01 `tool_ids_agree`: outer/nested/payload IDs and the persisted call match.
- I02 `human_answer_matches`: questions, ordering, options and multiplicity match the pending MCQ.
- I03 `action_batch_order`: action count, terminal navigation, first-only dialog and screenshot/extract counts.
- I04 `result_matches_call`: count/index/type/ref/target echoes, rejected empty result and permitted status/reason pairs.
- I05 `result_execution_order`: normal prefix/suffix order and explicit recovery exceptions.
- I06 `snapshot_agrees`: stage, URL, tabs, signals, action summary and observation grammar agree.
- I07 `snapshot_visibility_budget`: withholding, fallback, secrets, Unicode and encoded byte caps.
- I08 `target_eligible`: price provenance, pack/availability/policy, URL entry and target membership.
- I09 `task_caps_consistent`: settings cannot raise server caps; task/target IDs and final-state fields agree.
- I10 `control_result_matches`: Start grant, listing verdict, handoff approval/host and payment confirmation branches match the original call.
- I11 `agent_negotiated`: exact protocol/hash, task-pinned version and native compatibility.
- I12 `executor_authorized`: live designated connection for pending work; historical executor for a closed-call retry/late report; explicitly permitted pre-grant cancellation.
- I13 `submission_idempotent`: same submission/call digest, one committed outcome and terminal ACK disposition.
- I14 `replay_non_executable`: history cannot dispatch actions; pending redispatch consults the local ledger.
- I15 `native_request_scoped`: native context, target/URL pair, mode, scope and order/secret gates.
- I16 `screenshot_owned`: authorized pending call, matching executor/hash, image bounds, idempotency and expiring private ownership.
Every context validator returns all applicable failures in stable rule/path order. Where a contextual check needs runtime state, the package accepts an immutable fact object; it does no database/network/native reads. The runtime loads authoritative facts and enforces the transaction/fencing rule. Pure fixture success alone is not proof that runtime state was fetched or committed correctly.

## 14. Adoption, migration and rollback

### 14.1 Work sequence
1. **Contract-only release:** add the pure package, generation/lock tooling, fixtures, facades and selected-release CI. No feature flag changes. Build all three consumers.
2. **Preserve existing chat:** replace duplicate phase-1 schemas through adapters; validate existing fixtures and projection. Keep historical display compatibility. Tighten MCQ result validation with its client tests. Do not enable browser tools.
3. **Server integration:** nodes 07/10/14 add durable calls, task/executor binding, task-start grant, ACKs, all deadlines, public projection and per-capability result validation. Use the next free DB migration after 0004. Keep buying advertisement disabled.
4. **Phone/native integration:** nodes 12/13/19/21 add receipt/result/ACK ledger, native contract, capability routing, task state, heartbeat, Stop and recovery. Match the pinned hash. Update any strict activity parser before sending replay flags.
5. **Legacy compatibility:** node 11 forwards supported ordinary-chat fields without restoring tool execution. It must not forward raw buying device commands into web cards. Add fixtures for retained HTTP/history paths.
6. **Enable buying in staging:** only after contract tests, crash/replay/ownership tests and native S3 pass. Record the exact Worker/app/native contract release and flags. Real signed-in-device tests cover refresh, background, disconnect, process death and multiple connections.
7. **Production enablement:** promote compatible runtime and app versions with hash gates. Direct HTTP phase 2 and web cutover remain separately gated; neither is silently bundled into node 06.
Implementations consume this contract; they do not copy a second independently edited schema. This is a work sequence for the dependent nodes, not a claim they are included in the node-06 code delivery.

### 14.2 Rollout matrix
- Old app + new Worker: normal chat works; no agent hello, no buying delivery.
- New app + old Worker: no agent advertisement, no new buying frames; normal chat works.
- New app + new Worker with mismatched buying hash: normal chat works, buying disabled with update message.
- Matching app/Worker but native module mismatch: app refuses buying before grant; no navigation.
- Matching app/Worker/native: eligible for staging/production gates; matching alone is not enablement.
- Legacy web + upgraded Worker/proxy: ordinary chat/history/activity still work, no raw phone command.
An active task pins its hash and executor. Upgrade/rollback may not reinterpret a stored call under a new schema. Keep the pinned decoder/runtime or stop the task, synthesize uncertainty for unresolved effects and return to user control. No automatic merchant action replay during downgrade.

### 14.3 Rollback
Disable new buying grants/advertisement, fence new device dispatch, cancel or safely settle active calls and preserve outcome/receipt records. Keep ordinary chat and the existing direct authentication boundary. Do not roll back to proxy execution for server tools. Do not delete applied additive migrations or ledger data.
A transport disconnect is not a reliable task kill. The runtime must explicitly fence task dispatch and schedule pending deadline cleanup. UI shows a recoverable unavailable state; unresolved external effects remain unknown until observed/reconciled.

## 15. Acceptance criteria and definition of done
Each row is a measurable gate. Node 06 is complete when its owned rows pass and dependent rows have fixtures/contracts and named implementation owners. Buying launch additionally requires the dependent runtime rows.
| ID | Acceptance criterion | Owner / evidence |
| --- | --- | --- |
| AC01 | Canonical and both mirrors have identical manifest/hash/lock. Editing one byte fails C1/C4. | 06: CI fixture |
| AC02 | Regeneration from the pinned authored commit is byte-identical; no lock/hash self-reference. | 06: generation test |
| AC03 | Every named schema and invariant has positive/negative coverage; malformed input cannot be silently stripped into a valid effect. | 06: corpus registry check |
| AC04 | Worker, app and RealDose import/build without a platform dependency in the package. Swift passes primitive/action/result fixtures before native integration. | 06/12 |
| AC05 | Existing chat control/projection fixtures pass with no buying negotiation; old cards retain their data. | 06 contract tests; 19/11 integration |
| AC06 | Activity never invokes a native tool. Executable delivery requires live, negotiated, matching-hash and designated-executor checks. | 06 schemas; 14/19 runtime tests |
| AC07 | Two concurrent Start presses yield one grant and at most one initial load/cart-add; lost/replayed grant never duplicates it. | 14/19/21 S3 counters |
| AC08 | Every accepted browser call closes once. Crash injection around all dispatch/result writes yields one outcome and no blind repeat effect. | 07/19/21 |
| AC09 | ACK loss causes same-ID result retry and no new result/run/charge. A changed result fails without overwriting. | 07/19 |
| AC10 | Replay at an unfinished row restores all text/activity blocks and the latest task revision; no device action executes. | 07/19 |
| AC11 | Malformed/foreign/server-tool client results cannot advance a run. A genuine invalid pending device payload closes once as invalid_result. | 06 validators; 07/14 admission |
| AC12 | Heartbeat renewal leaves earlier JWT/resume/cancel/run deadlines intact; expired/fenced sockets cannot renew or receive protected output. | 07/14 direct scheduler tests |
| AC13 | Task caps, target membership, pack confirmation and scope are checked before effects; order gates remain authoritative. | 06 context validators; 13/14/21 |
| AC14 | Secrets never appear in observation/upload/log fixtures, while ordinary personal details remain. User control sends no fresh page data. | 13/21/07 |
| AC15 | Observation grammar, structured fields and encoded byte cap agree; worst-case Unicode/escaping produces a valid bounded fallback. | 06 fixture/harness; 13 producer |
| AC16 | Screenshot upload enforces pending ownership, image/size/stage gates, idempotency and private expiring storage. | 06 interface; 12/14 runtime |
| AC17 | Every rollout matrix combination passes; mismatch disables buying before navigation without disabling ordinary chat. | 06/14/19/11 |
| AC18 | Disable/rollback fences dispatch and preserves uncertainty/outcomes. No data-tool WebSocket execution returns. | 07/14 release test |
**No unresolved schema choice is delegated to implementation.** The new draft decisions in section 2 are concrete and reviewable. S4 may tune model/cost values through a later versioned change; legal retention and pricing-provider commercial decisions remain in their own nodes. Those do not permit ad hoc wire-shape changes.

## 16. Implementation reference map
Use the pinned revisions in section 1; line numbers from the September audit are not current implementation references.
- Worker `src/direct/frames.ts`: strict direct input and controls → canonical facade plus negotiated buying extensions.
- Worker `src/direct/resume.ts`: stable cursor/public replay → retain barrier; add negotiated task snapshot and replay marking.
- Worker `src/durable-objects/chat-direct.ts`: authenticated admission, result validation, owner checks → task/executor grant and ACK integration.
- Worker `src/direct/scheduler.ts`: existing shared alarm → node 07 adds wait/cancel deadlines.
- Worker `src/wire/frames.ts`, `src/wire/public-content.ts`: model/storage versus public schemas; derive device activity and preserve old server projection.
- Worker `src/llm/tool_specs.ts` and `tool_loop.ts`: shared capability metadata; future buying tools; no parallel handwritten frontend-tool list.
- Worker `src/database/chat-store.ts` and migrations list: node 07/14 durable outcomes/tasks; source already contains 0004_turn_charges.
- App `src/lib/chat/stream/direct-frames.ts`, `DirectChatSession.ts`, `worker-frames.ts`: negotiated controls, replay, ACK and device routing.
- App `src/lib/chat/history-decode.ts` and `reduce-entry.ts`: shared projection behavior; preserve multiple blocks per row.
- App `src/lib/chat/stream/events.ts`: normalized read-only activity versus executable device event.
- Planned app `src/agent/executor.ts` and native controller adapter: contract-bound phone execution. Never edit generated ios/ as the source of truth.
- RealDose `packages/shared/src/agent-contracts/`: mirror/export; `api/src/chat/workerProxy.ts`: legacy adapter only, no executor restoration.

## 17. Review record
This draft consolidates the 2026-10-04 node updates and resolves their remaining interface choices. It removes slot/vault rules, the proxy-only pin channel, universal three-hop hash checks, proxy-data waits, duplicate alarm/turn-quota designs, turn/tool ID equality and executable replay.
It adds explicit ownership before Start, result ACKs, byte-budgeted observations, an exact target/result/native boundary and a rollout matrix. These additions are specification decisions awaiting owner review; no runtime code, database, deployment or live task was changed while writing this page.
The old spec is retained for provenance. Node 07's implementation must use this page's schemas and recovery contracts; any conflicting old frame/example is superseded at that boundary. Node 07 still owns the implementation of durable outcomes and scheduling.
