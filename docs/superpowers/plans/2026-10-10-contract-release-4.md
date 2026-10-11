# Contract Release 4: Browser Parity Actions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the Minis parity browser actions, observation format 2 and the action registry to `agent-contracts@1`, cut release 4, and adopt it in kyaloon-app and RealDose.

**Architecture:** Every schema and validator change lives in `src/contracts/agent-contracts.ts` (kyaloonAI), written test-first in `tests/contracts/*.test.ts`, with fixtures in `src/contracts/examples/*.json`. The release follows node 06 spec 3.3: commit the authored inputs, run `pnpm contracts:generate`, commit the generated files, then pin that output commit in both consumers. The consumers never edit a mirror by hand.

**Tech Stack:** TypeScript, `zod/v4` from `zod@3.25.76`, Vitest (Workers pool), pnpm. Swift logic checks in kyaloon-app (`swift run logic-checks`).

**Spec:** `docs/superpowers/specs/2026-10-10-contract-release-4-design.md` (this branch). Base spec: `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md`.

## Global Constraints

- The package imports only `zod/v4`. Objects are strict. No transforms and no inserted defaults.
- Rule IDs: `I01` to `I16`, plus the new `I17` `action_target_form`. Structural errors keep `shape.<Schema>.<field path>`.
- Limits (spec sections 4 and 5): selector 1..300 units; `match` 1..120; `x` and `y` integers 0..10000; `get_text.max_chars` 100..6000; `find_elements.limit` 1..50; `scroll_and_collect.max_scrolls` 1..20; `execute_js.script` 1..8000; `fetch` at most 20 headers, name `[A-Za-z0-9-]{1,64}`, value 0..500, body 0..16000; cookies 1..20, name 1..128 with no control character, `=` or `;`, value 0..4000, path 1..200 starting with `/`; `user_agent` 1..300; viewport width 320..1920 and height 480..2400.
- Read budgets (spec 7.3): one `[read]` block at most 6,000 units, all blocks at most 8,000 units, one text line at most 300 units.
- `ObservationMeta.format` is the literal `2`. The grammar file is `src/contracts/observation-v2.ebnf`. `observation-v1.ebnf` is deleted.
- The registry table in spec 5.1 is exact: every type, group, read kind, flag, deadline and safety class.
- Mirrors: kyaloon-app `src/agent/contracts/`, RealDose `packages/shared/src/agent-contracts/`. Byte-identical. Only `pnpm contracts:sync -- --write` changes them.
- kyaloonAI and RealDose PRs target `staging`. kyaloon-app PRs target `main`. Merge with a merge commit, never a squash: the mirrors pin the release commit.
- No order gate, stage block or network block (owner, 2026-10-10). The `safety` column is metadata only.

## Review Focus

1. A point target on `get_text` or `press_key` (`{type:'get_text', x:1, y:1}`) must fail `I17`, because those two take only `ref` or `selector`. Test in Task 2.
2. A `[read]` block for an action whose status is not `ok` (a `get_text` that timed out) must fail `I06`. Test in Task 5.
3. Budget edges: a read line of 300 units passes and 301 fails `I07`. A total of 8,000 units over two blocks passes and 8,001 fails. Test in Task 5.
4. `fetch` header names that differ only in case (`Content-Type` and `content-type`) must fail. Test in Task 2.
5. A `navigate.url` on a subdomain of a scope host passes, and a lookalike (`blinkit.com.evil.in` for scope `blinkit.com`) fails `I08`. Test in Task 4.

## File map

| File | Change |
|---|---|
| `src/contracts/agent-contracts.ts` | Sections 5, 7, 8, 11 and the schema table (section 14) |
| `src/contracts/invariants.json` | Add `I17` |
| `src/contracts/observation-v1.ebnf` → `observation-v2.ebnf` | Grammar of spec 7.1 |
| `src/contracts/examples/*.json` | New fixtures. `"format": 1` becomes `2` (55 places in 5 files) |
| `tests/contracts/browser.test.ts`, `observation.test.ts`, `native.test.ts`, `registry.test.ts`, `samples.ts` | Tests |
| `src/contracts/agent-contracts.schema.json`, `contracts.lock.json` | Generated in Task 8 |
| kyaloon-app: `src/agent/contracts/**`, `.github/workflows/agent-contracts.yml`, `modules/agent-browser/ios/Core/Sources/AgentBrowserLogic/ContractTypes.swift`, `modules/agent-browser/golden/*.json` | Task 9 |
| RealDose: `packages/shared/src/agent-contracts/**`, `.github/workflows/agent-contracts.yml` | Task 10 |

---

### Task 1: The action union and the registry

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 7: `BASE_ACTION_BRANCHES`, `Action`, `ActionType`, `SIDE_EFFECT_ACTIONS`)
- Test: `tests/contracts/browser.test.ts`, `tests/contracts/registry.test.ts`

**Interfaces:**
- Produces:
  ```ts
  KeyName: z.enum(['Enter','Tab','Escape','Backspace','Delete','Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown'])
  ReadKind: z.enum(['extract','text','readable','elements','page_info','collect','script','fetch','cookies','tabs','location'])
  CookieInput: strict object (spec section 5)
  ActionType: z.enum([...31 types of spec 5.1, in table order])
  Action: z.union([...39 branches])   // spec section 5
  interface BrowserActionContract { type; group; read_kind: ReadKind | null; side_effect; navigation; settle: 'auto' | 'none'; default_deadline_ms; safety }
  BROWSER_ACTION_CONTRACTS: readonly BrowserActionContract[]   // frozen, spec 5.1 order
  getBrowserActionContract(type: ActionType): BrowserActionContract
  SIDE_EFFECT_ACTIONS: readonly ActionType[]   // derived: rows with side_effect
  ```
  Element fields on an action are optional `ref`, `selector`, `match`, `x`, `y`. Task 2 enforces the one-form rule.

- [ ] **Step 1: Write the failing tests.** In `browser.test.ts`, `it('accepts one valid input of every action type')` parses this table with `parseContract('Action', …)` and expects `ok: true` for each:
  ```ts
  [{type:'navigate',target_id:'t1'},{type:'navigate',url:'https://blinkit.com/prn/x/prid/1'},{type:'go_back'},{type:'go_forward'},{type:'reload'},
   {type:'get_text'},{type:'get_text',selector:'main',max_chars:2000},{type:'get_readable'},{type:'find_elements',selector:'button',match:'ADD',limit:5},
   {type:'get_page_info'},{type:'extract',query:'price'},{type:'screenshot'},{type:'screenshot',full_page:true},
   {type:'click',ref:4},{type:'click',selector:'div[role=button]',match:'ADD'},{type:'click',x:120,y:640,settle:'skip'},
   {type:'input_text',ref:9,text:'560034'},{type:'select_option',ref:3,option_text:'2 lb'},{type:'hover',selector:'nav a'},
   {type:'press_key',key:'Enter'},{type:'press_key',key:'Tab',ref:7},{type:'answer_dialog',accept:false},
   {type:'scroll',direction:'down',screens:2},{type:'scroll',ref:5},{type:'scroll_to_text',text:'Reviews'},{type:'scroll_and_collect',direction:'down',max_scrolls:5},
   {type:'wait_for',dom_stable:true,timeout_ms:2000},{type:'new_tab',url:'https://blinkit.com/'},{type:'switch_tab',index:1},{type:'close_tab',index:1},{type:'list_tabs'},
   {type:'get_cookies'},{type:'set_cookies',cookies:[{name:'gr_1_lat',value:'28.45'}]},{type:'set_user_agent',preset:'desktop'},{type:'set_viewport',width:390,height:844},
   {type:'execute_js',script:'return document.title'},{type:'execute_js',script:'return 1',world:'page'},
   {type:'fetch',url:'https://blinkit.com/v1/x'},{type:'fetch',url:'https://blinkit.com/v1/x',method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},
   {type:'get_location'}]
  ```
  In `registry.test.ts`: `it('has one registry row per action type')` expects the sorted `BROWSER_ACTION_CONTRACTS` types to equal the sorted `ActionType.options`. `it('matches the spec 5.1 table')` expects exactly: `execute_js` → `{group:'power', read_kind:'script', side_effect:true, navigation:false, settle:'auto', default_deadline_ms:45000, safety:'power'}`; `screenshot` → `read_kind: null, safety:'mask'`; `fetch` → `settle:'none', default_deadline_ms:30000`; `set_viewport` → `navigation:true`. `it('derives SIDE_EFFECT_ACTIONS from the registry')` expects it to equal the types with `side_effect: true`.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/browser.test.ts tests/contracts/registry.test.ts`. Expected: FAIL on `go_forward` (not an action type).

- [ ] **Step 3: Implement.** Write the 39 branches of spec section 5 with the existing helpers (`obj`, `text`, `line`, `int`, `Ref`, `HttpsUrl`, `shortId`, `waitTimeout`). Keep `Action` a plain `z.union`, as release 3 does. Write `BROWSER_ACTION_CONTRACTS` as one frozen array that copies the spec 5.1 table row by row. Derive `SIDE_EFFECT_ACTIONS` from it.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS. Earlier `browser.test.ts` cases that build `{type:'click', ref}` still pass.

- [ ] **Step 5: Commit.** `git commit -am "feat(contracts): release 4 action union and registry"`

### Task 2: I17 target forms, the fetch rules and the batch rules

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`checkActionBatch`; a new `checkActionFields` refinement on `Action`)
- Modify: `src/contracts/invariants.json` (add I17)
- Test: `tests/contracts/browser.test.ts`

**Interfaces:**
- Consumes: `BROWSER_ACTION_CONTRACTS`, `getBrowserActionContract` (Task 1).
- Produces: `Action` with a refinement that reports `I17`; `checkActionBatch` (I03) with the spec 5.2 rules; the I17 entry `{ id: 'I17', name: 'action_target_form', description: 'An element action has exactly one target form: ref, selector with an optional match, or x and y. get_text and press_key take at most one form, and only ref or selector. match occurs only with selector. settle occurs only on actions whose registry row has settle auto. A model new_tab takes at most one of target_id and url. A fetch body occurs only with POST, PUT or PATCH.' }`.

- [ ] **Step 1: Write the failing tests.** `describe('I17 action_target_form')` expects `{code:'context_mismatch', rule:'I17'}` at the named path for each case:
  - `{type:'click', ref:1, selector:'a'}` → `/`
  - `{type:'click'}` → `/`
  - `{type:'click', ref:1, match:'x'}` → `/match`
  - `{type:'get_text', x:1, y:1}` → `/`
  - `{type:'press_key', key:'Enter', x:1, y:1}` → `/`
  - `{type:'get_text', settle:'skip'}` → `/settle`
  - `{type:'new_tab', target_id:'t1', url:'https://a.in/'}` → `/`
  - `{type:'fetch', url:'https://a.in/', method:'GET', body:'x'}` → `/body`
  - `{type:'fetch', url:'https://a.in/', body:'x'}` → `/body` (absent method is GET)

  `describe('fetch headers')`: `{headers:{'Cookie':'a=b'}}` and `{headers:{'Content-Type':'a','content-type':'b'}}` fail with `invalid_format` at `/headers`. 21 headers fail `out_of_bounds`.

  `describe('I03 batch')`: three reads (`get_text`, `list_tabs`, `get_cookies`) fail at `/actions/2`. Two `execute_js` fail at `/actions/1`. `reload` before `click` fails at `/actions/0`. `get_text` plus `screenshot` plus `click` passes, because `screenshot` has no `read_kind`.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/browser.test.ts`. Expected: FAIL. The cases parse.

- [ ] **Step 3: Implement.** Add `checkActionFields(action, report)` as the `Action` refinement. Make `checkActionBatch` use the registry: `navigation` rows only last, `answer_dialog` only first, at most one `screenshot`, at most two non-null `read_kind`, at most one `execute_js` and one `fetch`. Header checks lower-case the names. The refused names are `cookie`, `cookie2`, `host` and `content-length`.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -am "feat(contracts): I17 target forms and release 4 batch rules"`

### Task 3: The new reasons and the echo rule

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`STATUS_REASONS`, `validateStepResultForCall`, `validateServerToolResult`)
- Test: `tests/contracts/browser.test.ts`

**Interfaces:**
- Produces: `STATUS_REASONS.not_run` adds `selector_none`, `selector_many`, `point_outside`, `key_unsupported`, `tab_limit`, `cookie_scope`, `session_lock`, `fetch_cross_site`, `location_denied`. `STATUS_REASONS.outcome_unknown` adds `script_error`. A new `actionEcho(action: Action): { ref?: number; target_id?: string }` returns `ref` for the ref form and `target_id` for `navigate` or `new_tab` with a target ID. Both validators compare with `actionEcho`.

- [ ] **Step 1: Write the failing tests.** `{status:'not_run', reason:'selector_none'}` passes `ActionResult`. `{status:'outcome_unknown', reason:'script_error'}` passes. For a call `[{type:'click', selector:'a'}]`, a result that echoes `ref: 1` fails `I04` at `/results/0/ref`. For `[{type:'new_tab', target_id:'t1'}]`, a result without `target_id` fails `I04` at `/results/0/target_id`.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/browser.test.ts`. Expected: FAIL on the reasons.

- [ ] **Step 3: Implement** the reason lists and `actionEcho`, and use `actionEcho` in both validators.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -am "feat(contracts): release 4 reasons and the echo rule"`

### Task 4: URL scope (I08 and I15)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`validateBrowserStepForTask`, `validateNativeRequest`)
- Test: `tests/contracts/browser.test.ts`, `tests/contracts/native.test.ts`

**Interfaces:**
- Consumes: `isHostInScope`, `hostOfUrl` (existing).
- Produces: `validateBrowserStepForTask` reports `I08` at `/actions/<i>/url` when the URL host of `navigate` or `new_tab` is outside the union of `spec.targets[*].scopeHosts`. `validateNativeRequest` reports `I15` at `/request/actions/<i>/url` for the same case in a native `step`.

- [ ] **Step 1: Write the failing tests.** With the sample task (scope `blinkit.com`): `https://blinkit.com/cart` passes. `https://www.blinkit.com/` passes. `https://blinkit.com.evil.in/` fails `I08`. `https://zepto.com/` fails `I08`. The same three as a native `step` give the same `I15` results.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/browser.test.ts tests/contracts/native.test.ts`. Expected: FAIL on the lookalike.

- [ ] **Step 3: Implement** both checks with `isHostInScope`. Leave `fetch.url` to native code (spec 5.3).

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -am "feat(contracts): scope checks for navigate and new_tab URLs"`

### Task 5: Observation format 2

**Files:**
- Delete: `src/contracts/observation-v1.ebnf`. Create: `src/contracts/observation-v2.ebnf` (spec 7.1, the full grammar, with the format 1 header comment updated)
- Modify: `src/contracts/agent-contracts.ts` (section 8: `ObservationDoc`, `readObservation`, `renderObservation`, `pageStrings`, `checkObservation`; section 7: `ObservationMeta`)
- Modify: `tests/contracts/samples.ts`, every `src/contracts/examples/*.json` with `"format": 1`
- Test: `tests/contracts/observation.test.ts`

**Interfaces:**
- Produces:
  ```ts
  ObservationDoc.reads: Array<{ index: number; kind: ReadKind; chars: number; truncated?: number; texts: string[] }>   // replaces `extract?`
  READ_BLOCK_UNITS = 6000; READ_TOTAL_UNITS = 8000; READ_LINE_UNITS = 300
  ObservationMeta.format: z.literal(2)
  ```
  `EXTRACT_TOTAL_UNITS` is removed. `kind=extract` replaces the `[extract]` block.

- [ ] **Step 1: Write the failing tests.**
  - `it('round-trips the spec 7.4 example')`: `parseObservation` then `renderObservation` returns the same text.
  - `it('rejects the old [extract] block')`: an observation with `[extract] index=0 chars=3` fails `I06` at `/observation`.
  - For a step whose call is `[scroll, get_text]` and whose results are both `ok`: no `[read]` block fails `I06`. A block with `kind=readable` fails `I06`. A block with `index=0` fails `I06`.
  - For the same call with result 1 `timeout`/`deadline` (and a matching `[last]`): any `[read]` block fails `I06`.
  - Boundaries: one line of 300 units passes, 301 fails `I07`. Two blocks of 4,000 units pass. 4,000 plus 4,001 fails `I07`. One block of 6,001 units fails `I07`. `chars` different from the sum fails `I06`.
  - `observation_meta.format: 1` fails `shape.ObservationMeta.format`.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/observation.test.ts`. Expected: FAIL on the round trip.

- [ ] **Step 3: Implement.** In `readObservation`, replace the single `[extract]` read with a loop over `[read] index=… kind=… chars=…[ truncated=…]` blocks and their `  text` lines. Indexes must rise strictly. In `renderObservation`, render the blocks in order. In `checkObservation`, apply spec 7.3: one block per `ok` action result with a non-null `read_kind`, matching index and kind, the budgets, and `chars`. Change every `"format": 1` in `src/contracts/examples/*.json` and `samples.ts` to `2` with one scripted replace, and check the count is 55.

- [ ] **Step 4: Run the contract tests.** Run: `pnpm vitest run tests/contracts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git add -A src/contracts tests/contracts && git commit -m "feat(contracts): observation format 2 with read blocks"`

### Task 6: The native boundary

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 11: `NativeAction`)
- Modify: `src/contracts/examples/native.json`
- Test: `tests/contracts/native.test.ts`

**Interfaces:**
- Consumes: the release 4 branches (Task 1).
- Produces: `NativeAction` is every release 4 branch except the two model forms of `navigate` and `new_tab` that carry `target_id` without `url`. Native `navigate` is `{target_id, url}` or `{url}`. Native `new_tab` is `{}`, `{url}` or `{target_id, url}`.

- [ ] **Step 1: Write the failing tests.** `StepRequest` accepts actions `[{type:'press_key', key:'Enter'}]`, `[{type:'execute_js', script:'return 1', world:'page'}]` and `[{type:'navigate', url:'https://blinkit.com/'}]`. It rejects `[{type:'navigate', target_id:'t1'}]` (a native navigate by target ID needs its URL).

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/native.test.ts`. Expected: FAIL on `press_key`.

- [ ] **Step 3: Implement** `NativeAction` from the shared branch list.

- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -am "feat(contracts): release 4 native actions"`

### Task 7: The fixture corpus

**Files:**
- Modify: `src/contracts/examples/browser-actions.json`, `browser-results.json`, `observation.json`, `native.json`
- Test: `tests/contracts/fixtures.test.ts` (no change, it runs every example)

- [ ] **Step 1: Add the fixtures.** One accepted fixture for each new action branch (reuse the Task 1 table), and every negative case of spec section 9 with its exact rule and path. Use IDs `act-r4-<type>` and `act-r4-<rule>-<case>`. Add `obs-read-*` fixtures for the spec 7.4 example and the Task 5 boundaries.

- [ ] **Step 2: Run the corpus.** Run: `pnpm vitest run tests/contracts`. Expected: PASS, including AC03 ("every registered schema has an accepted and a rejected fixture").

- [ ] **Step 3: Commit.** `git commit -am "test(contracts): release 4 fixtures"`

### Task 8: Schema table, JSON Schema and the release cut

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`SCHEMA_TABLE`: add `KeyName`, `ReadKind`, `CookieInput`)
- Modify: `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md` (one line under the title: "Release 4 changes sections 7 and 11: see `2026-10-10-contract-release-4-design.md`.")
- Generated: `src/contracts/agent-contracts.schema.json`, `src/contracts/contracts.lock.json`

- [ ] **Step 1: Register the schemas** and add one accepted and one rejected fixture for each of the three new names in `browser-actions.json`.

- [ ] **Step 2: Run everything.** Run: `pnpm typecheck && pnpm vitest run tests/contracts`. Expected: PASS.

- [ ] **Step 3: Commit the authored inputs.** `git commit -am "feat(contracts): register release 4 schemas"`. Note the full SHA as `<input-sha>`.

- [ ] **Step 4: Generate.** Run: `pnpm contracts:generate -- --source-commit <input-sha>`. Expected: the schema file and the lock change. The lock `source_commit` is `<input-sha>`.

- [ ] **Step 5: Commit the outputs and check them.** `git add src/contracts && git commit -m "chore(contracts): generate release 4"`. Then run `pnpm contracts:check`. Expected: C1 ok, C3 ok. Note this commit's full SHA as `<release-sha>`.

- [ ] **Step 6: Run the Worker gates.** Run: `pnpm typecheck && pnpm test`. Expected: PASS (C5 and the Worker suite). Open the kyaloonAI PR to `staging` with `<release-sha>` in its body. Merge it with a merge commit.

### Task 9: kyaloon-app adoption

**Files:**
- Modify: `src/agent/contracts/**` (sync only), `.github/workflows/agent-contracts.yml` (`AGENT_CONTRACTS_RELEASE: <release-sha>`)
- Modify: `modules/agent-browser/ios/Core/Sources/AgentBrowserLogic/ContractTypes.swift` (`ObservationMeta.format` default `1` → `2`)
- Regenerated: `modules/agent-browser/golden/*.json`; any `"format": 1` under `src/agent/` (expect `src/agent/golden/*.golden.json`)

- [ ] **Step 1: Branch** `rohan/contract-release-4-mirror` from `origin/main`.

- [ ] **Step 2: Sync.** Run from kyaloonAI: `pnpm contracts:sync -- --source-ref <release-sha> --app <app-checkout> --write`. Expected: only files under `src/agent/contracts/` change.

- [ ] **Step 3: Update Swift and the goldens.** Set the format default to 2. Run: `cd modules/agent-browser/ios/Core && swift run logic-checks`. Expected: PASS, and the golden files now say `"format":2`. Change any remaining `"format": 1` under `src/agent/` to `2`.

- [ ] **Step 4: Run the app gates.** Run: `npm run typecheck && npm test`, then `pnpm --dir <kyaloonAI> contracts:sync -- --source-ref <release-sha> --app <app-checkout> --check`. Expected: PASS and "in sync".

- [ ] **Step 5: Commit and open the PR** to `main`: `git commit -am "chore(contracts): adopt agent-contracts release 4"`.

### Task 10: RealDose adoption

**Files:**
- Modify: `packages/shared/src/agent-contracts/**` (sync only), `.github/workflows/agent-contracts.yml` (`AGENT_CONTRACTS_RELEASE: <release-sha>`)

- [ ] **Step 1: Branch** `rohan/contract-release-4-mirror` from `origin/staging`.

- [ ] **Step 2: Sync.** Run from kyaloonAI: `pnpm contracts:sync -- --source-ref <release-sha> --realdose <realdose-checkout> --write`.

- [ ] **Step 3: Run the gates.** Run: `npm --prefix packages/shared run build && npm --prefix packages/shared run typecheck`, then the same sync command with `--check`. Expected: PASS and "in sync".

- [ ] **Step 4: Commit and open the PR** to `staging`: `git commit -am "chore(contracts): adopt agent-contracts release 4"`.

## Execution order

Tasks 1 to 8 are one kyaloonAI PR. Tasks 9 and 10 start after that PR merges, because they pin its release commit. Deploy the Worker with `BUYING_AGENT_ENABLED` still `"false"`, so ordinary chat does not change.

## Unresolved questions

1. Format label: `format: 2` with a renamed grammar file (my choice, R15), or keep `format: 1`?
2. Read pruning: keep reads last to cut (R5), or cut them first as release 3 did?
3. `fetch` methods: allow POST, PUT, PATCH and DELETE in the alpha? A script-free order path exists through `fetch`, and there is no order gate.
4. `get_location` precision: 3 decimals (about 100 m) enough?
