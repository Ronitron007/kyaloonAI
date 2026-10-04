# Node 06 Shared Contracts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the node-06 contract-only release: one pure `agent-contracts` package in kyaloonAI, its fixtures, its JSON Schema and lock, the release tooling, and byte-identical mirrors in kyaloon-app and RealDose with CI gates C1 to C5.

**Architecture:** The canonical package is one TypeScript file, `src/contracts/agent-contracts.ts`, that imports only `zod/v4`. It holds the schemas, the TypeScript types, the named invariant validators I01 to I16, the capability registry, the observation grammar parser and renderer, and the fixture runner. Node scripts in `scripts/` generate the JSON Schema and the content-hash lock, and they copy or check the mirrors against one immutable release commit. No runtime code in the Worker or the app uses the package yet. Spec section 14.1 step 1 is the whole scope.

**Tech Stack:** TypeScript 6 (Worker, app) and 5.9 (RealDose shared), `zod@3.25.76` exact through `zod/v4`, Vitest (`@cloudflare/vitest-pool-workers` in the Worker, node in the app and in RealDose), `tsx` for scripts, pnpm (Worker) and npm (app, RealDose), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md` (kyaloonAI PR #35, draft for owner review). Every bound, enum and shape in this plan comes from that spec. When this plan and the spec disagree, the spec wins (CLAUDE.md invariant 1).

## Scope

- In (spec 14.1 step 1, and the rows of section 15 that node 06 owns: AC01 to AC06, AC11, AC13, AC15, AC16 and AC17 at the contract level):
  - the pure package with every export that spec section 3.1 lists.
  - `invariants.json`, `observation-v1.ebnf`, `examples/*.json`, the generated `agent-contracts.schema.json` and `contracts.lock.json`.
  - `scripts/generate-contracts.ts` (C1, C3) and `scripts/sync-contracts.ts` (C4 and the mirror write).
  - the Worker facade, the app facade, the RealDose export `@kyaloon/shared/agent-contracts`.
  - CI workflows in all three repos.
  - one authored golden HTML page and its harness in kyaloon-app (spec 13.1).
- Out (owned by other nodes, spec 1.2 and 14.1 steps 2 to 7): any change to `src/direct/frames.ts`, the app decoders, ChatDO admission, the ledger, the alarm, task state, the native module, Swift fixture runs, the screenshot route, and every flag. No feature flag changes in this release.

## Global Constraints

- The package imports only `zod/v4`. No React, React Native, Worker, database, filesystem, network, secret or env import (spec 3.1).
- `zod` is pinned to exactly `3.25.76` in all three consumers (spec decision 1). A change of the pin is a separate contract release.
- Strict objects at every declared boundary. Unknown keys fail. No transforms, coercion, inserted defaults or `any` (spec 3.2).
- Optional means absent. `null` only where the spec states it (spec 3.2).
- Strings are well-formed Unicode. Lengths count UTF-16 code units. Byte caps count UTF-8 bytes (spec 3.2).
- Numbers are finite. Integers are safe integers. INR values have at most 2 decimal places, range 0..1,000,000 unless the spec states a tighter bound. Compare money in integer paise (spec 3.2).
- Open JSON: depth at most 8, at most 100 keys per object, no `__proto__`, `prototype` or `constructor` key (spec 3.2).
- Errors are `{code, path, rule}`. `code` is one of `invalid_type|unknown_key|out_of_bounds|invalid_format|invalid_unicode|context_mismatch`. `path` is a JSON pointer. No rejected value, raw argument, page text or secret in an error (spec 3.1).
- JSON Schema is Draft 2020-12 from `z.toJSONSchema`. An unrepresentable type fails generation (spec 3.2).
- `ContractId = {name:'agent-contracts', major:1, hash:'sha256:'+64 lowercase hex}` (spec 3.3).
- Hash every regular file under the canonical folder except `contracts.lock.json`. No symlinks. LF only (spec 3.3).
- Limits (spec 4): client frame 65,536 UTF-8 bytes, tool input 32 KiB, TaskSpec delivery 48 KiB, device result 64 KiB, observation 16,000 units hard maximum, timing at most 86,400,000 ms, model wait at most 5,000 ms.
- kyaloonAI: strict TS (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), no `any`, `pnpm typecheck` passes before each commit. Branch `abhay/node-06-shared-contracts` in `.worktrees/abhay/node-06-shared-contracts`, cut from `origin/rohan/node-06-shared-contracts-spec` (the spec commit on top of `staging`). PR base `staging`.
- kyaloon-app: `npm run typecheck` and `npm test` pass before each commit. After the lockfile changes, `grep -c '"node_modules/@rolldown/binding-' package-lock.json` prints 15. Branch `abhay/node-06-agent-contracts-mirror`, PR base `main`.
- RealDose: branch `abhay/node-06-agent-contracts-mirror` cut from `origin/staging`, PR base `staging`. Worktrees go under `.worktrees/abhay/` in each repo.
- Use `git -C <worktree path>` for every git command (the Bash cwd resets between calls).
- Docs, comments, commit messages and PR text use ASD-STE100 Simplified Technical English. Fixtures, schema strings and fixed error copy are exempt (their exact words are data). End each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A JSON payload with a key named `__proto__` (a comparison product, a supplements map, a server tool input). Expected: the parse fails with `unknown_key`. Zod 3.25.76 drops this key from a record silently, so a guard must see the raw input. Pinned by "a record refuses a __proto__ key instead of dropping it" (Task 1).
2. A lone surrogate inside any string: a display label, an observation `STR`, a status line. Expected: `invalid_unicode`. Pinned by "a lone surrogate fails with invalid_unicode" (Task 1) and "an STR with a lone surrogate fails I07" (Task 5).
3. A money value with a float artifact (`0.30000000000000004`, `1.005`, `1e-7`). Expected: the parse fails. `2548.55` and `999999.99` pass, and `toPaise` gives exact integers. Zod `multipleOf(0.01)` accepts `1e-7`, so the plan does not use it. Pinned by "money takes at most two decimals" (Task 1).
4. A lookalike host: scope `amazon.in` against `evilamazon.in`, `amazon.in.evil.com` and `www.amazon.in`. Expected: only `www.amazon.in` and `amazon.in` are in scope. Pinned by "scope matching is label-aware" (Task 3).
5. A page string that contains `<<PAGE>>` or `{{secret}}`. Expected: the renderer writes `‹‹PAGE>>` and `｛｛secret}}`, the parser never reads it as an envelope line or as a trusted marker, and a raw `<` or `{` inside a page `STR` fails I07. Pinned by "page text cannot forge the envelope or the secret marker" (Task 5).

## Choices the spec leaves open

| Topic | Choice |
|---|---|
| Rule IDs | Contextual rules use the bare IDs `I01` to `I16`. Structural rules use `shape.<SchemaName>.<field path>`: declared field names joined by `.`, array indices left out, `$` for the root. |
| Zod issue to error code | `invalid_type` → `invalid_type`. `unrecognized_keys` → `unknown_key` (path of the object, not of the key). `too_big`, `too_small` → `out_of_bounds`. `invalid_format`, `invalid_value`, `not_multiple_of`, `invalid_key`, `invalid_element` → `invalid_format`. `custom` → the `code` and `rule` in its params. |
| Union failures | When all branches of a union fail, the mapper keeps the branches whose `type` literal matched. One branch: report its issues. More than one: report the branch with the fewest issues. A tie, or no branch: report `invalid_type` at the union path. |
| Error paths | A JSON pointer keeps array indices and declared field names only. It stops at the first key that is not a declared field (a record key or an unknown key). This keeps client data out of errors. |
| Error order | Sort by `rule`, then by `path`, by UTF-16 code units. Remove exact duplicates. |
| Prototype keys | Every record schema is `z.preprocess(guard, z.record(...))`. The guard reads the raw input and adds `unknown_key` for a forbidden own key. JSON Schema uses the output side of the pipe, so generation still works. |
| Money | A refinement checks `String(value)` against `^(0|[1-9]\d*)(\.\d{1,2})?$`. `toPaise(inr) = Math.round(inr * 100)`. |
| UUID | The regex that the Worker uses today (`src/direct/request.ts`): versions 1 to 8, RFC variant, case-insensitive. `normalizeUuid` lowercases. |
| `TaskId` | `^task_[0-7][0-9A-HJKMNP-TV-Z]{25}$` (canonical uppercase ULID). |
| `Hostname` | At least two labels, each `[a-z0-9]` with inner `-`, 1..63 characters. A top-level label of digits only fails (no IPv4). |
| `HttpsUrl` | `https://` + `Hostname` + optional `:443` + RFC 3986 path, query and fragment characters, valid `%XX` escapes, at most 2048 units. |
| Snapshot URL | `https://` + `Hostname` + a path that starts with `/`, with no query and no fragment, or exactly `https://invalid.local/unavailable`. |
| Public tool results | Spec 5.2 lists `ChatContent` without `tool_result`. Today the resume replay sends the MCQ answer row as `block_end` with a `tool_result` block. The package keeps a `PublicToolResultBlock` (text or json content) in `ChatContent`, so AC05 passes. |
| Replay flag | `replay?: true` exists only on the negotiated variants of `block_end`, `tool_use` and `agent_activity` (`AgentBlockEndFrame`, `AgentToolUseFrame`, `AgentActivityFrame`). The v1 frames stay exact. |
| v1 and negotiated unions | `DirectChatClientFrame` and `ChatServerFrame` are the v1 unions. `AgentClientFrame` (app to Worker) and `AgentServerFrame` (Worker to app) are the negotiated unions. A frame in the wrong direction fails its union. |
| `CAPABILITY_CONTRACTS` | Fields: `name`, `role`, `release` (`chat_v1` or `buying_v1`), `input`, `result`, `continuation`, `projection`, `wait`. All 11 server tools project as `activity`, because the tool loop records activity for every internal tool. `get_buy_targets` and `abort_task` also project as `activity`. `record_order` and `get_prices` are not in the registry: `RESERVED_TOOL_NAMES` and `DISABLED_TOOL_NAMES` name them. |
| Server tool inputs | `ServerToolInput` is a bounded JSON object of 32 KiB at most. Their results stay with their executors (`result: null`), except `get_buy_targets` (`BuyTargets`) and `abort_task` (`AbortTaskResult`). |
| Decision invariants | I11 to I14 and I16 take a fact object (a "case") that also holds the decision that the runtime made. The validator computes the required decision with a pure `decide*` function and reports a mismatch. Fixtures use the case schemas. |
| `[last] took_ms` | Format only. The validator does not compare it with `timings`. `takeover_ms` in `[last]` must equal `StepResult.takeover_ms` when either is present. |
| `[last]` placement | A phone `StepResult` that is not withheld must have a `[last]` section. Any other `PageSnapshot` must not have one. |
| `items=` and `truncated=` | `items` counts the item lines that the block shows. `truncated` counts the items left out. Any `truncated` needs `observation_meta.truncated: true` and `omitted_items` of at least that count. |
| Secret fields | An element with `field=` of `password`, `otp`, `card`, `cvv`, `upi_pin`, `pan` or `aadhaar` has no `value=`, `value=""` or `value="{{secret}}"`. |
| Normalization in fixtures | `DirectUserMsg` has one normalizer: duplicate mentions (same `type` and `id`) keep the first. A fixture states the normalized output in `expected`. |
| Facades | Worker: `src/agent-contracts.ts`. App: `src/agent/agent-contracts.ts`. RealDose: the package export `./agent-contracts` → `dist/agent-contracts/agent-contracts.js`. |
| JSON Schema document | `{"$schema": Draft 2020-12, "$id": "urn:kyaloon:agent-contracts:1", "title": "agent-contracts@1", "$defs": {...}}`, `$defs` sorted by name, refs `#/$defs/<Name>`, 2-space indent, final LF. |
| Selected release | Each consumer workflow pins `AGENT_CONTRACTS_RELEASE: <40-hex sha>` in its `env`. C4 checks out kyaloonAI at that sha with the secret `AGENT_CONTRACTS_SOURCE_TOKEN` (read-only contents). A missing secret fails the job. |

## File structure

### kyaloonAI (canonical)

| File | Change | Job |
|---|---|---|
| `src/contracts/agent-contracts.ts` | Create | The package: schemas, types, invariants, registry, grammar, fixture runner, JSON Schema builder. |
| `src/contracts/invariants.json` | Create | I01 to I16: id, name, description. Also the rule format for structural rules. |
| `src/contracts/observation-v1.ebnf` | Create | The grammar of spec 11.1, as text. |
| `src/contracts/examples/*.json` | Create | `ContractFixture[]` per area (12 files). |
| `src/contracts/agent-contracts.schema.json` | Generate | The JSON Schema registry. |
| `src/contracts/contracts.lock.json` | Generate | Hash, file map, zod version, draft, source commit. |
| `src/agent-contracts.ts` | Create | Worker facade that re-exports `./contracts/agent-contracts`. |
| `scripts/contracts-release.ts` | Create | Pure release logic: canonical JSON, manifest hash, lock build, mirror diff, write plan. Uses `node:crypto` only. |
| `scripts/generate-contracts.ts` | Create | CLI: `--write` and `--check` (C1, C3). |
| `scripts/sync-contracts.ts` | Create | CLI: `--source-ref <sha> [--app <path>] [--realdose <path>] (--check|--write)` (C4). |
| `tests/contracts/*.test.ts` | Create | Unit tests and the C2 fixture run. |
| `tests/contracts/import-meta-glob.d.ts` | Create | The type of `import.meta.glob` for the fixture loader. |
| `package.json`, `pnpm-lock.yaml` | Modify | `zod` `3.25.76` exact. Scripts `contracts:generate`, `contracts:check`, `contracts:sync`. |
| `tsconfig.json` | Modify | Include `scripts/*contracts*.ts`. |
| `.gitattributes` | Create | `src/contracts/** text eol=lf`. |
| `.github/workflows/agent-contracts.yml` | Create | C1, C2, C3 and C5 for the Worker. |
| `CLAUDE.md`, `AGENTS.md` | Modify | Add this plan to the node-06 row. |

### kyaloon-app (mirror)

| File | Change | Job |
|---|---|---|
| `src/agent/contracts/**` | Sync | Byte-identical mirror, lock included. Never edit by hand. |
| `src/agent/agent-contracts.ts` | Create | App facade. |
| `src/agent/agent-contracts.test.ts` | Create | C1 (hash against the lock) and C2 (every fixture) under the app toolchain. |
| `src/agent/golden/product-page.html` | Create | One authored merchant page (outside the hash). |
| `src/agent/golden/product-page.golden.json` | Create | Its `GoldenFixture`. |
| `src/agent/golden/golden.test.ts` | Create | The golden schema and normalization harness. |
| `package.json`, `package-lock.json` | Modify | `zod` `3.25.76` exact. |
| `.gitattributes` | Create | `src/agent/contracts/** text eol=lf`. |
| `.github/workflows/agent-contracts.yml` | Create | C4, C1, C2, C5 (typecheck and tests). |
| `CLAUDE.md` | Modify | One line about the mirror rule. |

### RealDose (mirror)

| File | Change | Job |
|---|---|---|
| `packages/shared/src/agent-contracts/**` | Sync | Byte-identical mirror. Never edit by hand. |
| `packages/shared/package.json` | Modify | Export `./agent-contracts`. |
| `packages/shared/tests/agent-contracts.test.ts` | Create | C1, C2, and an import through the built export. |
| `.gitattributes` | Modify or create | `packages/shared/src/agent-contracts/** text eol=lf`. |
| `.github/workflows/agent-contracts.yml` | Create | C4, C1, C2, C5 (NodeNext build). |
| `docs/practices/agent-contracts.md` | Create | The mirror rule and the sync command. |
| `CLAUDE.md` | Modify | One routing row to that file. |

## Package layout (one file)

`agent-contracts.ts` keeps one file, because three module resolvers read it: the Worker bundler, Metro and NodeNext. A relative import between files needs `.js` under NodeNext, and Metro does not map `.js` to `.ts`. One file has no relative imports. The file has a banner for each spec section, in this order:

1. Contract identity and limits (spec 3.3, 4)
2. Errors, registry and the error mapper (spec 3.1)
3. Primitives (spec 4)
4. Chat v1 (spec 5)
5. Capability registry (spec 6.1)
6. Buying data (spec 6.2, 6.3)
7. Browser actions and results (spec 7)
8. Observation grammar (spec 11)
9. Control tools (spec 8)
10. Negotiation, task ownership and ACK (spec 9, 10)
11. Native boundary and screenshots (spec 12)
12. Validators I01 to I16 and the context table (spec 13.3)
13. Fixtures and the runner (spec 13.1)
14. JSON Schema document (spec 3.2)

The code may use only ES2022 built-ins that exist in workerd, Node 22 and Hermes. Do not use `TextEncoder`, `atob`, `String.prototype.isWellFormed`, regex lookbehind, regex named groups or `\p{}` escapes.

---

### Task 1: Package foundation: identity, errors, registry, primitives

**Files:**
- Create: `src/contracts/agent-contracts.ts` (sections 1 to 3)
- Create: `src/agent-contracts.ts`
- Create: `tests/contracts/primitives.test.ts`
- Modify: `package.json`, `pnpm-lock.yaml`

**Interfaces:**
- Produces:
  - `CONTRACT_NAME = 'agent-contracts'`, `CONTRACT_MAJOR = 1`, `ZOD_VERSION = '3.25.76'`, `SCHEMA_DRAFT = '2020-12'`.
  - Limits: `MAX_CLIENT_FRAME_BYTES = 65536`, `MAX_TOOL_INPUT_BYTES = 32768`, `MAX_TASK_SPEC_BYTES = 49152`, `MAX_DEVICE_RESULT_BYTES = 65536`, `OBSERVATION_TARGET_UNITS = 8000`, `OBSERVATION_MAX_UNITS = 16000`, `MAX_TIMING_MS = 86400000`, `MAX_MODEL_WAIT_MS = 5000`, `MAX_JSON_DEPTH = 8`, `MAX_JSON_KEYS = 100`.
  - `type ContractErrorCode`, `interface ContractError` (`code`, `path`, `rule`), `type ContractResult<T>` (`ok: true` with `value`, or `ok: false` with `errors`).
  - `parseContract<N extends SchemaName>(name: N, value: unknown): ContractResult<ContractType<N>>`, `schemaNames(): SchemaName[]`, `getSchema(name)`.
  - Helpers: `isWellFormedUnicode(s)`, `utf8ByteLength(s)`, `hasControlCharacter(s)`, `toPaise(inr)`, `normalizeUuid(s)`, `canonicalJson(value: JsonValue): string` (RFC 8785).
  - Schemas: `JsonValue`, `JsonObject`, `Id`, `ToolName`, `Uuid` (types `ClientTurnId`, `ExecutorId`, `RequestId`, `ConnectionId`), `ToolUseId`, `RunId`, `TaskId`, `Seq` (type `Revision`), `Ref`, `IsoTime`, `EpochMs`, `Hostname`, `StatusLine`, `HttpsUrl`, `SnapshotUrl`, `InrAmount`, `Sha256`, `ContractId`, `ScreenshotId`, `DurationMs`.
  - Internal helpers used by every later task: `reg(name, schema)`, `obj(shape)`, `text(min, max)`, `line(min, max)`, `inr(max)`, `int(min, max)`, `issue(ctx, code, path?, rule?)`, `guardedRecord(key, value)`.

- [ ] **Step 1: Add the dependency**

Run: `pnpm add zod@3.25.76 --save-exact`
Expected: `package.json` `dependencies` has `"zod": "3.25.76"`.

- [ ] **Step 2: Write the failing tests**

```ts
// tests/contracts/primitives.test.ts
import { describe, expect, it } from 'vitest';
import { canonicalJson, parseContract, toPaise, utf8ByteLength } from '../../src/agent-contracts';

const errorsOf = (name: Parameters<typeof parseContract>[0], value: unknown) => {
  const result = parseContract(name, value);
  return result.ok ? [] : result.errors;
};

describe('primitives', () => {
  it('a record refuses a __proto__ key instead of dropping it', () => {
    expect(errorsOf('JsonObject', JSON.parse('{"__proto__":{"x":1},"a":1}'))).toEqual([
      { code: 'unknown_key', path: '', rule: 'shape.JsonObject.$' },
    ]);
  });
  it('a lone surrogate fails with invalid_unicode', () => {
    expect(errorsOf('StatusLine', 'Adding \ud800 to cart')).toEqual([
      { code: 'invalid_unicode', path: '', rule: 'shape.StatusLine.$' },
    ]);
  });
  it('money takes at most two decimals', () => {
    for (const ok of [0, 19.99, 2548.55, 999999.99, 1000000]) expect(parseContract('InrAmount', ok).ok).toBe(true);
    for (const bad of [0.1 + 0.2, 1.005, 1e-7, -1, 1000000.01, Number.NaN]) expect(parseContract('InrAmount', bad).ok).toBe(false);
    expect(toPaise(2548.55)).toBe(254855);
  });
  it('JSON depth 9 fails and depth 8 passes', () => {
    const nest = (n: number): unknown => (n === 0 ? 1 : [nest(n - 1)]);
    expect(parseContract('JsonValue', nest(8)).ok).toBe(true);
    expect(errorsOf('JsonValue', nest(9))[0]?.code).toBe('out_of_bounds');
  });
  it('an unknown key reports the object path, never the key', () => {
    expect(errorsOf('ContractId', { name: 'agent-contracts', major: 1, hash: `sha256:${'a'.repeat(64)}`, secret_x: 1 }))
      .toEqual([{ code: 'unknown_key', path: '', rule: 'shape.ContractId.$' }]);
  });
  it('UUIDs accept either case; TaskId takes canonical ULIDs', () => {
    expect(parseContract('Uuid', '0F8FAD5B-D9CB-469F-A165-70867728950E').ok).toBe(true);
    expect(parseContract('TaskId', 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2F').ok).toBe(true);
    expect(parseContract('TaskId', 'task_81J9ZQ3W4X5Y6Z7A8B9C0D1E2F').ok).toBe(false);
  });
  it('hosts and URLs follow the spec 4 rules', () => {
    expect(parseContract('Hostname', 'www.amazon.in').ok).toBe(true);
    for (const bad of ['Amazon.in', 'amazon', '192.168.1.1', '*.amazon.in', 'amazon.in:443']) expect(parseContract('Hostname', bad).ok).toBe(false);
    expect(parseContract('HttpsUrl', 'https://www.amazon.in/dp/B000000001?th=1').ok).toBe(true);
    for (const bad of ['http://a.in/', 'https://u:p@a.in/', 'https://a.in:8443/', 'https://1.2.3.4/', 'https://a.in/%zz'])
      expect(parseContract('HttpsUrl', bad).ok).toBe(false);
  });
  it('IsoTime checks the calendar', () => {
    expect(parseContract('IsoTime', '2026-02-28T10:00:00.123Z').ok).toBe(true);
    expect(parseContract('IsoTime', '2026-02-30T10:00:00Z').ok).toBe(false);
    expect(parseContract('IsoTime', '2026-02-28T10:00:00+05:30').ok).toBe(false);
  });
  it('canonicalJson sorts keys by code unit and matches RFC 8785 numbers', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 1.5e-7, 'é'] })).toBe('{"a":[true,null,1.5e-7,"é"],"b":1}');
  });
  it('utf8ByteLength counts multi-byte text', () => {
    expect(utf8ByteLength('₹2,548')).toBe(8);
    expect(utf8ByteLength('😀')).toBe(4);
  });
});
```

- [ ] **Step 3: Run the tests to see them fail**

Run: `pnpm vitest run tests/contracts/primitives.test.ts`
Expected: FAIL. `Cannot find module '../../src/agent-contracts'`.

- [ ] **Step 4: Write the foundation**

Sections 1 to 3 of `src/contracts/agent-contracts.ts`. The error mapper and the registry are the parts that every later task depends on:

```ts
import { z } from 'zod/v4';

const REGISTRY = z.registry<{ id: string }>();
const SCHEMAS = new Map<string, z.ZodType>();
const DECLARED_KEYS = new Set<string>();

function reg<T extends z.ZodType>(name: string, schema: T): T {
  if (SCHEMAS.has(name)) throw new Error(`duplicate schema name ${name}`);
  REGISTRY.add(schema, { id: name });
  SCHEMAS.set(name, schema);
  return schema;
}

function obj<S extends z.core.$ZodLooseShape>(shape: S) {
  for (const key of Object.keys(shape)) DECLARED_KEYS.add(key);
  return z.strictObject(shape);
}

function issue(ctx: z.RefinementCtx, code: ContractErrorCode, path: (string | number)[] = [], rule?: string): void {
  ctx.addIssue({ code: 'custom', message: code, path, params: rule === undefined ? { code } : { code, rule } });
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);

// Zod 3.25.76 skips a __proto__ key in a record. The guard reads the raw input.
function guardedRecord<V extends z.ZodType>(value: V, maxKeys: number) {
  return z.preprocess((input, ctx) => {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      for (const key of Object.keys(input)) {
        if (FORBIDDEN_KEYS.has(key)) ctx.issues.push({ code: 'custom', message: 'unknown_key', input, params: { code: 'unknown_key' } });
      }
    }
    return input;
  }, z.record(z.string(), value).superRefine((record, ctx) => {
    if (Object.keys(record).length > maxKeys) issue(ctx, 'out_of_bounds');
  }));
}
```

The mapper turns zod issues into `ContractError[]` with the table in "Choices the spec leaves open":

```ts
function toErrors(schemaName: string, issues: readonly z.core.$ZodIssue[], prefix: PropertyKey[] = []): ContractError[] {
  const out: ContractError[] = [];
  for (const raw of issues) {
    const at = [...prefix, ...raw.path];
    if (raw.code === 'invalid_union') {
      const branches = raw.errors.filter((branch) => !branch.some(isTypeMismatch));
      if (branches.length === 1 && raw.note === undefined) out.push(...toErrors(schemaName, branches[0]!, at));
      else if (branches.length > 1) {
        const sizes = branches.map((branch) => branch.length);
        const least = Math.min(...sizes);
        const best = branches.filter((branch) => branch.length === least);
        out.push(...(best.length === 1 ? toErrors(schemaName, best[0]!, at) : [errorAt(schemaName, 'invalid_type', at)]));
      } else out.push(errorAt(schemaName, 'invalid_type', at));
      continue;
    }
    out.push(errorAt(schemaName, codeOf(raw), at, ruleOf(raw)));
  }
  return sortErrors(out);
}
```

`isTypeMismatch(i)` is `i.code === 'invalid_value' && i.path.length === 1 && i.path[0] === 'type'`. `errorAt` builds the JSON pointer from the path with `sanitizePath` (array indices and `DECLARED_KEYS` only) and the rule `shape.<schemaName>.<fieldPath or $>`. A custom issue with `params.rule` keeps that rule.

`parseContract(name, value)` calls `getSchema(name).safeParse(value)` and maps the issues. It never returns zod messages.

Primitives follow spec 4 and the choices table. `JsonValue` is recursive:

```ts
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

const jsonString = z.string().superRefine(unicodeCheck);
export const JsonValue: z.ZodType<JsonValue> = reg('JsonValue', z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), jsonString, z.array(JsonValue), guardedRecord(JsonValue, MAX_JSON_KEYS)]),
).superRefine((value, ctx) => { if (jsonDepth(value) > MAX_JSON_DEPTH) issue(ctx, 'out_of_bounds'); }));
```

`jsonDepth(scalar) = 0`, `jsonDepth(container) = 1 + max(children)`.

- [ ] **Step 5: Write the Worker facade**

```ts
// src/agent-contracts.ts
// Node 06: the only import path for the shared agent contracts in the Worker.
export * from './contracts/agent-contracts';
```

- [ ] **Step 6: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts/primitives.test.ts && pnpm typecheck`
Expected: PASS, and `tsc` prints nothing.

- [ ] **Step 7: Commit**

```bash
git -C <worktree> add package.json pnpm-lock.yaml src/contracts/agent-contracts.ts src/agent-contracts.ts tests/contracts/primitives.test.ts
git -C <worktree> commit -m "feat(contracts): add the agent-contracts primitives, errors and registry"
```

### Task 2: Chat v1 contract (spec 5)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 4)
- Create: `tests/contracts/chat-v1.test.ts`

**Interfaces:**
- Consumes: Task 1 helpers and primitives.
- Produces:
  - Client: `TextBlock`, `MentionItem`, `MentionsBlock`, `UserBlock`, `HumanAnswer`, `DirectUserMsg`, `DirectResume`, `DirectToolResultFrame`, `DirectChatClientFrame`, `normalizeDirectUserMsg(frame)`.
  - Server: `TurnStatus`, `ChatErrorCode`, `SessionReady` (with optional `agent: AgentAdvertisement`), `ResumeBegin`, `ResumeComplete` (with optional `agent` and `task`, both or neither), `ToolUseBlock`, `ActivityBlock`, `PublicToolResultBlock`, `ChatContent`, `TurnBeginFrame`, `DeltaFrame`, `BlockEndFrame`, `ToolUseFrame`, `ToolUseStartFrame`, `AgentActivityFrame`, `ChatMetaFrame`, `TurnEndFrame`, `ChatErrorFrame`, `PongFrame`, `ChatServerFrame`.
  - Legacy compatibility: `LegacyClientFrame` (`user_msg` with bounded JSON blocks, `tool_result`, `render_ack`, `resume`), `LegacyActivityEvent` (flat, no seq), `LegacyTurnEndSentinel` (no `turn_id`), `LegacyToolProgressEvent`, `HistoricalToolUse` (any `ToolName`, bounded JSON input, no new display caps).
  - Tool inputs: `Highlight`, `RenderProductsInput`, `ShowProductRecommendationsInput`, `ShowProductDetailInput`, `ShowProductComparisonInput`, `ShowSupplementSuggestionsInput`, `McqQuestion`, `MultipleChoiceQuestionsInput`, `ServerToolInput`.
  - `validateHumanAnswer(call: MultipleChoiceQuestionsInput, answer: HumanAnswer): ContractError[]` (I02).
  - `PUBLIC_TOOL_INPUTS: Record<DisplayOrHumanToolName, SchemaName>`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/contracts/chat-v1.test.ts (key cases; the file also has one accept and one reject per schema)
it('user_msg needs a non-blank text block and at most one mentions block', () => {
  expect(parseContract('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [{ type: 'text', text: '   ' }] }).ok).toBe(false);
  expect(errorsOf('DirectUserMsg', { type: 'user_msg', turn_id: UUID, content: [TEXT, MENTIONS, MENTIONS] }))
    .toContainEqual({ code: 'out_of_bounds', path: '/content', rule: 'shape.DirectUserMsg.content' });
});
it('duplicate mentions keep the first item', () => {
  const frame = { type: 'user_msg', turn_id: UUID, content: [TEXT, { type: 'mentions', v: 1, items: [M1, { ...M1, label: 'other' }] }] } as const;
  expect(normalizeDirectUserMsg(frame).content[1]).toEqual({ type: 'mentions', v: 1, items: [M1] });
});
it('an MCQ answer must answer every question, in order, from its options', () => {
  const call = { title: 'Goal', questions: [{ question_text: 'Diet?', options: ['veg', 'non-veg'] }, { question_text: 'Budget?', options: ['low', 'high'], multi_select: true }] };
  expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['veg'] }, { question_text: 'Budget?', selected: [] }] })).toEqual([]);
  expect(validateHumanAnswer(call, { answers: [{ question_text: 'Budget?', selected: [] }, { question_text: 'Diet?', selected: ['veg'] }] })[0]?.rule).toBe('I02');
  expect(validateHumanAnswer(call, { answers: [{ question_text: 'Diet?', selected: ['veg', 'non-veg'] }, { question_text: 'Budget?', selected: [] }] })[0]?.rule).toBe('I02');
});
it('the v1 server union refuses buying keys', () => {
  expect(parseContract('ChatServerFrame', { type: 'block_end', seq: 3, block: { type: 'text', text: 'hi' }, replay: true }).ok).toBe(false);
});
it('show_product_comparison needs rubric_version and keeps extra product fields', () => {
  expect(parseContract('ShowProductComparisonInput', { verdict: 'A', products: [{ rubric_version: 'v3', final_score: 8.6, name: 'X' }] }).ok).toBe(true);
  expect(parseContract('ShowProductComparisonInput', { verdict: 'A', products: [{ final_score: 8.6 }] }).ok).toBe(false);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm vitest run tests/contracts/chat-v1.test.ts`
Expected: FAIL on the missing exports.

- [ ] **Step 3: Write section 4**

Rules from spec 5.1 to 5.3, as refinements on the strict objects:
- `DirectUserMsg`: 1..16 text blocks, total text at most 8,000 units, at least one non-blank text block, at most one mentions block. Mentions: at most 10 items, id 1..256, label 1..300.
- `McqQuestion`: `question_text` 1..500, `options` 1..10 distinct non-empty strings of at most 300, optional `multi_select`. `MultipleChoiceQuestionsInput`: `title` 1..200, `questions` 1..4.
- `validateHumanAnswer` (I02): the same count and order, the exact `question_text`, every selection from that question's options, no duplicate selection, at most 1 selection for single-select. An empty `selected` is a skipped answer and is valid. Every failure has code `context_mismatch`, rule `I02`, and a path such as `/answers/1/selected/0`.
- Display caps for new data (spec 5.3): at most 10 comparison products, at most 30 supplement entries, id 1..128, labels and headings at most 200, other display text at most 2,000, aggregate input at most 32 KiB.
- `ShowProductComparisonInput.products` items are `JsonObject` with a required string `rubric_version`.
- `ServerToolInput` is a `JsonObject` of at most `MAX_TOOL_INPUT_BYTES`.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add the chat v1 frames, tool inputs and the MCQ answer check"
```

### Task 3: Capability registry and buying data (spec 6)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (sections 5 and 6)
- Create: `tests/contracts/buying-data.test.ts`

**Interfaces:**
- Produces:
  - `type CapabilityRole = 'server'|'display'|'human'|'device'`, `CapabilityContract`, `CAPABILITY_CONTRACTS: readonly CapabilityContract[]`, `getCapabilityContract(name)`, `RESERVED_TOOL_NAMES`, `DISABLED_TOOL_NAMES`, `HUMAN_WAIT_MS = 600000`, `DEVICE_WAIT_MS = 1800000`.
  - `GetBuyTargetsInput`, `DeliveryPin`, `BuyTargetsContext`, `Identity`, `Target`, `BuyTargets`, `TaskSettings`, `TaskSpec`, `TaskStatus`, `TaskFailureCode`, `StartGrantSnapshot`, `TaskState`, `BuyingClientToolName`, `FINAL_TASK_STATUSES`.
  - `isHostInScope(host, scopeHosts): boolean`, `maxUnitPriceInrFor(expectedPriceInr): number`, `isEligibleTarget(target): boolean`, `TargetGradeFacts`, `TargetFacts`.
  - `validateTargetForTask(target, facts): ContractError[]` (I08), `validateBuyTargets(value)`, `validateTaskSpec(spec)`, `validateTaskState(state)` (I09).

- [ ] **Step 1: Write the failing tests**

```ts
it('scope matching is label-aware', () => {
  expect(isHostInScope('www.amazon.in', ['amazon.in'])).toBe(true);
  expect(isHostInScope('amazon.in', ['amazon.in'])).toBe(true);
  expect(isHostInScope('evilamazon.in', ['amazon.in'])).toBe(false);
  expect(isHostInScope('amazon.in.evil.com', ['amazon.in'])).toBe(false);
});
it('the task cap is max(price x 1.15, price + 150), rounded up to the paise', () => {
  expect(maxUnitPriceInrFor(2499)).toBe(2873.85);
  expect(maxUnitPriceInrFor(499)).toBe(649);
  expect(maxUnitPriceInrFor(1000.01)).toBe(1150.02);
});
it('an amazon_cart_add target needs same_pack, the task quantity and no affiliate tag', () => { /* I08 cases */ });
it('an out_of_stock or policy-off target cannot enter a TaskSpec', () => { /* validateTaskSpec → I08 */ });
it('settings cannot raise the server total cap', () => { /* validateTaskState → I09 */ });
it('a final task has no pending call, and failed needs failure_code', () => { /* I09 */ });
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/buying-data.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write sections 5 and 6**

`CAPABILITY_CONTRACTS` rows:

| name | role | release | input | result | continuation | projection | wait |
|---|---|---|---|---|---|---|---|
| get_chat_state, update_chat_state, get_user_profile, update_user_profile, lookup_supplement_facts, lookup_safety, search_products, get_product_detail, compare_products, recommend_stack, qc_deliverable_products | server | chat_v1 | ServerToolInput | null | continue_loop | activity | none |
| render_products, show_product_recommendations, show_product_detail, show_product_comparison, show_supplement_suggestions | display | chat_v1 | their input schema | null | ack_only | card | none |
| show_multiple_choice_questions | human | chat_v1 | MultipleChoiceQuestionsInput | HumanAnswer | new_run | card | fixed 600000 |
| start_purchase_task | human | buying_v1 | StartPurchaseTaskInput | StartPurchaseTaskResult | new_run | card | fixed 600000 |
| browser_step, confirm_listing, request_handoff, stop_at_payment | device | buying_v1 | their input schema | their result schema | same_run | device_activity | heartbeat 1800000 |
| get_buy_targets | server | buying_v1 | GetBuyTargetsInput | BuyTargets | continue_loop | activity | none |
| abort_task | server | buying_v1 | AbortTaskInput | AbortTaskResult | continue_loop | activity | none |

I08 (`validateTargetForTask`) checks, each with code `context_mismatch` and rule `I08`:
- the target is in `facts.spec.targets` with the same `targetId` and the same content, when `facts.spec` is present.
- `policyMode` is `agent`, and `availability` is `in_stock` or `unknown`.
- the URL host is in `scopeHosts`, and `scopeHosts` includes the target domain.
- `entry: 'amazon_cart_add'` only for host `amazon.in` or `www.amazon.in`, path `/gp/aws/cart/add.html`, query exactly `ASIN.1=<identity.asin>&Quantity.1=<quantity>`, `packMatch: 'same_pack'`.
- an Amazon host has `affiliateDecorated: false` and no `tag` query parameter.
- with `facts.grade`: last success at most 48 hours before `now_ms`, provider date within two days, status acceptable, listing verified, no pack conflict.

`validateBuyTargets` checks unique `targetId`s and `maxUnitPriceInr === maxUnitPriceInrFor(first eligible target price)`. `validateTaskSpec` checks 1..20 targets, every target eligible, unique IDs and the cap ranges of spec 6.3. `validateTaskState` (I09) checks `task_id` against `spec.task_id`, `settings.max_total_inr <= spec.caps.max_total_inr`, `step_count <= spec.caps.max_steps`, final states with `pending: null`, `failure_code` exactly for `failed`, `start_grant` only with status `created` and non-null settings, and the `pending.name` and `pending.phase` pair.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add the capability registry, buy targets and task state checks"
```

### Task 4: Browser actions and results (spec 7)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 7)
- Create: `tests/contracts/browser.test.ts`

**Interfaces:**
- Produces: `Stage`, `Role`, `FieldClass`, `ActionStatus`, `ActionReason`, `HandoffKind`, `ApprovalKind`, `Expect`, `Action`, `BrowserStep`, `ActionResult`, `Signals`, `SIGNAL_KEYS` (declaration order), `ObservationMeta`, `PageSnapshot`, `StepResult`, `ServerCause`, `ServerToolResult`, `STATUS_REASONS: Record<ActionStatus, readonly ActionReason[]>`, `SIDE_EFFECT_ACTIONS`, `UNAVAILABLE_URL = 'https://invalid.local/unavailable'`, `SERVER_UNKNOWN_NOTE = 'Outcome unknown. Observe before any action.'`, `validateStepResultForCall(call, result): ContractError[]` (I04, I05, plus I06 and I07 from Task 5), `validateServerToolResult(call, result)`.

- [ ] **Step 1: Write the failing tests**

```ts
it('a step has 1..4 actions with terminal navigation and a first-only dialog', () => {
  expect(errorsOf('BrowserStep', { status_line: 'Open cart', actions: [{ type: 'go_back' }, { type: 'click', ref: 3 }] }))
    .toContainEqual({ code: 'invalid_format', path: '/actions/0', rule: 'I03' });
  expect(errorsOf('BrowserStep', { status_line: 'x', actions: Array(5).fill({ type: 'screenshot' }) }))
    .toContainEqual({ code: 'out_of_bounds', path: '/actions', rule: 'shape.BrowserStep.actions' });
});
it('scroll takes a direction or a ref, never both', () => {
  expect(parseContract('Action', { type: 'scroll', direction: 'down', ref: 4 }).ok).toBe(false);
  expect(parseContract('Action', { type: 'scroll', ref: 4, screens: 1 }).ok).toBe(false);
});
it('results echo the call and use permitted status and reason pairs (I04)', () => { /* count, index, type, ref, target_id, reason sets */ });
it('after_* cannot be index 0 and recovery may report several unknowns (I05)', () => { /* prefix and suffix rules */ });
it('a click cannot report timeout', () => { /* timeout only for actions with no side effect */ });
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/browser.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write section 7**

`Action` is a flat `z.union` of 16 strict objects, because zod 3.25.76 cannot put a plain union inside a discriminated union. I03 is a `superRefine` on `BrowserStep` with rule `I03` and code `invalid_format`: navigation types (`navigate`, `go_back`, `switch_tab`) only at the last index, `answer_dialog` only at index 0, at most one `screenshot`, at most one `extract`.

`STATUS_REASONS` is the reason map of spec 7.3. I04 reports each failure with code `context_mismatch` and rule `I04`. It checks these rules:
- `rejected` is present exactly when `results` is empty.
- There is one result for each action, with `index === i` and the same `type`.
- `ref` equals the action `ref` when the action has one. It is absent when the action has none.
- `target_id` equals the action value for `navigate`. It is absent for other types.
- The reason is in `STATUS_REASONS[status]`. Every status except `ok` has a reason.
- `ref_hint` comes with `ok`/`re_resolved` always, and with `not_run`/`covered` optionally.
- `timeout` is legal only for an action with no side effect.

I05 (rule `I05`): an `ok` prefix, then a run of one or more `outcome_unknown` results or at most one other stopping result, then a suffix of only `not_run` with an `after_*` reason, `refused_user_control` or `aborted`. An `after_*` reason never sits at index 0.

`validateServerToolResult(call, result)` holds the `ServerToolResult` rules of spec 7.4:
- `no_response`, `cancel_timeout`, `orphan_recovered` and `invalid_result` give one `outcome_unknown` result for each action, with the reason of the same name.
- `dropped_parallel` and `no_running_task` give `not_run`/`not_sent` for each action.
- `invalid_input` and `no_targets` give no results.
- For the unknown causes, the note equals `SERVER_UNKNOWN_NOTE`, or the invalid-result prefix plus that note.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add browser actions, step results and the I03 to I05 checks"
```

### Task 5: Observation format v1 (spec 11)

**Files:**
- Create: `src/contracts/observation-v1.ebnf` (the grammar block of spec 11.1, byte for byte, plus a header comment)
- Modify: `src/contracts/agent-contracts.ts` (section 8)
- Create: `tests/contracts/observation.test.ts`

**Interfaces:**
- Produces: `ObservationDoc`, `ObservationItem`, `ObservationLast`, `parseObservation(text): ContractResult<ObservationDoc>`, `renderObservation(doc): string`, `renderPageString(value): string` (substitutes `<` → `‹` and `{` → `｛`, then JSON-quotes), `SECRET_MARKER = '{{secret}}'`, `renderServerLastSection(call, result): string`, `wrapObservationForModel(text, nonce): string`, `normalizeObservationForCompare(text): string`, `validateObservationConsistency(snapshot, step?): ContractError[]` (I06, I07).

- [ ] **Step 1: Write the failing tests**

```ts
const EXAMPLE_A = [
  '<<PAGE>>',
  '[page] host="shop.example" path="/p/whey" stage=product tab=0 tabs=1 title="Example Whey 2 lb"',
  '[view] screen=1 screens=4 size=393x659 scrolled=0%',
  '[blocking] kind=bottom_sheet label="Added to cart" covers=45%',
  '  *4131 button "Go to cart"',
  '[content] items=3',
  '  heading 1 "Example Whey 2 lb"',
  '  4102 radio "2 lb" checked',
  '  4104 spinbutton "Quantity" value="1" field=quantity',
  '[offscreen] above=0 below=12 landmarks_below=["Product details"]',
  '[signals] cart_count=1 price_inr=2499 out_of_stock=false',
  '<</PAGE>>',
  '[last] actions=3 took_ms=2140',
  '  0 click ref=4102 ok',
  '  1 click ref=4120 ok',
  '  2 click ref=4125 not_run reason=after_blocking_layer',
].join('\n');

it('parses and renders the three spec examples byte for byte', () => {
  for (const text of [EXAMPLE_A, EXAMPLE_B, EXAMPLE_C]) {
    const parsed = parseObservation(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(renderObservation(parsed.value)).toBe(text);
  }
});
it('page text cannot forge the envelope or the secret marker', () => {
  expect(renderPageString('<<PAGE>> {{secret}}')).toBe('"‹‹PAGE>> ｛｛secret}}"');
  const forged = EXAMPLE_A.replace('title="Example Whey 2 lb"', 'title="<<PAGE>>"');
  expect(validateObservationConsistency(snapshotWith(forged))).toContainEqual({ code: 'invalid_format', path: '/observation', rule: 'I07' });
});
it('structured signals, stage and tabs must agree with the text (I06)', () => { /* signals mismatch, stage mismatch */ });
it('a withheld snapshot has an empty observation and no signals (I07)', () => { /* withheld rules */ });
it('an escaped observation under 16,000 units can still break the 64 KiB result cap (I07)', () => { /* 15,000 '"' characters */ });
it('an STR with a lone surrogate fails I07', () => { /* '\\ud800' escape inside a title */ });
it('a secret field shows no value', () => { /* field=password value="hunter2" fails */ });
it('wraps the envelope once for the model', () => {
  expect(wrapObservationForModel(EXAMPLE_A, '0123456789abcdef').split('\n')[0]).toBe('<page-data nonce="0123456789abcdef">');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/observation.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write section 8**

The parser splits the text on LF, refuses CR and a trailing LF, and reads each line with a cursor (`lit`, `str`, `int`, `num`, `pct`, `enum`, `strArray`). `str` reads one JSON string literal and decodes it with `JSON.parse`. The parser follows the state order of the grammar: `[page]`, optional `[view]`, optional `[dialog]`, zero to 8 `[blocking]` blocks, `[content]`, optional `[offscreen]`, optional `[frames]`, optional `[extract]`, `[signals]`, `<</PAGE>>`, then an optional `[last]` section. Every grammar failure is `{code:'invalid_format', path:'/observation', rule:'I06'}`.

The renderer writes the canonical form: element attributes in the grammar order of `ATTR`, signals in `SIGNAL_KEYS` order, numbers with `String(n)`.

`validateObservationConsistency` (I06, I07):
- I06 checks that the text agrees with the structured fields:
  - `[page]` host and path give the snapshot URL. Stage and tabs are equal.
  - `[signals]` equals `signals`.
  - A `[dialog]` line is present exactly when `signals.dialog_open` is true. Then content is `unavailable reason=dialog_open`.
  - Content `unavailable reason=budget|loading|process_terminated` comes exactly with the same `observation_meta.fallback`.
  - The `[last]` section matches the results: count, index, type, ref or target, status, reason, `ref_hint`, `rejected` and `takeover_ms`.
  - `[extract]` is present exactly when an `extract` result is `ok`, with its index.
  - The sentinel URL comes only with stage `unknown`.
- I07 checks visibility and budget:
  - `withheld: 'user_control'` comes exactly with an empty observation. Then `signals` is `{}` and the meta is `{format:1, truncated:false, omitted_items:0}`.
  - The observation has at most 16,000 units. `JSON.stringify(result)` has at most 65,536 UTF-8 bytes.
  - Each decoded page string is well-formed and has no `<`. A `{` occurs only inside `{{secret}}`.
  - The length caps and the count caps of spec 11.2 hold.
  - Secret fields show no value. Each `truncated=` count agrees with the meta.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/contracts/observation-v1.ebnf
git -C <worktree> commit -am "feat(contracts): add the v1 observation grammar, renderer and the I06 and I07 checks"
```

### Task 6: Control tools and result admission by call (spec 8, 10.1)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 9 and part of section 12)
- Create: `tests/contracts/control-tools.test.ts`

**Interfaces:**
- Produces: `StartPurchaseTaskInput`, `StartPurchaseTaskResult`, `ConfirmListingInput`, `ConfirmListingResult`, `RequestHandoffInput`, `RequestHandoffResult`, `StopAtPaymentInput`, `StopAtPaymentResult`, `AbortTaskInput`, `AbortTaskResult`, `BuyingPhoneResult`, `BuyingToolResultFrame`, `PersistedCall`, `validateControlResult(name, call, result, facts?)` (I10), `validateToolResultForCall(frame: unknown, call: PersistedCall): ContractResult<DirectToolResultFrame | BuyingToolResultFrame>` (I01, I02, I04 to I07, I10).

- [ ] **Step 1: Write the failing tests**

```ts
it('auto_accepted is legal only for an exact verdict (I10)', () => { /* different_pack + auto_accepted fails */ });
it('host_approved appears exactly for an approved outside_host and equals the host (I10)', () => { /* cases */ });
it('confirmation appears exactly with confirmation_seen and has stage confirmation (I10)', () => { /* cases */ });
it('request_handoff input: approval exactly for kind approval, host exactly for outside_host', () => { /* parse cases */ });
it('a phone cannot send a server result, a display ack or a data-tool result', () => {
  expect(firstRule(validateToolResultForCall(frameFor('search_products', { answers: [] }), callOf('search_products')))).toBe('I01');
  expect(validateToolResultForCall(frameFor('browser_step', { source: 'server', tool_use_id: 'c1', cause: 'no_response', note: 'x', created_at: NOW }), callOf('browser_step')).ok).toBe(false);
});
it('the three tool ids must agree with the persisted call (I01)', () => { /* outer, nested, payload */ });
it('a buying result needs agent, and an MCQ result must not have one', () => { /* cases */ });
it('a started result must match its grant (I10)', () => { /* target, settings, hash */ });
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/control-tools.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write section 9 and the admission check**

`validateToolResultForCall` order:
1. Look up `getCapabilityContract(call.name)`. A role other than `human` or `device`, or a null result schema, gives `{context_mismatch, /tool_use_id, I01}` and stops.
2. Parse the envelope: `DirectToolResultFrame` for `show_multiple_choice_questions`, `BuyingToolResultFrame` for the buying tools. The frame must be at most 65,536 UTF-8 bytes.
3. I01: outer `tool_use_id`, nested `tool_use_id`, payload `tool_use_id` (when the payload has one) and `call.tool_use_id` are equal. The `agent.task_id` and `agent.executor_id` equal `call.task_id` and `call.executor_id`.
4. Parse the payload with the result schema of the persisted name, at the pointer `/content/0/content/0/json`.
5. Context: I02 for the MCQ, `validateStepResultForCall` for `browser_step`, and I10 for the control tools.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add the buying control tools and the result admission check"
```

### Task 7: Negotiation, task ownership, delivery and ACK (spec 9, 10)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 10 and part of section 12)
- Create: `tests/contracts/negotiation.test.ts`

**Interfaces:**
- Produces:
  - Frames: `AgentAdvertisement`, `AgentHello`, `AgentResume`, `AgentAgreement`, `TaskStartRequest`, `TaskStartGranted`, `DeviceDelivery`, `TaskStateFrame`, `AgentTurnEndFrame`, `HeartbeatFrame`, `AbortFrame`, `CancelStepFrame`, `QueuedFrame`, `ToolResultAck`, `BuyingErrorCode`, `BuyingErrorFrame`, `AgentBlockEndFrame`, `AgentToolUseFrame`, `AgentActivityFrame`, `AgentClientFrame`, `AgentServerFrame`.
  - I11: `NegotiationCase`, `decideAgentAgreement`, `validateNegotiationCase`.
  - I12: `ExecutorAuthorizationCase`, `decideExecutorAuthorization`, `validateExecutorAuthorizationCase`.
  - I13: `SubmissionCase`, `decideSubmission`, `validateSubmissionCase`.
  - I14: `DeliveryCase`, `decideDeliveryHandling`, `validateDeliveryCase`.
  - `submissionDigestInput(frame: BuyingToolResultFrame | DirectToolResultFrame): string` (the JCS text that the runtime hashes, spec 10.1).
  - `deriveDeviceActivity(toolUse, status): ActivityBlock` (spec 5.4).

- [ ] **Step 1: Write the failing tests**

```ts
it('ready needs an exact name, major and hash match (I11)', () => { /* ready vs contract_mismatch */ });
it('a disabled environment advertises nothing', () => { /* decideAgentAgreement → null */ });
it('only the bound executor and connection may answer a pending device call (I12)', () => { /* cases */ });
it('a late report for a closed call checks the original executor only (I12)', () => { /* cases */ });
it('any buying-ready owner may cancel a Start before the grant (I12)', () => { /* cases */ });
it('the same submission gives duplicate; changed content gives turn_conflict; a second result gives result_conflict (I13)', () => { /* cases */ });
it('history never executes; a redispatch without a receipt observes and reports unknown (I14)', () => { /* the 10.3 matrix rows */ });
it('heartbeat and abort go app to Worker only; cancel_step and queued go Worker to app only', () => {
  expect(parseContract('AgentServerFrame', { type: 'heartbeat', task_id: TASK }).ok).toBe(false);
  expect(parseContract('AgentClientFrame', { type: 'cancel_step', task_id: TASK, tool_use_id: 'c1' }).ok).toBe(false);
});
it('an ACK has code exactly when it is rejected', () => { /* cases */ });
it('device activity uses the status_line and never the raw input', () => { /* deriveDeviceActivity */ });
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/negotiation.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write section 10**

`decideSubmission` implements spec 10.1 steps 5 to 7:

| Facts | Disposition | Error |
|---|---|---|
| stored digest for this submission ID, equal | duplicate (or the stored terminal disposition) | none |
| stored digest for this submission ID, different | rejected | turn_conflict |
| call pending, payload valid | accepted | none |
| call pending, payload invalid | rejected | invalid_tool_result |
| call accepted, same digest under a new submission ID | duplicate | none |
| call accepted, different digest | rejected | result_conflict |
| call closed by the server, payload valid, no late note yet | late_recorded | none |
| call closed by the server, payload valid, a late note exists | late_recorded | none (no second note) |
| call closed by the server, payload invalid | rejected | invalid_tool_result |

`decideDeliveryHandling` implements the phone rows of spec 10.3:

| Facts | Handling |
|---|---|
| a history frame | `display_only` |
| live, no ledger record | `execute` |
| live duplicate, the same process runs it | `attach` |
| live redispatch, a cached result | `resend_cached` |
| a receipt, no result, after a restart | `observe_unknown` |
| a redispatch, no receipt | `observe_unknown` (reason `recovery_without_receipt`) |
| a different input under the same call ID | `conflict` |

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add negotiation, ownership, delivery and ACK contracts with I11 to I14"
```

### Task 8: Native boundary and screenshots (spec 12)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 11 and part of section 12)
- Create: `tests/contracts/native.test.ts`

**Interfaces:**
- Produces: `NativeAction`, `NativeTaskContext`, `NativeFailure`, `NativeMode`, `ConfigureTaskRequest`, `ConfigureTaskReply`, `LoadUrlRequest`, `LoadUrlReply`, `ObserveRequest`, `StepRequest`, `StepReply`, `CancelRequest`, `CancelReply`, `SnapshotRequest`, `SnapshotReply`, `ClearTaskRequest`, `ClearTaskReply`, `interface NativePageController`, `NativeRequestCase` + `validateNativeRequestCase` (I15), `ScreenshotPurpose`, `ScreenshotUploadHeaders`, `ScreenshotUploadResponse`, `ScreenshotErrorStatus`, `ScreenshotUploadCase` + `decideScreenshotUpload` + `validateScreenshotUploadCase` (I16), `inspectJpeg(bytes: Uint8Array)`, `decodeBase64(text)`.

- [ ] **Step 1: Write the failing tests**

```ts
it('navigate in a native step must name a pinned target and its exact URL (I15)', () => { /* cases */ });
it('a native step runs only in agent mode, 1..4 actions, deadline 1,000..30,000 ms (I15)', () => { /* cases */ });
it('a PNG that claims to be a JPEG fails, and a JPEG gives its size', () => {
  expect(inspectJpeg(PNG_BYTES)).toEqual({ ok: false });
  expect(inspectJpeg(TINY_JPEG_393x659)).toEqual({ ok: true, width: 393, height: 659 });
});
it('a screenshot upload needs a pending browser_step with a screenshot action (I16)', () => { /* step purpose */ });
it('identical bytes give the original id, other bytes give 409 screenshot_conflict (I16)', () => { /* idempotency */ });
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/native.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write section 11**

`inspectJpeg` checks the SOI marker `FF D8`, walks the segments, and reads the size from the first SOF marker (`C0` to `CF` except `C4`, `C8`, `CC`). It returns `{ok:false}` for any other byte layout. `decideScreenshotUpload` returns the HTTP status and body of spec 12.2: 201 with a new ID, 200 for identical bytes, 400 for a bad image or bad headers, 401 for auth, 404 for a call that the user cannot see, 409 `screenshot_conflict`, 413 for more than 307,200 bytes. A width outside 320..430 or a height outside 1..2048 is 400.

- [ ] **Step 4: Run the tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> commit -am "feat(contracts): add the native controller contract, screenshot checks and I15 and I16"
```

### Task 9: Fixtures, invariants file and the C2 corpus (spec 13)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (sections 12 and 13)
- Create: `src/contracts/invariants.json`
- Create: `src/contracts/examples/{primitives,chat-v1,legacy,tool-inputs,buying-data,browser-actions,browser-results,observation,control-tools,negotiation,native,fixtures}.json`
- Create: `tests/contracts/fixtures.test.ts`, `tests/contracts/import-meta-glob.d.ts`

**Interfaces:**
- Produces: `INVARIANTS` (`I01` to `I16` with names), `ContractFixture`, `GoldenFixture`, `checkContract(name, value, context?)`, `runContractFixture(fixture): {fixture_id; ok; problems: string[]}`, `compareActionResults(expected, actual)` (ignores `ms` and `detail`), `CONTEXT_CHECKS` (internal), `NORMALIZERS` (internal).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/contracts/fixtures.test.ts
import { describe, expect, it } from 'vitest';
import { INVARIANTS, runContractFixture, schemaNames } from '../../src/agent-contracts';
import invariantsFile from '../../src/contracts/invariants.json';

const files = import.meta.glob<unknown[]>('../../src/contracts/examples/*.json', { eager: true, import: 'default' });
const fixtures = Object.values(files).flat() as Array<{ fixture_id: string; schema: string; valid: boolean; error?: { rule: string } }>;

describe('contract fixtures (C2)', () => {
  it.each(fixtures.map((f) => [f.fixture_id, f] as const))('%s', (_id, fixture) => {
    expect(runContractFixture(fixture).problems).toEqual([]);
  });
  it('fixture ids are unique', () => {
    expect(new Set(fixtures.map((f) => f.fixture_id)).size).toBe(fixtures.length);
  });
  it('every registered schema has an accepted and a rejected fixture (AC03)', () => {
    const missing = schemaNames().filter((name) =>
      !fixtures.some((f) => f.schema === name && f.valid) || !fixtures.some((f) => f.schema === name && !f.valid));
    expect(missing).toEqual([]);
  });
  it('every invariant has a passing fixture and a failing fixture (AC03)', () => {
    const missing = Object.keys(INVARIANTS).filter((rule) => !fixtures.some((f) => !f.valid && f.error?.rule === rule));
    expect(missing).toEqual([]);
  });
  it('invariants.json lists the same ids and names as the package', () => {
    expect(invariantsFile.invariants.map((i: { id: string; name: string }) => [i.id, i.name])).toEqual(Object.entries(INVARIANTS));
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/fixtures.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write the runner and the corpus**

`runContractFixture` does these steps in order:
1. Parse the fixture with `ContractFixture`.
2. Check that `schema` is a registered name.
3. Run `checkContract(schema, input, context)`.
4. For `valid: true`, compare `canonicalJson(NORMALIZERS[schema]?.(value) ?? value)` with `canonicalJson(expected ?? input)`.
5. For `valid: false`, require `error`, and require an equal `{path, rule}` in the returned errors.

The corpus follows spec 13.2. Each file is a JSON array of `ContractFixture`. Fixture IDs start with the area, for example `browser-actions-click-ok`. The corpus has at least these fixtures:
- one accepted and one rejected fixture for each registered schema.
- one accepted fixture for each action type, and one fixture for each status and reason pair.
- the three observation examples, the fake envelope and the fake secret marker.
- MCQ reorder, missing, extra, duplicate, wrong option, and two selections for single-select.
- the forged server result, the forged executor, `render_ack` on the negotiated union, and a data-tool result from the phone.
- the 64 KiB UTF-8 frame, the oversized escaped observation, and the PNG that claims to be a JPEG.
- every decision row of I11 to I14.

- [ ] **Step 4: Run all contract tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/contracts/invariants.json src/contracts/examples tests/contracts
git -C <worktree> commit -am "test(contracts): add the fixture runner, invariants file and the C2 corpus"
```

### Task 10: JSON Schema, hash, lock and sync tooling (spec 3.2, 3.3)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (section 14)
- Create: `scripts/contracts-release.ts`, `scripts/generate-contracts.ts`, `scripts/sync-contracts.ts`
- Create: `tests/contracts/json-schema.test.ts`, `tests/contracts/release.test.ts`
- Create: `.gitattributes`, `.github/workflows/agent-contracts.yml`
- Modify: `package.json`, `tsconfig.json`

**Interfaces:**
- Produces:
  - Package: `buildJsonSchemaDocument(): JsonObject`.
  - `scripts/contracts-release.ts`: the constants `LOCK_FILE`, `SCHEMA_FILE` and `GENERATED_FILES`, and the functions `sha256Hex(bytes)`, `manifestHash(files)`, `buildLock(input)`, `serializeJson(value)`, `diffMirror(release, target)` and `planMirrorWrite(release, target, previousLock)`.
  - CLI `pnpm contracts:generate` (`--write`), `pnpm contracts:check` (`--check`), `pnpm contracts:sync -- --source-ref <sha> --app <path> --realdose <path> --check|--write`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/contracts/release.test.ts
it('the manifest hash follows spec 3.3', () => {
  const files = new Map([['b.json', bytes('{}\n')], ['a.ts', bytes('x\n')]]);
  const { hash, files: map } = manifestHash(files);
  expect(Object.keys(map)).toEqual(['a.ts', 'b.json']);
  const manifest = canonicalJson({ name: 'agent-contracts', major: 1, files: map });
  expect(hash).toBe(`sha256:${sha256Hex(bytes(manifest))}`);
});
it('a CR byte or a symlink fails the release', () => { /* manifestHash throws on \r */ });
it('the mirror diff reports missing, extra and changed files', () => { /* diffMirror */ });
it('a write removes only files of the previous lock', () => { /* planMirrorWrite */ });

// tests/contracts/json-schema.test.ts
it('every registered schema is a $def, refs resolve, and objects are closed', () => {
  const doc = buildJsonSchemaDocument();
  expect(Object.keys(doc.$defs as object)).toEqual([...schemaNames()].sort());
  // every "$ref" is "#/$defs/<Name>" for a Name in $defs; every object with properties has additionalProperties false
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run tests/contracts/release.test.ts tests/contracts/json-schema.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write the tooling**

`manifestHash`:

```ts
export function manifestHash(files: ReadonlyMap<string, Uint8Array>): { hash: string; files: Record<string, string> } {
  const paths = [...files.keys()].filter((p) => p !== LOCK_FILE).sort(compareCodeUnits);
  const map: Record<string, string> = {};
  for (const path of paths) {
    const data = files.get(path)!;
    if (data.includes(0x0d)) throw new Error(`${path} has a CR byte; contract files use LF only`);
    map[path] = sha256Hex(data);
  }
  const manifest = canonicalJson({ name: CONTRACT_NAME, major: CONTRACT_MAJOR, files: map });
  return { hash: `sha256:${sha256Hex(new TextEncoder().encode(manifest))}`, files: map };
}
```

`generate-contracts.ts --write [--source-commit <sha>]`:
1. Check that the installed `zod/package.json` version is `3.25.76`.
2. Use the source commit (default `git rev-parse HEAD`). Every authored file under `src/contracts/` (all files except the two generated ones) must equal `git cat-file blob <sha>:<path>`, and the commit must have no other authored file.
3. Build the schema with `buildJsonSchemaDocument()` and `serializeJson`.
4. Hash the authored files plus the new schema file. Write the schema and the lock (`name, major, hash, files, zod, schema_draft, source_commit`, in this key order).

`generate-contracts.ts --check`: C1 recomputes the hash of the committed files and compares it and the file map with the lock. C3 reads `source_commit` from the lock, runs `git fetch origin <sha>` when the commit is not local, checks the authored files against it, regenerates the schema and the lock in memory, and compares the bytes.

`sync-contracts.ts`: reads the release with `git ls-tree -r -z <sha> -- src/contracts` and `git cat-file blob`, refuses a non-regular file mode, runs C1 on the release, then compares or writes each target (`<app>/src/agent/contracts`, `<realdose>/packages/shared/src/agent-contracts`). `--write` first checks `git -C <target> status --porcelain -- <dir>` is empty. It never stages, commits or switches branches.

`.github/workflows/agent-contracts.yml` (pull requests to `staging` and `main`): checkout with `fetch-depth: 0`, pnpm install, `pnpm contracts:check` (C1, C3), `pnpm vitest run tests/contracts` (C2), `pnpm typecheck` (C5).

- [ ] **Step 4: Run all tests and the type check**

Run: `pnpm vitest run tests/contracts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add scripts/contracts-release.ts scripts/generate-contracts.ts scripts/sync-contracts.ts tests/contracts .gitattributes .github/workflows/agent-contracts.yml
git -C <worktree> commit -am "build(contracts): add the JSON Schema build, the lock, the drift checks and the mirror sync"
```

### Task 11: The first release commit

**Files:**
- Generate: `src/contracts/agent-contracts.schema.json`, `src/contracts/contracts.lock.json`
- Modify: `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1: Commit the authored inputs**

Make sure `git -C <worktree> status --porcelain -- src/contracts` prints nothing.

- [ ] **Step 2: Generate**

Run: `pnpm contracts:generate`
Expected: it writes the two generated files and prints the hash and the source commit.

- [ ] **Step 3: Check**

Run: `pnpm contracts:check`
Expected: `C1 ok`, `C3 ok`.

- [ ] **Step 4: Commit the generated outputs**

```bash
git -C <worktree> add src/contracts/agent-contracts.schema.json src/contracts/contracts.lock.json CLAUDE.md AGENTS.md
git -C <worktree> commit -m "build(contracts): release agent-contracts@1 <hash prefix>"
```

The full SHA of this commit is the release that the mirrors pin.

- [ ] **Step 5: Push and open the PR**

```bash
git -C <worktree> push -u origin abhay/node-06-shared-contracts
gh pr create --repo Ronitron007/kyaloonAI --base staging --head abhay/node-06-shared-contracts
```

Ask the owner to merge with a merge commit, not a squash. A squash keeps the content but moves the release SHA off `staging`.

### Task 12: kyaloon-app mirror

**Files:** see "kyaloon-app (mirror)" above.

- [ ] **Step 1: Make the worktree**

```bash
git -C ~/Documents/Projects/kyaloon-app fetch origin
git -C ~/Documents/Projects/kyaloon-app worktree add .worktrees/abhay/node-06-agent-contracts-mirror -b abhay/node-06-agent-contracts-mirror origin/main
```

Make sure `.worktrees` is ignored first (add it to `.gitignore` in the same PR when it is not).

- [ ] **Step 2: Add zod**

Run: `npm install zod@3.25.76 --save-exact`, then `grep -c '"node_modules/@rolldown/binding-' package-lock.json`.
Expected: `15`. If not, delete `node_modules` and `package-lock.json`, run `npm install`, and check again.

- [ ] **Step 3: Sync the mirror**

Run (in the kyaloonAI worktree): `pnpm contracts:sync -- --source-ref <release sha> --app <app worktree> --write`, then the same command with `--check`.
Expected: `app: in sync`.

- [ ] **Step 4: Add the facade, the C1/C2 test and the golden harness**

The test reads the mirror with `node:fs`, recomputes the hash with `node:crypto` and the RFC 8785 manifest, compares it with the lock, and runs every fixture through `runContractFixture` from the facade. The golden test parses `product-page.golden.json` with `GoldenFixture`, checks that the HTML file exists under `src/agent/golden/`, parses the observation, and checks the expected results against the expected actions with I04 and I05. It does not claim browser parity (spec 13.1).

- [ ] **Step 5: Add the workflow**

C4 checks out `Ronitron007/kyaloonAI` at `env.AGENT_CONTRACTS_RELEASE` with `secrets.AGENT_CONTRACTS_SOURCE_TOKEN`, installs it, and runs `pnpm contracts:sync -- --source-ref $AGENT_CONTRACTS_RELEASE --app $GITHUB_WORKSPACE/app --check`. Then the job runs `npm ci`, `npm run typecheck` and `npm test` in the app.

- [ ] **Step 6: Verify, commit, push, open the PR**

Run: `npm run typecheck && npm test`
Expected: PASS. Then commit, push, and run `gh pr create --base main`.

### Task 13: RealDose mirror

**Files:** see "RealDose (mirror)" above.

- [ ] **Step 1: Make the worktree** (`origin/staging`, `.worktrees/abhay/node-06-agent-contracts-mirror`).
- [ ] **Step 2: Sync the mirror** with `--realdose <worktree> --write`, then `--check`.
- [ ] **Step 3: Add the export**

```json
"./agent-contracts": {
  "types": "./dist/agent-contracts/agent-contracts.d.ts",
  "import": "./dist/agent-contracts/agent-contracts.js"
}
```

- [ ] **Step 4: Add the test** (C1, C2, and an import of `dist/agent-contracts/agent-contracts.js` after `npm run build`).
- [ ] **Step 5: Add the workflow** (C4 as in Task 12 with `--realdose`, then `npm ci`, `npm run build` and `npm test -- --run` in `packages/shared`).
- [ ] **Step 6: Add `docs/practices/agent-contracts.md` and its `CLAUDE.md` routing row.**
- [ ] **Step 7: Verify, commit, push, open the PR** (`--base staging`).

### Task 14: Final checks

- [ ] **Step 1:** In kyaloonAI, run `pnpm contracts:check`, `pnpm vitest run tests/contracts` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 2:** Run `pnpm contracts:sync -- --source-ref <release sha> --app <app worktree> --realdose <realdose worktree> --check`. Expected: both targets in sync.
- [ ] **Step 3:** Ask one fresh reviewer to read the spec and the three diffs.
- [ ] **Step 4:** Put the owner steps in the PR text: the read-only token secret in both consumers, the merge style, the review of the spec draft.
