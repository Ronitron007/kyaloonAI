# Node 06 Release 3: Amendments for Node 07

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the four gaps between the node 06 package (release 2, `ea0e0dd`) and the node 07 tool-loop spec, then cut release 3 and re-sync both mirrors.

**Architecture:** Each amendment changes one schema or one pure function in `src/contracts/agent-contracts.ts`, with a failing test first. The fixture corpus changes through the fixture script. Release 3 follows the release sequence of the node 06 plan (Task 13): commit the authored inputs, run `pnpm contracts:generate`, commit the generated files, then sync the mirrors and pin the new release commit.

**Tech Stack:** TypeScript, `zod/v4` from `zod@3.25.76`, Vitest with the Workers pool.

**Spec:** `docs/superpowers/specs/2026-10-04-node-06-shared-contracts-design.md` (PR #35). The gaps come from `docs/superpowers/specs/2026-10-04-tool-loop-v2-design.md` (PR #36, commit `bc77c20`).

## Global Constraints

- The package imports only `zod/v4`. No transforms, no defaults, strict objects only.
- Error rules stay `I01` to `I16` or `shape.<Schema>.<path>`. No new invariant ID.
- The release sequence and the lock key order do not change.
- The mirrors in kyaloon-app (`src/agent/contracts/`) and RealDose (`packages/shared/src/agent-contracts/`) are byte-identical copies. Never edit them by hand.

## The gaps

| ID | Node 07 rule | Node 06 release 2 | Amendment |
|---|---|---|---|
| A1 | §7 and §8.3: a new submission ID for an identical accepted result or an equivalent late report writes a receipt. A different later late report is `result_conflict`. §4.3: a submission ID that already names another message is a conflict. | `decideSubmission` has `new_row` only. A second, different late report gets `late_recorded`. The facts carry `late_note: boolean`, with no digest. | The facts carry `turn_id_taken` and `call.late_digest`. The decision adds `receipt`. |
| A2 | §8.1: under `executor_unavailable`, an issued call reports `outcome_unknown` with reason `no_response`. A call that was never sent reports `not_run`/`not_sent`. | Any `outcome_unknown` reason passes, and one result can mix the two kinds. | All actions are `outcome_unknown`/`no_response`, or all are `not_run`/`not_sent`. |
| A3 | §8.2: an ordinary human wait expires with `no_response`, and the model explains that no answer arrived. | Every `no_response` note must be "Outcome unknown. Observe before any action." | The fixed unknown note applies to device calls only. Other notes stay code-owned, 1 to 500 units. |
| A4 | §7 and §15: an MCQ answer gets a durable ACK. Old apps stay compatible while the ACK consumer rolls out. Node 06 §5.1 sends an invalid MCQ answer through the §10 rejection, which emits a rejected ACK. | `tool_result_ack` is only in `AgentServerFrame`. | `ChatServerFrame` also takes `ToolResultAck`. The phase-1 app drops frame types that it does not know (checked in `DirectChatSession.onLiveFrame` and `workerFrameToEvent`). |

## Review Focus

- A retry under the same submission ID after a dedup receipt must return `duplicate`, not `accepted`.
- A late report under a new ID with the same digest as the stored late note must write a receipt and no second note.
- An `invalid_result` closure of a human call must accept a note other than the device note.
- A `ToolResultAck` with `disposition: 'rejected'` and no `code` must still fail inside `ChatServerFrame`.
- The fixture corpus must keep one negative fixture for each changed rule.

---

### Task 1: I13 receipts, late digests and taken submission IDs (A1)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (the `SubmissionDecision`, `SubmissionCaseShape` and `decideSubmission` block)
- Modify: `tests/contracts/negotiation.test.ts` (the `submission idempotency` block)
- Modify: `src/contracts/examples/negotiation.json` (through the fixture script)

**Interfaces:**
- Produces:
  ```ts
  SubmissionDecision = { ack: AckDisposition | null; error: 'turn_conflict' | 'result_conflict' | 'invalid_tool_result' | null; new_row: boolean; receipt: boolean };
  SubmissionFacts = {
    submission: { turn_id: Uuid; digest: Sha256 };
    stored: { digest: Sha256; ack: AckDisposition } | null;
    turn_id_taken: boolean;
    call: { state: 'pending' | 'accepted' | 'closed_by_server'; accepted_digest: Sha256 | null; late_digest: Sha256 | null };
    payload_valid: boolean;
  };
  decideSubmission(facts: SubmissionFacts): SubmissionDecision
  ```
  `new_row` means a new outcome or late-note row. `receipt` means a new receipt row for this submission ID. Node 07 reads both.

- [ ] **Step 1: Write the failing test.** Replace the `submission idempotency` cases with this table:

```ts
const base: SubmissionCase = {
  submission: { turn_id: UUID_C, digest: DIGEST_1 },
  stored: null,
  turn_id_taken: false,
  call: { state: 'pending', accepted_digest: null, late_digest: null },
  payload_valid: true,
  decision: { ack: 'accepted', error: null, new_row: true, receipt: true },
};
const none = { new_row: false, receipt: false };

it('decides each row of the admission table', () => {
  expect(decideSubmission(base)).toEqual({ ack: 'accepted', error: null, new_row: true, receipt: true });
  expect(decideSubmission({ ...base, payload_valid: false })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', new_row: true, receipt: true });
  expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'accepted' } })).toEqual({ ack: 'duplicate', error: null, ...none });
  expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'duplicate' } })).toEqual({ ack: 'duplicate', error: null, ...none });
  expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'late_recorded' } })).toEqual({ ack: 'late_recorded', error: null, ...none });
  expect(decideSubmission({ ...base, stored: { digest: DIGEST_1, ack: 'rejected' } })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', ...none });
  expect(decideSubmission({ ...base, stored: { digest: DIGEST_2, ack: 'accepted' } })).toEqual({ ack: null, error: 'turn_conflict', ...none });
  expect(decideSubmission({ ...base, turn_id_taken: true })).toEqual({ ack: null, error: 'turn_conflict', ...none });
  const accepted = { ...base, call: { state: 'accepted' as const, accepted_digest: DIGEST_1, late_digest: null } };
  expect(decideSubmission(accepted)).toEqual({ ack: 'duplicate', error: null, new_row: false, receipt: true });
  expect(decideSubmission({ ...accepted, submission: { turn_id: UUID_A, digest: DIGEST_2 } })).toEqual({ ack: null, error: 'result_conflict', ...none });
  const late = { ...base, call: { state: 'closed_by_server' as const, accepted_digest: null, late_digest: null } };
  expect(decideSubmission(late)).toEqual({ ack: 'late_recorded', error: null, new_row: true, receipt: true });
  expect(decideSubmission({ ...late, call: { ...late.call, late_digest: DIGEST_1 } })).toEqual({ ack: 'late_recorded', error: null, new_row: false, receipt: true });
  expect(decideSubmission({ ...late, call: { ...late.call, late_digest: DIGEST_2 } })).toEqual({ ack: null, error: 'result_conflict', ...none });
  expect(decideSubmission({ ...late, payload_valid: false })).toEqual({ ack: 'rejected', error: 'invalid_tool_result', ...none });
});

it('a case with the wrong decision fails I13', () => {
  expect(validateSubmissionCase({ ...base, stored: { digest: DIGEST_2, ack: 'accepted' } })).toEqual([
    { code: 'context_mismatch', path: '/decision/ack', rule: 'I13' },
    { code: 'context_mismatch', path: '/decision/error', rule: 'I13' },
    { code: 'context_mismatch', path: '/decision/new_row', rule: 'I13' },
    { code: 'context_mismatch', path: '/decision/receipt', rule: 'I13' },
  ]);
});
```

- [ ] **Step 2: Run it and watch it fail.** Run: `pnpm vitest run tests/contracts/negotiation.test.ts`. Expected: FAIL, because the facts have no `turn_id_taken` and the decision has no `receipt`.

- [ ] **Step 3: Implement.**

```ts
export const SubmissionDecision = obj({
  ack: AckDisposition.nullable(),
  error: z.enum(['turn_conflict', 'result_conflict', 'invalid_tool_result']).nullable(),
  new_row: z.boolean(),
  receipt: z.boolean(),
});

const SubmissionCaseShape = obj({
  submission: obj({ turn_id: Uuid, digest: Sha256 }),
  stored: obj({ digest: Sha256, ack: AckDisposition }).nullable(),
  turn_id_taken: z.boolean(),
  call: obj({ state: z.enum(['pending', 'accepted', 'closed_by_server']), accepted_digest: Sha256.nullable(), late_digest: Sha256.nullable() }),
  payload_valid: z.boolean(),
  decision: SubmissionDecision,
});

export function decideSubmission(facts: SubmissionFacts): SubmissionDecision {
  const none = { new_row: false, receipt: false };
  const stored = facts.stored;
  if (stored !== null) {
    if (stored.digest !== facts.submission.digest) return { ack: null, error: 'turn_conflict', ...none };
    const ack = stored.ack === 'accepted' ? 'duplicate' : stored.ack;
    return { ack, error: ack === 'rejected' ? 'invalid_tool_result' : null, ...none };
  }
  if (facts.turn_id_taken) return { ack: null, error: 'turn_conflict', ...none };
  const call = facts.call;
  switch (call.state) {
    case 'pending':
      return facts.payload_valid
        ? { ack: 'accepted', error: null, new_row: true, receipt: true }
        : { ack: 'rejected', error: 'invalid_tool_result', new_row: true, receipt: true };
    case 'accepted':
      return call.accepted_digest === facts.submission.digest
        ? { ack: 'duplicate', error: null, new_row: false, receipt: true }
        : { ack: null, error: 'result_conflict', ...none };
    case 'closed_by_server':
      if (!facts.payload_valid) return { ack: 'rejected', error: 'invalid_tool_result', ...none };
      if (call.late_digest === null) return { ack: 'late_recorded', error: null, new_row: true, receipt: true };
      return call.late_digest === facts.submission.digest
        ? { ack: 'late_recorded', error: null, new_row: false, receipt: true }
        : { ack: null, error: 'result_conflict', ...none };
  }
}
```

- [ ] **Step 4: Update the fixtures.** In the fixture script, replace `late_note` with `late_digest`, add `turn_id_taken: false` to the base case, add `receipt` to every decision, and add these cases: `neg-sub-duplicate-other-id` (receipt true), `neg-sub-second-late-same` (late digest equal, receipt true), `neg-sub-second-late-different` (`result_conflict`), `neg-sub-turn-id-taken` (`turn_conflict`), and the negative `neg-sub-missing-receipt` (a dedup decision with `receipt: false`, error `/decision/receipt`, rule `I13`). Run the script with `--write`.

- [ ] **Step 5: Run the contract tests.** Run: `pnpm vitest run tests/contracts`. Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "fix(contracts): I13 records receipts and late-note digests"`

### Task 2: Server outcomes for executor_unavailable and human calls (A2, A3)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`validateServerToolResult`)
- Modify: `tests/contracts/browser.test.ts` (the `server outcomes` block)
- Modify: `src/contracts/examples/browser-results.json` (through the fixture script)

**Interfaces:**
- Produces: `validateServerToolResult(call, result)` keeps its signature. New rules: (1) under `executor_unavailable`, every action result is `outcome_unknown`/`no_response`, or every one is `not_run`/`not_sent`. (2) The fixed unknown note applies only when `getCapabilityContract(call.name)?.role === 'device'`.

- [ ] **Step 1: Write the failing tests.**

```ts
it('executor_unavailable reports no_response for an issued call and not_sent for an unsent call', () => {
  const notSent = CALL_A.actions.map((action, index) => ({ index, type: action.type, ref: (action as { ref: number }).ref, status: 'not_run', reason: 'not_sent' }));
  const note = 'The phone was not available.';
  expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('no_response'), note }) as never)).toEqual([]);
  expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: notSent, note }) as never)).toEqual([]);
  expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: unknown('deadline'), note }) as never))
    .toContainEqual({ code: 'context_mismatch', path: '/results/0/reason', rule: 'I04' });
  const mixed = [unknown('no_response')[0], ...notSent.slice(1)];
  expect(validateServerToolResult({ name: 'browser_step', input: CALL_A }, server('executor_unavailable', { results: mixed, note }) as never))
    .toContainEqual({ code: 'context_mismatch', path: '/results/1/status', rule: 'I04' });
});

it('the fixed unknown note binds device calls only', () => {
  const answer = { title: 'Pick one', questions: [{ question_text: 'Goal?', options: ['Sleep', 'Energy'] }] };
  expect(validateServerToolResult({ name: 'show_multiple_choice_questions', input: answer }, server('no_response', { note: 'No answer arrived before the deadline.' }) as never)).toEqual([]);
  expect(validateServerToolResult({ name: 'confirm_listing', input: {} }, server('no_response', { note: 'No answer arrived before the deadline.' }) as never))
    .toContainEqual({ code: 'context_mismatch', path: '/note', rule: 'I04' });
});
```

`CALL_A` has three click actions (`tests/contracts/samples.ts`). The MCQ input follows `MultipleChoiceQuestionsInput`. The check does not parse it.

- [ ] **Step 2: Run them and watch them fail.** Run: `pnpm vitest run tests/contracts/browser.test.ts`. Expected: FAIL on the `deadline` case, the `mixed` case and the MCQ note case.

- [ ] **Step 3: Implement.** In `validateServerToolResult`:

```ts
const role = getCapabilityContract(call.name)?.role;
// inside the per-action loop, replace the executor_unavailable line:
if (result.cause === 'executor_unavailable') {
  const first = results[0];
  const sentKind = first !== undefined && first.status === 'outcome_unknown';
  if (sentKind && !(unknown && actionResult.reason === 'no_response')) mismatch(['results', i, unknown ? 'reason' : 'status']);
  if (!sentKind && !notSent) mismatch(['results', i, 'status']);
}
// the note check:
if (UNKNOWN_CAUSES.has(result.cause) && role === 'device') { /* the existing fixed-note check */ }
```

- [ ] **Step 4: Update the fixtures.** Add `res-server-unavailable-unsent` (pass), `res-server-unavailable-wrong-reason` (fail, `/results/0/reason`, `I04`), and `res-server-human-expiry-note` (pass, an MCQ call with its own note) through the fixture script. If a fixture for this schema needs the call, use the existing context field `tool_name` with `call_input`.

- [ ] **Step 5: Run the contract tests.** Run: `pnpm vitest run tests/contracts`. Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "fix(contracts): executor_unavailable and human outcomes follow node 07"`

### Task 3: The MCQ ACK on direct v1 sockets (A4)

**Files:**
- Modify: `src/contracts/agent-contracts.ts` (`ChatServerFrame`)
- Modify: `tests/contracts/chat-v1.test.ts`
- Modify: `src/contracts/examples/chat-v1.json` (through the fixture script)

**Interfaces:**
- Produces: `ChatServerFrame` accepts `ToolResultAck`. `AgentServerFrame` does not change.

- [ ] **Step 1: Write the failing test.**

```ts
it('a direct v1 socket may receive the durable ACK of an MCQ answer', () => {
  const ack = { type: 'tool_result_ack', turn_id: UUID_A, tool_use_id: 'tu_4_0', disposition: 'accepted', result_seq: 5 };
  expect(parseContract('ChatServerFrame', ack).ok).toBe(true);
  const rejected = parseContract('ChatServerFrame', { ...ack, disposition: 'rejected', result_seq: null });
  expect(rejected.ok).toBe(false);
});
```

- [ ] **Step 2: Run it and watch it fail.** Run: `pnpm vitest run tests/contracts/chat-v1.test.ts`. Expected: FAIL on the first `expect`.

- [ ] **Step 3: Implement.** Move the `AckDisposition` and `ToolResultAck` declarations above `ChatServerFrame`, then add `ToolResultAck` to the `ChatServerFrame` member list. If `z.discriminatedUnion` refuses the refined object, change `ChatServerFrame` to `z.union` and keep the member order.

- [ ] **Step 4: Update the fixtures.** Add `v1-server-tool-result-ack` (pass) and `v1-server-tool-result-ack-no-code` (fail) through the fixture script.

- [ ] **Step 5: Run the contract tests.** Run: `pnpm vitest run tests/contracts`. Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "feat(contracts): direct v1 sockets may carry the MCQ result ACK"`

### Task 4: Release 3 and the mirrors

**Files:**
- Generated: `src/contracts/agent-contracts.schema.json`, `src/contracts/contracts.lock.json`
- Modify: `docs/superpowers/plans/2026-10-04-node-06-shared-contracts-record.md` (the releases table and a short amendments section)
- kyaloon-app worktree `.worktrees/abhay/node-06-agent-contracts-mirror`: `src/agent/contracts/**`, `.github/workflows/agent-contracts.yml`
- RealDose worktree `.worktrees/abhay/node-06-agent-contracts-mirror`: `packages/shared/src/agent-contracts/**`, `.github/workflows/agent-contracts.yml`

- [ ] **Step 1: Run the full gate.** Run: `pnpm typecheck && pnpm vitest run tests/contracts`. Expected: PASS.
- [ ] **Step 2: Generate the release.** Run: `pnpm contracts:generate -- --source-commit "$(git rev-parse HEAD)"`, then `pnpm contracts:check`. Expected: C1 ok, C3 ok.
- [ ] **Step 3: Commit the release.** `git commit -m "build(contracts): release agent-contracts@1 sha256:<first 8 hex>"`. Record the release commit SHA.
- [ ] **Step 4: Sync the mirrors.** Run: `pnpm contracts:sync -- --source-ref <release sha> --app <app worktree> --realdose <RealDose worktree> --write`, then the same command with `--check`. Expected: both in sync.
- [ ] **Step 5: Pin the release.** Set `AGENT_CONTRACTS_RELEASE` to the release SHA in both consumer workflows.
- [ ] **Step 6: Run the consumer gates.** kyaloon-app: `npm run typecheck && npm test`. RealDose `packages/shared`: `npm run typecheck && npm run build && npx vitest run`. Expected: PASS. The fixture counts in the consumer tests grow by the new fixtures.
- [ ] **Step 7: Commit each mirror.** `git commit -m "Sync the agent-contracts mirror to release <short sha>"` in each consumer worktree.
- [ ] **Step 8: Update the record.** Add release 3 to the releases table, mark release 2 as replaced before any merge, and list A1 to A4. Commit on the kyaloonAI branch.
