# Spec · Contract release 4: browser parity actions · 2026-10-10

- Status: draft for owner review.
- Repo: kyaloonAI (canonical contract). Mirrors: kyaloon-app, RealDose.
- Base: `agent-contracts@1`, release 3, commit `4a67737`, hash `sha256:97d05633…`. Spec: `2026-10-04-node-06-shared-contracts-design.md` (node 06 spec v2). This document changes that spec only where it says so.
- Plan: `docs/superpowers/plans/2026-10-10-contract-release-4.md`.

## 1. Why this release

The owner decided on 2026-10-04 that the in-app browser does everything that the Minis browser does. Release 3 has 12 browser actions. The parity registry (node 12 parity plan, section 3) has 26 rows with 32 action names. The alpha also keeps `execute_js` (owner, 2026-10-06), and release 3 has no `execute_js`, `press_key` or `hover`. So the alpha needs a new contract release.

The app and the Worker must hold the exact same contract before the phone may act (invariant I11). On a mismatch, ordinary chat still works and buying shows "Update the app to use buying". So one release with every parity action costs one joint rollout. Several small releases would cost one rollout each.

### 1.1 Owner decisions that drive this release

| Date | Decision |
|---|---|
| 2026-10-04 | The browser does everything Minis does. Safety goes on top. No capability is removed to get safety. |
| 2026-10-05 | Write release 4 without the site-memory tools. Site memory stays in node 38. |
| 2026-10-05 | `execute_js` takes a `world` field: `isolated` (the default) or `page`. `isolated` runs in a third content world, `kyaloon-scratch`. |
| 2026-10-05 | Swift is the only clock for a step. The step deadline stays 1 to 30 s. |
| 2026-10-06 | MVP: one targeted purchase on Blinkit, app in the foreground, ending at payment. `execute_js` is in the alpha. |
| 2026-10-10 | Write the release 4 plan first, before the JavaScript tasks of node 12 phase B. |
| 2026-10-10 | No order gate in the alpha, on friends' accounts too. The system prompt is the only control against an order click or script. |

### 1.2 In scope

- New action branches, the target forms, the `settle` field and new reasons.
- Read results: a `[read]` block in the observation. This makes observation format 2.
- A structural action registry, exported from the package.
- The native boundary for the new actions.
- Fixtures, the JSON Schema, the release, and the mirror adoption in kyaloon-app and RealDose.

### 1.3 Out of scope

- Site memory (`recall_site_memory`, `save_site_memory`): node 38.
- Tool descriptions and prompt text for the model: node 14 (the package keeps prompt text outside the hash, node 06 spec 3.1).
- The runtime that executes the actions: node 12 phases B to D (Swift) and node 13 (page JavaScript).
- Order gates, stage blocks for scripts, and network blocks: none in the alpha (owner). The registry records a safety class for each action, so later guardrails have a place to attach.
- Open tasks (no product, site search allowed): not decided. `input_text` into a `search` field stays forbidden (#32).

## 2. Existing solutions (look before you build)

| Source | License | What we take |
|---|---|---|
| Minis `browser_use` (OpenMinis 1.14) | GPL-3.0 | Behavior only: the 22 actions and their limits (15,000-character result cut with head and tail, 45 s script deadline). No code. |
| Playwright MCP tools (`browser_click`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_evaluate`, `browser_tabs`, `browser_navigate_back`, `browser_wait_for`) | Apache-2.0 | Names and argument shapes, as a cross-check. Key names follow `KeyboardEvent.key`, as Playwright `press` does. The one exception is `Space`, a `KeyboardEvent.code` name: the executor maps it to key `" "` (code `Space`). |
| browser-use actions (`send_keys`, `scroll`, `extract_content`) | MIT | A cross-check of the read actions. |
| zod 4 `z.toJSONSchema` | MIT | Already adopted in release 1. No change. |

The contract itself stays ours: the action set, the limits and the invariants are product decisions.

## 3. Decisions made in this spec

The owner has not reviewed these. Each one has its reason and the rejected option.

| ID | Decision | Reason | Rejected |
|---|---|---|---|
| R1 | An element target has one of three forms: `ref`, `selector` (with an optional `match` filter), or `x` and `y`. The fields sit on the action object. Exactly one form is present (new invariant I17). | Parity: Minis targets by selector and by point. Flat fields keep each action one object. | One branch per form (three branches for each of six actions, 18 extra union branches). |
| R2 | Read results go into the observation as `[read]` blocks, inside the page envelope. This makes observation format 2. | Read text is page-derived, so it must sit inside `<page-data>`, the injection boundary of node 06 spec 11.3. One carrier for every read. | A separate `reads` field outside the observation. The Worker would need a second wrapping path for page text. |
| R3 | `[read]` replaces `[extract]`. `extract` becomes `kind=extract`. | One block type for every read. | Two block types with the same purpose. |
| R4 | Budgets: one read block at most 6,000 units, all reads at most 8,000 units. The observation hard maximum stays 16,000 units. | The device result cap (64 KiB) stays. The model still gets the page next to the read. | Raise the observation cap. That changes every budget in node 07 and node 14. |
| R5 | Pruning order (replaces node 06 spec 11.3): content static text and images from the end, then content elements from the end, then landmarks, then read text from the end. | The model asked for the read, so it is the last thing to cut. | Cut reads first, as release 3 cut extraction first. |
| R6 | `execute_js.world` is optional. Absent means `isolated`. | The package inserts no defaults (node 06 spec 3.2). The executor reads absence as `isolated`. | A required field. |
| R7 | `fetch` goes to the same site only (checked in native code), with methods GET, POST, PUT, PATCH and DELETE, at most 20 headers, and a body of at most 16,000 units. The model gets status, type, size and a preview of at most 2,000 units. | Parity with Minis, inside the tool input cap of 32 KiB. | Any site. |
| R8 | `get_cookies` returns name, domain, byte length, `http_only` and `secure`. It never returns a value. | Node 12 spec rule 1.4.2: cookie values never reach the model. | Values with masking. |
| R9 | `get_location` returns latitude and longitude rounded to 3 decimals (about 100 m), and the accuracy in meters. | The site needs a pin, not an exact position. | Full precision. |
| R10 | `navigate` and `new_tab` also take a `url`. Its host must be inside the scope hosts of the task's targets (I08). | Parity: Minis navigates by URL. The Worker checks scope before the call leaves, and native code checks it again. | Target IDs only. |
| R11 | `settle` is optional on actions that change the page. The only value is `skip`. Absent means the executor's default settle. | The model can skip a settle that it knows is useless. No inserted default. | A settle object with times. Times belong to the executor (Swift is the only clock). |
| R12 | Batch rules (I03): navigation-type actions only last, `answer_dialog` only first, at most one `screenshot`, at most two reads, at most one `execute_js`, at most one `fetch`. | Read budgets and one-script-per-step keep results inside the caps. | No per-type limits. |
| R13 | A result echoes `ref` and `target_id` only, as in release 3. It never echoes a selector, a point or a URL. | The `[last]` grammar stays as it is. A selector can be long. | Echo every target form. |
| R14 | The registry is structural metadata in the package: group, read kind, side effect, navigation, settle, default deadline and safety class. | Node 14 builds the tool description from it, so the prompt and the code cannot disagree (parity plan 3.1). | Registry in the Worker only. |
| R15 | `ObservationMeta.format` becomes the literal `2`. The grammar file `observation-v1.ebnf` becomes `observation-v2.ebnf`. | The grammar changes, so the label changes with it. An exact contract match makes support for both formats unnecessary. | Keep `format: 1` with a changed grammar. |

## 4. Shared types

```typescript
type ElementTarget =
  | { ref: Ref }
  | { selector: string /* 1..300 */; match?: string /* 1..120, filters by visible text */ }
  | { x: number /* integer 0..10000 */; y: number /* integer 0..10000 */ };   // CSS pixels in the viewport

type Settle = 'skip';

type KeyName =
  | 'Enter' | 'Tab' | 'Escape' | 'Backspace' | 'Delete' | 'Space'
  | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
  | 'Home' | 'End' | 'PageUp' | 'PageDown';

type ReadKind =
  | 'extract' | 'text' | 'readable' | 'elements' | 'page_info' | 'collect'
  | 'script' | 'fetch' | 'cookies' | 'tabs' | 'location';
```

The filter is called `match`, not `text`, because `input_text` already uses `text` for the text that it types.

Rules of I17 `action_target_form`:
1. A targetable action (`click`, `input_text`, `select_option`, `hover`) has exactly one form.
2. `get_text` and `press_key` have at most one form, and only the `ref` or `selector` form.
3. `scroll` with an element target has exactly one form. `scroll` with `direction` has none.
4. `match` occurs only with `selector`.
5. `settle` occurs only on actions whose registry row has `settle: 'auto'`.
6. No other action carries a target field or `settle`.

## 5. The action union of release 4

Release 3 actions keep their fields, with three changes: element actions take `ElementTarget` instead of `ref` alone, page-changing actions take `settle`, and `navigate` takes `target_id` or `url`.

```typescript
type Action =
  // Navigate (only last in a batch)
  | { type: 'navigate'; target_id: string /* 1..64 */ }
  | { type: 'navigate'; url: HttpsUrl }
  | { type: 'go_back' } | { type: 'go_forward' } | { type: 'reload' }
  // Read (at most two per batch)
  | { type: 'get_text'; /* optional ElementTarget, ref or selector only */ max_chars?: number /* 100..6000 */ }
  | { type: 'get_readable' }
  | { type: 'find_elements'; selector: string /* 1..300 */; match?: string /* 1..120 */; limit?: number /* 1..50 */ }
  | { type: 'get_page_info' }
  | { type: 'extract'; query: string /* 1..300 */ }
  | { type: 'screenshot'; full_page?: true }
  // Act
  | { type: 'click' } & ElementTarget & { expect?: Expect; settle?: Settle }
  | { type: 'input_text' } & ElementTarget & { text: string /* 1..200 */; expect?: Expect; settle?: Settle }
  | { type: 'select_option' } & ElementTarget & { option_text: string /* 1..120 */; expect?: Expect; settle?: Settle }
  | { type: 'hover' } & ElementTarget & { settle?: Settle }
  | { type: 'press_key'; key: KeyName; ref?: Ref; selector?: string; match?: string; expect?: Expect; settle?: Settle }
  | { type: 'answer_dialog'; accept: false } | { type: 'answer_dialog'; accept: true; text?: string /* 1..200 */ }
  // Scroll
  | { type: 'scroll'; direction: 'up' | 'down'; screens?: number /* >0..5 */ }
  | { type: 'scroll' } & ElementTarget
  | { type: 'scroll_to_text'; text: string /* 1..120 */ }
  | { type: 'scroll_and_collect'; direction: 'up' | 'down'; max_scrolls?: number /* 1..20 */ }
  // Wait (exactly one condition)
  | { type: 'wait_for'; text_visible: string; timeout_ms: number }
  | { type: 'wait_for'; url_contains: string; timeout_ms: number }
  | { type: 'wait_for'; ref_gone: Ref; timeout_ms: number }
  | { type: 'wait_for'; dom_stable: true; timeout_ms: number }
  // Tabs (new_tab and close_tab only last)
  | { type: 'new_tab'; target_id?: string; url?: HttpsUrl }      // at most one of the two
  | { type: 'switch_tab'; index: 0 | 1 | 2 }
  | { type: 'close_tab'; index: 0 | 1 | 2 }
  | { type: 'list_tabs' }
  // Session (set_user_agent and set_viewport only last)
  | { type: 'get_cookies' }
  | { type: 'set_cookies'; cookies: CookieInput[] /* 1..20 */ }
  | { type: 'set_user_agent'; preset: 'mobile' | 'desktop' } | { type: 'set_user_agent'; user_agent: string /* 1..300 */ }
  | { type: 'set_viewport'; preset: 'mobile' | 'desktop' } | { type: 'set_viewport'; width: number /* 320..1920 */; height: number /* 480..2400 */ }
  // Power (at most one each per batch)
  | { type: 'execute_js'; script: string /* 1..8000 */; world?: 'isolated' | 'page' }
  | { type: 'fetch'; url: HttpsUrl; method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      headers?: Record<string, string> /* at most 20; name [A-Za-z0-9-]{1,64}, value 0..500 */; body?: string /* 0..16000 */ }
  // Device
  | { type: 'get_location' };

type CookieInput = {
  name: string /* 1..128, no control characters, no '=' or ';' */;
  value: string /* 0..4000 */;
  domain?: Hostname; path?: string /* 1..200, starts with '/' */;
  secure?: boolean; http_only?: boolean; expires_at?: EpochMs;
};
```

Field rules not shown in the types:
- `fetch` headers: names are case-insensitive. `cookie`, `cookie2`, `host` and `content-length` are refused (`invalid_format`). Duplicate names after lower-casing are refused.
- `fetch.body` occurs only with POST, PUT or PATCH.
- `navigate.url`, `new_tab.url` and `fetch.url` use the release 3 `HttpsUrl` rules.
- `set_cookies.cookies[].domain`, when present, is a `Hostname`. Native code checks it against the scope.
- `screenshot.full_page` is the literal `true` or absent.
- A `fetch` header value, `set_user_agent.user_agent`, a `set_cookies` cookie value and a cookie `path` refuse control characters (`invalid_format`, as for IDs and cookie names: U+0000 to U+001F and U+007F to U+009F). A cookie value and a cookie `path` also refuse `;`. These values reach the native header and cookie builders.

### 5.1 Registry

```typescript
type ActionGroup = 'navigate' | 'read' | 'act' | 'scroll' | 'wait' | 'tabs' | 'session' | 'power' | 'device';
type SafetyClass = 'scope' | 'order' | 'secret' | 'redact' | 'mask' | 'session_lock' | 'power' | 'consent' | 'none';

interface BrowserActionContract {
  readonly type: ActionType;
  readonly group: ActionGroup;
  readonly read_kind: ReadKind | null;   // non-null for the 11 read actions
  readonly side_effect: boolean;         // a timeout after it is an unknown outcome
  readonly navigation: boolean;          // only last in a batch
  readonly settle: 'auto' | 'none';      // 'auto' permits the settle field
  readonly default_deadline_ms: number;  // the executor's default, capped by the step
  readonly safety: SafetyClass;          // for later guardrails; nothing enforces it in the alpha
}
```

| type | group | read_kind | side_effect | navigation | settle | deadline ms | safety |
|---|---|---|---|---|---|---|---|
| navigate | navigate | – | yes | yes | auto | 30000 | scope |
| go_back | navigate | – | yes | yes | auto | 15000 | scope |
| go_forward | navigate | – | yes | yes | auto | 15000 | scope |
| reload | navigate | – | yes | yes | auto | 15000 | scope |
| get_text | read | text | no | no | none | 10000 | redact |
| get_readable | read | readable | no | no | none | 10000 | redact |
| find_elements | read | elements | no | no | none | 10000 | redact |
| get_page_info | read | page_info | no | no | none | 10000 | none |
| extract | read | extract | no | no | none | 10000 | redact |
| screenshot | read | – | no | no | none | 5000 | mask |
| click | act | – | yes | no | auto | 10000 | order |
| input_text | act | – | yes | no | auto | 10000 | secret |
| select_option | act | – | yes | no | auto | 10000 | order |
| hover | act | – | no | no | auto | 10000 | none |
| press_key | act | – | yes | no | auto | 10000 | order |
| answer_dialog | act | – | yes | no | none | 5000 | order |
| scroll | scroll | – | no | no | none | 5000 | none |
| scroll_to_text | scroll | – | no | no | none | 5000 | none |
| scroll_and_collect | scroll | collect | no | no | none | 30000 | redact |
| wait_for | wait | – | no | no | none | 10000 | none |
| new_tab | tabs | – | yes | yes | auto | 30000 | scope |
| switch_tab | tabs | – | yes | yes | none | 5000 | scope |
| close_tab | tabs | – | yes | yes | none | 5000 | scope |
| list_tabs | tabs | tabs | no | no | none | 5000 | none |
| get_cookies | session | cookies | no | no | none | 5000 | secret |
| set_cookies | session | – | yes | no | none | 5000 | secret |
| set_user_agent | session | – | yes | yes | auto | 30000 | session_lock |
| set_viewport | session | – | yes | yes | auto | 30000 | session_lock |
| execute_js | power | script | yes | no | auto | 45000 | power |
| fetch | power | fetch | yes | no | none | 30000 | power |
| get_location | device | location | no | no | none | 10000 | consent |

`screenshot` is a read for the batch limit, but it produces a `screenshot_id`, not a `[read]` block. So its `read_kind` is null and it counts against the screenshot limit, not the read limit.

The release 3 export `SIDE_EFFECT_ACTIONS` stays. It now lists every row with `side_effect: yes`.

### 5.2 Batch rules (I03 `action_batch_order`, extended)

1. Actions with `navigation: yes` occur only last.
2. `answer_dialog` occurs only first.
3. At most one `screenshot`.
4. At most two actions with a non-null `read_kind`.
5. At most one `execute_js` and at most one `fetch`.

### 5.3 Scope rule (I08 `target_eligible`, extended)

`validateBrowserStepForTask(step, spec)` also checks that the host of each `navigate.url` and `new_tab.url` is inside the scope hosts of the task's targets. The scope hosts are the union of the `scopeHosts` of those targets, matched with `isHostInScope`. It does not check `fetch.url`: same-site is a native rule that needs the current page.

## 6. Results

### 6.1 Reasons

Release 3 reasons stay. New reasons:

| Status | New reasons |
|---|---|
| not_run | `selector_none`, `selector_many`, `point_outside`, `key_unsupported`, `tab_limit`, `cookie_scope`, `session_lock`, `fetch_cross_site`, `location_denied` |
| outcome_unknown | `script_error` |

`script_error` means that a script threw after it started. Part of it may have run, so the outcome is unknown.

`ActionResult.detail` stays code-generated text of at most 200 units. Executors use these detail codes, but the schema does not enumerate them: `challenge_wait`, `load_incomplete`, `offscreen_target`, `method:pointer`, `method:mouse`, `method:touch`, `method:react`.

### 6.2 Echo rule (I04, changed)

A result echoes `ref` when the action used the `ref` form, and `target_id` when `navigate` or `new_tab` used a target ID. A result for a selector, point or URL form has neither field. `validateStepResultForCall` and `validateServerToolResult` compare echoes with this rule.

## 7. Observation format 2

### 7.1 Grammar change

Format 2 is format 1 with one change: the optional `extract-block` becomes zero to four `read-block`s, in index order.

```text
page-block = "<<PAGE>>" LF page-line LF [view-line LF] [dialog-line LF]
             {blocking-block} content-block [offscreen-line LF]
             [frames-block] {read-block} signals-line LF "<</PAGE>>" ;
read-block = "[read] index=" ACTIONIDX " kind=" READKIND " chars=" INT [" truncated=" INT] LF
             {"  text " STR LF} ;
READKIND = "extract"|"text"|"readable"|"elements"|"page_info"|"collect"
         | "script"|"fetch"|"cookies"|"tabs"|"location" ;
```

Every other rule of node 06 spec section 11 stays.

### 7.2 What each kind holds

Each `text` line is one JSON string of at most 300 units. Producers split longer text at line breaks first, then at a valid Unicode boundary. The string substitutions of node 06 spec 11.2 (`<` to `‹`, `{` to `｛`) apply to every read line. So JSON text from `script` or `fetch` shows `｛` in place of `{`.

| kind | Lines |
|---|---|
| extract, text, readable, collect | Visible text in reading order. Secret values are `{{secret}}`. |
| elements | One line per match: `<role> "<name>" ref=<n>` when the runtime gave it a ref, else `<role> "<name>"`. |
| page_info | `url=…`, `title=…`, `viewport=WxH`, `page=WxH`, `scroll=X,Y`, one per line. |
| script | The normalized return value as JSON text (node 12 spec section 8), cut with head and tail when over the budget. |
| fetch | First line `status=<n> type=<mime> bytes=<n>`, then a preview of the body text. |
| cookies | One line per cookie: `<name> domain=<host> bytes=<n> http_only=<bool> secure=<bool>`. Never a value. The domain may start with one dot (see the cookies bullets in 7.3). |
| tabs | One line per tab: `<index> host=<host> title=<title>`, with `*` before the active tab. |
| location | One line: `lat=<3 decimals> lon=<3 decimals> accuracy_m=<int>`. |

### 7.3 Budgets and consistency

- `chars` is the sum of the units of the block's text lines. `truncated` is the count of units that the producer cut. A `truncated` field, when present, is at least 1.
- One block holds at most 6,000 units. All blocks hold at most 8,000 units.
- I06 for a step result: there is exactly one `[read]` block for each action result with status `ok` and a non-null `read_kind`. Its `index` matches the action, and its `kind` matches the action's `read_kind`. There is no other `[read]` block.
- I06 for a native `StepReply`: its page follows the same `[read]` rule against the `results` of the reply. The page has no `[last]` section, because the app executor (node 21) adds that section when it builds the step result. A withheld page has no `[read]` block.
- I06 for a plain snapshot (`observe`, `load_url` and every other `PageSnapshot`): there is no `[read]` block and no `[last]` section.
- I06 for a `cookies` block: each text line is `<name> domain=<host> bytes=<int> http_only=<true|false> secure=<true|false>` and nothing else. `<name>` follows the cookie name rule of section 5, and `<int>` is a whole number with no leading zero. `<host>` is a `Hostname` that may start with one dot. The dot marks a domain cookie, as WebKit writes it (`.blinkit.com`), and it stays in the line. A second dot, or a dot alone, fails. A line with a value, or with any other field, fails: the form has no field for a cookie value (R8).
- A producer of a `cookies` block drops a cookie that it cannot write in this form. It cuts a cookies block at a line boundary only.
- I07: the units of each block and of all blocks stay inside the budgets. Each line stays inside 300 units. Strings obey node 06 spec 11.2.
- Pruning order: section 3, R5.

### 7.4 Example: a read after a scroll

```text
<<PAGE>>
[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Example Whey 2 lb"
[view] screen=2 screens=4 size=393x659 scrolled=33%
[content] items=2
  heading 2 "Nutrition facts"
  text "Per serving 30 g"
[offscreen] above=8 below=6
[read] index=1 kind=text chars=43
  text "Protein 24 g. Carbohydrates 3 g. Sugar 1 g."
[signals] cart_count=0 price_inr=2499
<</PAGE>>
[last] actions=2 took_ms=640
  0 scroll ok
  1 get_text ok
```

## 8. Native boundary

- `NativeAction` is the release 4 `Action` union, plus the release 3 rule that native `navigate` carries both `target_id` and `url`. Native `new_tab` with a target ID follows the same rule. The Worker delivers the model's `BrowserStep` unchanged (I01, I13). The app executor resolves `navigate.target_id` and `new_tab.target_id` from `NativeTaskContext.spec`, and sends `{target_id, url}` (node 06 spec 12.1).
- `StepRequest`, `StepReply` and the other native messages keep their fields.
- The page observation of a `StepReply` carries the `[read]` blocks of its results, and it has no `[last]` section (section 7.3). Every other page snapshot has no `[read]` block.
- I15 `native_request_scoped` applies to `navigate.url` and `new_tab.url`. With a `target_id`, the URL is the exact URL of that pinned target. Without a `target_id`, the host must be inside the scope hosts of the task's targets. `fetch.url` is a same-site rule that native code checks (section 5.3).

## 9. Fixtures

For each new branch: one valid fixture and at least one invalid fixture that names its rule. Required negative cases:

| Fixture | Rule |
|---|---|
| A click with both `ref` and `selector` | I17 |
| A click with no target | I17 |
| `match` with `ref` | I17 |
| `settle` on `get_text` | I17 |
| A `press_key` with an unknown key | `shape.Action.key` |
| Three reads in one batch | I03 |
| `new_tab` with both `target_id` and `url` | I17 |
| `fetch` with a `cookie` header | `shape.Action.headers` |
| `fetch` GET with a body | I17 |
| A `[read]` block with no matching action | I06 |
| A `[read]` block whose kind differs from the action's | I06 |
| A `[read]` block over 6,000 units | I07 |
| `observation_meta.format` 1 | `shape.ObservationMeta.format` |
| A `navigate.url` outside the scope hosts of the task's targets | I08 |

`fetch` GET with a body uses I17 because body placement is a per-action field rule.

## 10. Release and adoption

1. kyaloonAI: commit the authored inputs, run `pnpm contracts:generate`, commit the generated files (node 06 spec 3.3). C1, C2, C3 and C5 pass.
2. kyaloon-app: sync the mirror, pin the new release in `.github/workflows/agent-contracts.yml`, set the Swift `ObservationMeta.format` default to 2, and regenerate the phase A goldens. The phase A Swift `ActionPayload` decoder ignores unknown keys, so it accepts the new fixtures. Node 12 phase B adds the fields that it reads.
3. RealDose: sync the mirror and pin the new release. RealDose reads no browser action.
4. The Worker deploys release 4 with `BUYING_AGENT_ENABLED` still `"false"`. Ordinary chat does not change.

Rollback: pin release 3 again in all three repos and redeploy the Worker. Nothing persistent stores format 2 while buying is off.

## 11. Acceptance

- Every row of section 5 has its schema, its registry row, and fixtures that pass C2.
- I03, I04, I06, I07, I08 and I17 have positive and negative fixtures.
- `pnpm contracts:check` passes. The JSON Schema generation fails on no new schema.
- The kyaloon-app and RealDose C4 jobs pass on the new release.
- The app's golden tests and the Swift mirror checks pass with format 2.

## 12. Estimate

Two to three working days for one agent, by my estimate: one day for actions and the registry, one day for format 2 and its fixtures, and a half day for the release and the two mirrors. This replaces the "one to two days" that I gave on 2026-10-05, which did not count format 2.
