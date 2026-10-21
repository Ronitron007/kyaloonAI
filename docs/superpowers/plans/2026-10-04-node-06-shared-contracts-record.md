# Node 06 Shared Contracts: Execution Record

This record goes with `2026-10-04-node-06-shared-contracts.md`. It lists the releases, the decisions made during the build, the final review and the open items.

## Releases

| Release commit | Hash | Source commit | Status |
|---|---|---|---|
| `9468d65f1e94ee4c1db90cf6044480d47a51b54e` | `sha256:019c03b2…` | `1bff0d8` | Replaced before any merge |
| `ea0e0dd0842432fd02d4f297f797c5d7fcf12afb` | `sha256:e4dc7f9d1ad3f4696a87d843359e263c52a314794d54f64de2cb7f43ed830ff6` | `8e86dcd` | Replaced before any merge |
| `4a67737f7a0967dfa40b0f8f2fada8addf74c872` | `sha256:97d0563381f7d851291d82266f25c3a8ef77e3c6d756ccfdc9a50b56dcc6332e` | `0046fdd` | Pinned by kyaloon-app and RealDose |
| `e13c35cf6182bc46c942d107e4f34236b0241405` | `sha256:09043be24cefc11bac563a8326a9bacbb8ed95f290881639bb44591127d17076` | `a5565f0` | Release 4 (`2026-10-10-contract-release-4-design.md`). Pinned by kyaloon-app and RealDose |
| `1939f0776ad15a4c1b0ac5dd4b757da0cfa8dd1a` | `sha256:840522abf4a32f211bdc12eb5b36131b0de3cf409d13d75dc0145956b78c5cc4` | `27b8779` | Release 5, first cut. Replaced before any merge |
| `e6c41426d503fcc1b60dc15c77f144930221735b` | `sha256:0f16d87ca736a227c7516a880228e61d63f342d546a2298d99f335e0d6579f5c` | `3036a25` | Release 5 (`2026-10-15-contract-release-5-design.md`). In kyaloonAI #45. The mirrors pin it after the merge |
| `89d3fba71e9d4878e1949fbda64b3645464d576d` | `sha256:9bf0ff4dab597f40330f7f9101cfedc26c4738c1624d8b33e3e9ac4243750227` | `6d6b945` | Release 6, first cut. Replaced before any merge |
| `2d0eebcd4a2eadef2e8b16e420a8277862b45305` | `sha256:4135442338de849c7ed8dba3c659a46fce3dc14974c7091b6fcef0736d0ccf18` | `a0cfc4a` | Release 6 (section `mvp.contract` of [RealDose `2026-10-21-find-products-mvp/01-design.md`](https://github.com/Ronitron007/RealDose/blob/staging/docs/superpowers/specs/2026-10-21-find-products-mvp/01-design.md)). In [Ronitron007/kyaloonAI#57](https://github.com/Ronitron007/kyaloonAI/pull/57). It merges together with [Ronitron007/kyaloon-app#39](https://github.com/Ronitron007/kyaloon-app/pull/39), after a yes from Rohan, when the app test builds have release 6. RealDose pins it in a later unit |

## Decisions made during the build

Each decision adds to the "Choices the spec leaves open" table of the plan.

| Decision | Why | Cost if wrong |
|---|---|---|
| The registry is a typed table at the end of the file. | It gives `SchemaName` literal types and a registry test. | None, internal. |
| `parseContract` refuses input deeper than 64 levels before zod runs. | Deep input would exhaust the stack. | A 64-level contract object fails. |
| The record guard stops the pipe (`continue: false`). | Zod reads an own `constructor` key as "not a record". | None. |
| The v1 activity frame is `ActivityFrame`. The `Agent` prefix marks negotiated variants. | The plan used one name twice. | One rename. |
| `CAPABILITY_CONTRACTS` maps a tool to its input schema. No second table. | One table, not two. | None. |
| Equality or membership failures use `context_mismatch`. Order or form failures use `invalid_format`. | One rule for the code of an invariant failure. | Fixture code values change. |
| With no eligible target, `BuyTargets.maxUnitPriceInr` is 0. | The spec is silent. | One rule change. |
| `TaskSpec` checks `caps.max_unit_price_inr` against the first target (I09). | The cap is fixed at construction. | A spec from another source fails. |
| Snapshot and step schemas run I04 to I07 in their refinements. | A parse alone then rejects a bad result. | None. |
| A run of `outcome_unknown` results counts as one stop in I05. | Recovery may report several unknown outcomes. | One rule change. |
| `navigate` targets are checked against the TaskSpec under I08. | I08 covers target membership. | Rule ID changes. |
| An `executor_unavailable` result is `outcome_unknown` or `not_run`/`not_sent` per action. | The spec gives no reason name. | One rule change. |
| `renderObservation` does not sanitize again. | A trusted `{{secret}}` marker must survive. | None. |
| Caps for strings the spec does not size: element value 300, frame origin 120, dialog default 500, note 500. | The parser needs a bound. | Fixture changes. |
| A secret field shows no value, an empty value or the marker. | Spec 11.2 forbids secret values. | One rule change. |
| A peer reports its contract as `ContractRef` (any name and major), and any positive protocol. | A newer peer must fail negotiation, not the frame (spec 14.2). | A newer peer frame parses where the spec wants a failure. |
| I11 to I14 and I16 take a case object with the runtime decision, checked against a pure `decide*` function. | The runtime nodes call the same functions. | None, internal API. |
| `turn_conflict` and `result_conflict` have no ACK. | The spec gives an error code and no disposition. | One decision field. |
| I16 has an upload case and a reference case. | The spec 13.2 corpus has a wrong-owner screenshot ID. | One more schema. |
| Upload gate order: 401, 413, 429, 400 headers, 404 call, 400 image, 200 or 409, 503, 201. An executor or hash mismatch is a non-disclosing 404. | The spec lists statuses but no order. | A status changes for a request with two faults. |
| A started Start page must sit in the granted target scope, or be the unavailable sentinel. | A failed load must not look like a merchant view. | One rule change. |
| `StepReply.page` has no `[last]`. The executor appends it with `renderLastSection`. | The native layer returns results and the page apart. | Node 21 renders `[last]` natively instead. |
| Fixture data (`FixtureJsonValue`) has no key or prototype guard and a depth guard of 128. The runner reads the raw input. | A fixture must hold the bad input it tests. | A fixture schema accepts more than contract JSON. |
| Fixture files are read as raw text plus `JSON.parse`. | A JSON module import drops a `__proto__` key. | None. |
| The contract folder refuses hidden files and symlinks. | Spec 3.3 rules out hidden build caches. | A dotfile cannot live in the folder. |
| C3 fetches `source_commit` from `origin` when it is not local. | A squash merge moves branch commits off `staging`. | None. |
| The app tests read files with `import.meta.glob` plus `?raw` and hash with WebCrypto. | The app has no Node types. | None. |
| C5 for RealDose is the NodeNext build plus an import of `@kyaloon/shared/agent-contracts`. | It proves the export works. | None. |

## Release 3: amendments for node 07

The node 07 spec (PR #36, `bc77c20`) needs four changes. The plan is `2026-10-04-node-06-release-3-amendments.md`.

| ID | Change | Why |
|---|---|---|
| A1 | `SubmissionCase` facts carry `turn_id_taken` and `call.late_digest`. The decision adds `receipt`. | Node 07 writes a receipt for a duplicate under a new ID, and a different later late report is `result_conflict`. |
| A2 | Under `executor_unavailable`, every action is `outcome_unknown`/`no_response`, or every action is `not_run`/`not_sent`. | Node 07 section 8.1. |
| A3 | The fixed unknown note binds device calls only. | An expired MCQ must tell the model that no answer arrived. |
| A4 | `ChatServerFrame` takes `ToolResultAck`. | Node 07 acknowledges an MCQ answer. The phase-1 app drops frame types it does not know. |

The corpus has 640 fixtures. The kyaloon-app mirror passes 907 tests and the RealDose mirror passes 723 tests.

## Final review

One fresh reviewer read the three branches. Verdict: ready with fixes, no Critical finding. One fix pass, with a failing test first for each finding (`tests/contracts/review-fixes.test.ts`):

1. An older app reads a newer agent advertisement and a newer mismatch agreement. A mismatch agreement has `task: null` (I11).
2. A phone `[last]` section carries no note (I06).
3. Admission requires the executor binding for a device call and a granted Start (I01, I12).
4. Admission reports its stage (`envelope`, `identity`, `payload`) and parses the payload with the schema of the persisted tool name.
5. Eligible targets are sorted by price, lowest first (I08).
6. Replay frames keep old cards beyond the 32 KiB cap. A live agent `tool_use` names an offered display or human tool and passes its input schema.
7. `LegacyTurnEndFrame` reads the live legacy `turn_end`.
8. Client frames have the 64 KiB UTF-8 cap (re-graded from Minor).
9. Recursive schemas refuse deep input before they recurse (re-graded from Minor).
10. Page strings escape U+007F to U+009F, U+2028 and U+2029 (re-graded from Minor).
11. Public history refuses a raw device or server result (re-graded from Minor).

## Deferred minors

- Record keys that equal a declared field name appear in `path` and `rule`.
- `screenshot_id` is not linked to an `ok` screenshot action.
- The parser is stricter than the grammar text (duplicate attributes, `truncated=0`, `size=0x0`). Document it in the EBNF header.
- `validateTargetForTask` passes NaN grade facts.
- No `StartGrantCase` for a replayed grant, `request_conflict` and `task_busy` (spec 9.2).
- The consumer tests do not check the installed zod version against `lock.zod`.
- I04 does not check that a reason fits the action type (`no_effect` on a read, `expect_failed` without `expect`).
- Test gaps: a passing fixture per invariant, a test that the package imports only `zod/v4`, CLI failure-path tests.

## Known test failures outside this work

- `tests/direct/route.test.ts`, "the direct route does not sit behind the legacy secret gate", fails on `origin/staging` at `c6bb25b` without this branch. Newer `wrangler.jsonc` commits turn the direct gate on.
- `tests/llm/integration_chat_do.test.ts`, the concurrent-turn test, failed once under full-suite load and passed 3 of 3 runs alone. This branch changes no runtime file.
