// The three answer-engine tools in the chat loop (RealDose design 2026-10-21-find-products-mvp,
// `mvp.wiring`): get_category_context, find_products and publish_answer. Each runs in the Worker.
//
// runAnswerTool does the reads outside any transaction: the catalog, and the stored find of a
// publish. Its writes come back as one AnswerCommit, and applyAnswerCommit makes them in the
// transaction that closes the call: the stored find, the publish state of a find, and the answer
// card with its ledger row. So a run that loses its lease before the close writes nothing.

import { canonicalJson, utf8ByteLength, type JsonValue } from '../agent-contracts';
import {
  cutAtWord, FindId, gateAnswer, gateFallback, parsePublishAnswerArgs, SHORT_EVIDENCE_TEXT, withBlocks, type AnswerCard, type ArgError, type Gated,
  type GateResult, type GateRule,
} from '../answer';
import { runCategoryContext } from '../catalog/category_context';
import type { CatalogDb } from '../catalog/db';
import { findProducts, type FindProductsOutput } from '../catalog/find_products';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { FindStore, parseStorableFind, type FindState, type StorableFind } from '../database/find-store';
import { ToolCallError, friendlyToolError } from '../realdose_api/client';
import type { ToolUseBlock } from '../wire/frames';
import { closeCall } from './closure';
import { sha256Tagged } from './hashing';
import { mintToolUseId } from './ids';
import { logEvent } from './log';
import { withCatalogDb } from './server_tools';
import { ANSWER_ROUTABLE, answerToolsOn, type ToolRoutes } from './tool_routes';
import { MAX_PATHS } from './validate-call';

export const ANSWER_TOOL_NAMES: ReadonlySet<string> = new Set(ANSWER_ROUTABLE);

export function isAnswerTool(name: string): boolean {
  return ANSWER_TOOL_NAMES.has(name);
}

/** At this count of refused answers in a row to one find, publish_answer publishes the fallback card instead (`mvp.publish_answer`, refusals). */
export const MAX_REFUSALS = 2;

/** The publish state of a find, as the tool read it, and its new value. */
type StateChange = { find_id: string; from: FindState; to: FindState };

/** The writes of one answer tool call. They land in the transaction that closes the call. */
export interface AnswerCommit {
  /** find_products: store this result under its find id. */
  find?: StorableFind;
  /** publish_answer: the new publish state of the find, set by compare-and-set. */
  state?: StateChange;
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
    case 'get_category_context': {
      const out = await withCatalogDb(block.name, deps, (db) => runCategoryContext(db, block.input));
      return { result: 'errors' in out ? errorsResult(out.errors) : out };
    }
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

// ── The errors that go back to the model ──

/** The most UTF-16 code units of one error text. */
const MAX_ERROR_UNITS = 300;
/** The most UTF-8 bytes of the errors of one tool result. */
const MAX_ERROR_BYTES = 4096;

/**
 * The first errors of a refused input (`verify.error_list_unbounded`). The three tools parse their
 * own input, and a malformed input of 32 KiB can give tens of thousands of zod issues. So a result
 * gives at most MAX_PATHS errors, as the call check of the loop does, each text cut to 300 code units,
 * all within 4 KiB. It counts the errors that it leaves out.
 */
function firstErrors<T>(all: readonly T[], cut: (error: T) => T): { kept: T[]; more: number } {
  const kept: T[] = [];
  let bytes = 0;
  for (const error of all) {
    if (kept.length === MAX_PATHS) break;
    const short = cut(error);
    bytes += utf8ByteLength(JSON.stringify(short));
    if (bytes > MAX_ERROR_BYTES) break;
    kept.push(short);
  }
  return { kept, more: all.length - kept.length };
}

function errorsResult(errors: readonly ArgError[]): object {
  const { kept, more } = firstErrors(errors, (error) => ({ path: cutAtWord(error.path, MAX_ERROR_UNITS), message: cutAtWord(error.message, MAX_ERROR_UNITS) }));
  return { errors: kept, ...(more === 0 ? {} : { more_errors: more }) };
}

// ── find_products ──

const UNSTORABLE_FIND = 'The result of this search could not be stored, so no answer can use it. Search again, or answer the shopper in text.';

/**
 * The model result and the writes of find_products. A result that the store cannot read back fails
 * here, at the find, with a tool error. So it is never stored, and no publish meets it later.
 */
export function findOutput(out: FindProductsOutput): AnswerToolOutput {
  if (!out.ok) return { result: errorsResult(out.errors) };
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
const NO_NEW_CARD_NOTE = 'Fix each failure, then call publish_answer again with the same find_id. After one more refusal, no new card shows.';
const FALLBACK_NOTE = {
  card_refused: 'The answer did not fit the limits of a card. The card shows the top cards with their facts and no verdicts.',
  second_refusal: 'The answer was refused twice. The card shows the top cards with their facts and no verdicts.',
} as const;
const FALLBACK_SHOWN_NOTE = 'The fallback card of this find_id is already published. Fix each failure and call publish_answer again, or answer the shopper in text.';
const TOO_LARGE_SHOWN_NOTE = 'The answer did not fit the limits of a card, and the fallback card of this find_id is already published. '
  + 'Publish a shorter answer, or answer the shopper in text.';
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
 * The gate, the publish state and the fallback (`mvp.publish_answer`). A pass publishes its card and
 * sets the count of refusals of its find to 0. A refusal of an answer to a stored find adds 1 to the
 * count and returns its first failures, each with its fix. The second refusal in a row publishes the
 * fallback card instead. The fallback card of a find goes out once, whatever its cause: a later call
 * that would send it again gets a note (`verify.fallback_twice`). A refusal that names no stored find
 * counts nothing. Each call logs one publish_answer event with counts and fixed codes only.
 */
async function publishAnswer(input: unknown, finds: FindStore): Promise<AnswerToolOutput> {
  const parsed = parsePublishAnswerArgs(input);
  const findId = parsed.ok ? parsed.value.find_id : findIdIn(input);
  const stored = findId === null ? undefined : finds.get(findId);
  const gated: GateResult | { ok: false; failures: PublishFailure[] } = parsed.ok
    ? gateAnswer({ args: parsed.value, storedInThisChat: (id) => (id === findId ? stored?.result : undefined) })
    : { ok: false, failures: parsed.errors.map(inputFailure) };
  if (findId === null || stored === undefined) {
    // The gate passes only with a stored find, so this is a refusal.
    return gated.ok ? published(gated, null, {}) : refused(gated.failures, { reason: 'no_stored_find' });
  }
  const from: FindState = { refusals: stored.refusals, fallback_sent: stored.fallback_sent };
  const change = (to: FindState): AnswerCommit =>
    (to.refusals === from.refusals && to.fallback_sent === from.fallback_sent ? {} : { state: { find_id: findId, from, to } });
  if (gated.ok && !gated.fallback) return published(gated, null, change({ refusals: 0, fallback_sent: from.fallback_sent }));
  if (gated.ok) {
    if (from.fallback_sent) {
      return refused([], { commit: change({ refusals: 0, fallback_sent: true }), note: TOO_LARGE_SHOWN_NOTE, outcome: 'no_card', reason: 'fallback_sent' });
    }
    return published(gated, 'card_refused', change({ refusals: 0, fallback_sent: true }));
  }
  const refusals = from.refusals + 1;
  if (refusals < MAX_REFUSALS) {
    // The note promises the fallback card only when one more refusal publishes it (`verify.refused_note_after_fallback`).
    const fallbackNext = !from.fallback_sent && gateFallback(stored.result) !== null;
    return refused(gated.failures, { commit: change({ refusals, fallback_sent: from.fallback_sent }), note: fallbackNext ? REFUSED_NOTE : NO_NEW_CARD_NOTE });
  }
  if (from.fallback_sent) {
    return refused(gated.failures, { commit: change({ refusals, fallback_sent: true }), note: FALLBACK_SHOWN_NOTE, reason: 'fallback_sent' });
  }
  const fallback = gateFallback(stored.result);
  if (fallback === null) {
    return refused(gated.failures, { commit: change({ refusals, fallback_sent: false }), note: NO_CARD_NOTE, outcome: 'no_card', reason: 'no_fallback' });
  }
  return published(fallback, 'second_refusal', change({ refusals, fallback_sent: true }));
}

async function published(gated: Gated, reason: keyof typeof FALLBACK_NOTE | null, commit: AnswerCommit): Promise<AnswerToolOutput> {
  const card = withBlocks(gated.answer, new Map());
  const digest = await sha256Tagged(canonicalJson({ name: 'render_answer_card', input: card as JsonValue }));
  const trimmed = Object.values(gated.trimmed).reduce((sum, count) => sum + count, 0);
  logEvent('publish_answer', { outcome: card.outcome, count: card.items.length, failures: 0, refusals: commit.state?.to.refusals ?? null, trimmed, reason });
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

type Refusal = { commit?: AnswerCommit; note?: string; outcome?: 'refused' | 'no_card'; reason?: 'no_stored_find' | 'fallback_sent' | 'no_fallback' };

/** A call with no card: the first failures, each cut, the count of the others, the new count and a note. */
function refused(failures: readonly PublishFailure[], { commit = {}, note, outcome = 'refused', reason }: Refusal): AnswerToolOutput {
  const count = commit.state?.to.refusals;
  logEvent('publish_answer', { outcome, count: 0, failures: failures.length, refusals: count ?? null, reason: reason ?? null });
  const { kept, more } = firstErrors(failures, (failure) => ({ ...failure, detail: cutAtWord(failure.detail, MAX_ERROR_UNITS) }));
  return {
    result: {
      published: false,
      ...(count === undefined ? {} : { refusals: count }),
      ...(failures.length === 0 ? {} : { failures: kept }),
      ...(more === 0 ? {} : { more_failures: more }),
      ...(note === undefined ? {} : { note }),
    },
    ...(commit.state === undefined ? {} : { commit }),
  };
}

// ── The writes ──

/**
 * The writes of an answer tool call. Call it inside the transaction that closes the call. It returns
 * the card to deliver: one render_answer_card tool use with its ledger row, closed as ack_only. It
 * returns 'moved' when the publish state of the find is not the state that the tool read, and writes nothing.
 */
export function applyAnswerCommit(commit: AnswerCommit, at: { storage: DurableObjectStorage; run_id: string; seq: number; now: number }): ToolUseBlock[] | 'moved' {
  const finds = new FindStore(at.storage);
  if (commit.state !== undefined && !finds.setState(commit.state.find_id, commit.state.from, commit.state.to)) return 'moved';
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
