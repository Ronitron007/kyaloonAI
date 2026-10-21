// The three answer-engine tools in the chat loop (RealDose design 2026-10-21-find-products-mvp,
// `mvp.wiring`): get_category_context, find_products and publish_answer. Each runs in the Worker.
//
// runAnswerTool does the reads outside any transaction: the catalog, and the stored find of a
// publish. Its writes come back as one AnswerCommit, and applyAnswerCommit makes them in the
// transaction that closes the call: the stored find, the refusal count, and the answer card with its
// ledger row. So a run that loses its lease before the close writes nothing.

import { canonicalJson, type JsonValue } from '../agent-contracts';
import {
  FindId, gateAnswer, gateFallback, parsePublishAnswerArgs, SHORT_EVIDENCE_TEXT, withBlocks, type AnswerCard, type ArgError, type Gated, type GateResult,
  type GateRule,
} from '../answer';
import { runCategoryContext } from '../catalog/category_context';
import type { CatalogDb } from '../catalog/db';
import { findProducts, type FindProductsOutput } from '../catalog/find_products';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { FindStore, parseStorableFind, type StorableFind, type StoredFind } from '../database/find-store';
import { ToolCallError, friendlyToolError } from '../realdose_api/client';
import type { ToolUseBlock } from '../wire/frames';
import { closeCall } from './closure';
import { sha256Tagged } from './hashing';
import { mintToolUseId } from './ids';
import { logEvent } from './log';
import { withCatalogDb } from './server_tools';
import { ANSWER_ROUTABLE, answerToolsOn, type ToolRoutes } from './tool_routes';

export const ANSWER_TOOL_NAMES: ReadonlySet<string> = new Set(ANSWER_ROUTABLE);

export function isAnswerTool(name: string): boolean {
  return ANSWER_TOOL_NAMES.has(name);
}

/** At this count of refused answers in a row to one find, publish_answer publishes the fallback card instead (`mvp.publish_answer`, refusals). */
export const MAX_REFUSALS = 2;

type Refusals = { find_id: string; from: number; to: number };

/** The writes of one answer tool call. They land in the transaction that closes the call. */
export interface AnswerCommit {
  /** find_products: store this result under its find id. */
  find?: StorableFind;
  /** publish_answer: the refusal count of the find, as read before the call, and its new value. */
  refusals?: Refusals;
  /** publish_answer: deliver this card, which RenderAnswerCardInput takes, with the digest of its input. */
  card?: { input: AnswerCard; digest: string };
}

export interface AnswerToolDeps {
  storage: DurableObjectStorage;
  routes: ToolRoutes;
  openCatalogDb: () => CatalogDb;
}

export interface AnswerToolOutput {
  result: object;
  commit?: AnswerCommit;
}

export async function runAnswerTool(block: ToolUseBlock, deps: AnswerToolDeps): Promise<AnswerToolOutput> {
  if (!answerToolsOn(deps.routes)) throw new ToolCallError('disabled', friendlyToolError(block.name), 'the answer-engine tools are not all routed to the worker');
  switch (block.name) {
    case 'get_category_context':
      return { result: await withCatalogDb(block.name, deps, (db) => runCategoryContext(db, block.input)) };
    case 'find_products': {
      // The find id is the tool_use_id of the call (`mvp.wiring`, the store).
      const findId = FindId.parse(block.id);
      return findOutput(await withCatalogDb(block.name, deps, (db) => findProducts(db, block.input, { findId })));
    }
    case 'publish_answer':
      return publishAnswer(block.input, new FindStore(deps.storage));
    default:
      throw new Error(`unknown answer tool: ${block.name}`);
  }
}

// ── find_products ──

const UNSTORABLE_FIND = 'The result of this search could not be stored, so no answer can use it. Search again, or answer the shopper in text.';

/**
 * The model result and the writes of find_products. A result that the store cannot read back fails
 * here, at the find, with a tool error. So it is never stored, and no publish meets it later.
 */
export function findOutput(out: FindProductsOutput): AnswerToolOutput {
  if (!out.ok) return { result: { errors: out.errors } };
  const storable = parseStorableFind(out.stored);
  if (!storable.ok) {
    logEvent('find_result_unstorable', { failures: storable.issues });
    throw new ToolCallError('internal_error', UNSTORABLE_FIND, 'the find result does not parse with FindResult');
  }
  return { result: out.result, commit: { find: storable.value } };
}

// ── publish_answer ──

type PublishFailure = { rule: GateRule | 'input'; detail: string };

const REFUSED_NOTE = 'Fix each failure, then call publish_answer again with the same find_id. '
  + 'After one more refusal, the card shows the top cards with their facts and no verdicts.';
const FALLBACK_NOTE = {
  card_refused: 'The answer did not fit the limits of a card. The card shows the top cards with their facts and no verdicts.',
  second_refusal: 'The answer was refused twice. The card shows the top cards with their facts and no verdicts.',
} as const;
const FALLBACK_SHOWN_NOTE = 'The fallback card of this find_id is already published. Fix each failure and call publish_answer again, or answer the shopper in text.';
const NO_CARD_NOTE = 'No card can show this result. Answer the shopper in text.';
const TRIM_NOTE = 'To fit the size limit, the card left out the counted evidence entries, claims and notes, '
  + `and it cut the counted evidence texts to ${SHORT_EVIDENCE_TEXT} characters.`;

const inputFailure = (error: ArgError): PublishFailure => ({ rule: 'input', detail: `${error.path === '' ? 'The input' : error.path}: ${error.message}` });

/** The find id of an input that does not parse, when it names one. */
function findIdIn(input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const parsed = FindId.safeParse((input as Record<string, unknown>)['find_id']);
  return parsed.success ? parsed.data : null;
}

/**
 * The gate, the refusal count and the fallback (`mvp.publish_answer`). A pass publishes its card and
 * sets the count of its find to 0. A refusal of an answer to a stored find adds 1 to the count and
 * returns each failure with its fix. The second refusal in a row publishes the fallback card instead,
 * and a later refusal does not publish it again. A refusal that names no stored find counts nothing.
 * Each call logs one publish_answer event with counts and fixed codes only.
 */
async function publishAnswer(input: unknown, finds: FindStore): Promise<AnswerToolOutput> {
  const parsed = parsePublishAnswerArgs(input);
  const findId = parsed.ok ? parsed.value.find_id : findIdIn(input);
  const stored: StoredFind | undefined = findId === null ? undefined : finds.get(findId);
  const gated: GateResult | { ok: false; failures: PublishFailure[] } = parsed.ok
    ? gateAnswer({ args: parsed.value, storedInThisChat: (id) => (id === findId ? stored?.result : undefined) })
    : { ok: false, failures: parsed.errors.map(inputFailure) };
  if (gated.ok) {
    const reset = findId === null || stored === undefined || stored.refusals === 0 ? {} : { refusals: { find_id: findId, from: stored.refusals, to: 0 } };
    return published(gated, gated.fallback ? 'card_refused' : null, reset);
  }
  if (findId === null || stored === undefined) return refused(gated.failures, null, null);
  const refusals: Refusals = { find_id: findId, from: stored.refusals, to: stored.refusals + 1 };
  if (refusals.to < MAX_REFUSALS) return refused(gated.failures, refusals, REFUSED_NOTE);
  const fallback = gateFallback(stored.result);
  if (fallback === null) return refused(gated.failures, refusals, NO_CARD_NOTE, 'no_card');
  if (refusals.to > MAX_REFUSALS) return refused(gated.failures, refusals, FALLBACK_SHOWN_NOTE);
  return published(fallback, 'second_refusal', { refusals });
}

async function published(gated: Gated, reason: keyof typeof FALLBACK_NOTE | null, commit: AnswerCommit): Promise<AnswerToolOutput> {
  const card = withBlocks(gated.answer, new Map());
  const digest = await sha256Tagged(canonicalJson({ name: 'render_answer_card', input: card as JsonValue }));
  const trimmed = Object.values(gated.trimmed).reduce((sum, count) => sum + count, 0);
  logEvent('publish_answer', { outcome: card.outcome, count: card.items.length, failures: 0, refusals: commit.refusals?.to ?? null, trimmed, reason });
  return {
    result: {
      published: true,
      outcome: card.outcome,
      items: card.items.length,
      ...(trimmed === 0 ? {} : { trimmed: gated.trimmed, trim_note: TRIM_NOTE }),
      ...(reason === null ? {} : { fallback: true, note: FALLBACK_NOTE[reason] }),
    },
    commit: { ...commit, card: { input: card, digest } },
  };
}

function refused(failures: readonly PublishFailure[], refusals: Refusals | null, note: string | null, outcome: 'refused' | 'no_card' = 'refused'): AnswerToolOutput {
  logEvent('publish_answer', { outcome, count: 0, failures: failures.length, refusals: refusals?.to ?? null, reason: refusals === null ? 'no_stored_find' : null });
  return {
    result: { published: false, ...(refusals === null ? {} : { refusals: refusals.to }), failures, ...(note === null ? {} : { note }) },
    ...(refusals === null ? {} : { commit: { refusals } }),
  };
}

// ── The writes ──

/**
 * The writes of an answer tool call. Call it inside the transaction that closes the call. It returns
 * the card to deliver: one render_answer_card tool use with its ledger row, closed as ack_only. It
 * returns 'moved' when the refusal count is not the count that the tool read, and writes nothing.
 */
export function applyAnswerCommit(commit: AnswerCommit, at: { storage: DurableObjectStorage; run_id: string; seq: number; now: number }): ToolUseBlock[] | 'moved' {
  const finds = new FindStore(at.storage);
  if (commit.refusals !== undefined && !finds.setRefusals(commit.refusals.find_id, commit.refusals.from, commit.refusals.to)) return 'moved';
  if (commit.find !== undefined) finds.insert(commit.find, at.now);
  if (commit.card === undefined) return [];
  const ledger = new CallLedger(at.storage);
  const tool_index = ledger.nextToolIndex(at.seq);
  const block: ToolUseBlock = { type: 'tool_use', id: mintToolUseId(at.seq, tool_index), name: 'render_answer_card', input: commit.card.input };
  ledger.insertCalls([{
    tool_use_id: block.id, run_id: at.run_id, assistant_seq: at.seq, tool_index, tool_name: block.name, capability_kind: 'display', continuation: 'ack_only',
    input_digest: commit.card.digest, input_valid: true, contracts_hash: null, task_id: null, executor_id: null, grant_ref: null, guard_verdict: null,
  }], at.now);
  closeCall(new ChatStore(at.storage), ledger, { tool_use_id: block.id, outcome: { kind: 'ack_only' }, result_turn_id: null, continuation: { kind: 'none' }, now: at.now });
  return [block];
}
