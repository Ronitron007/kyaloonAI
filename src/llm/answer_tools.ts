// The three answer-engine tools in the chat loop (RealDose design 2026-10-21-find-products-mvp,
// `mvp.wiring`): get_category_context, find_products and publish_answer. Each runs in the Worker.
//
// runAnswerTool does the reads outside any transaction: the catalog, and the stored find of a
// publish. Its writes come back as one AnswerCommit, and applyAnswerCommit makes them in the
// transaction that closes the call: the stored find, the refusal count, and the answer card with its
// ledger row. So a run that loses its lease before the close writes nothing.

import { canonicalJson, type JsonValue } from '../agent-contracts';
import {
  FindId, gateAnswer, gateFallback, parsePublishAnswerArgs, withBlocks, type AnswerCard, type ArgError, type FindResult, type Gated, type GateResult,
  type GateRule,
} from '../answer';
import { runCategoryContext } from '../catalog/category_context';
import type { CatalogDb } from '../catalog/db';
import { findProducts } from '../catalog/find_products';
import { CallLedger } from '../database/call-ledger';
import { ChatStore } from '../database/chat-store';
import { FindStore, type StoredFind } from '../database/find-store';
import { ToolCallError, friendlyToolError } from '../realdose_api/client';
import type { ToolUseBlock } from '../wire/frames';
import { closeCall } from './closure';
import { sha256Tagged } from './hashing';
import { mintToolUseId } from './ids';
import { logEvent } from './log';
import { withCatalogDb } from './server_tools';
import type { ToolRoutes } from './tool_routes';

export const ANSWER_TOOL_NAMES: ReadonlySet<string> = new Set(['get_category_context', 'find_products', 'publish_answer']);

export function isAnswerTool(name: string): boolean {
  return ANSWER_TOOL_NAMES.has(name);
}

/** At this count of refused answers to one find, publish_answer publishes the fallback card instead (`mvp.publish_answer`, refusals). */
export const MAX_REFUSALS = 2;

/** The writes of one answer tool call. They land in the transaction that closes the call. */
export interface AnswerCommit {
  /** find_products: store this result under its find id. */
  find?: FindResult;
  /** publish_answer: the refusal count of the find, as read before the call, and its new value. */
  refusals?: { find_id: string; from: number; to: number };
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
  if (deps.routes[block.name] !== 'worker') throw new ToolCallError('disabled', friendlyToolError(block.name), `${block.name} is not routed to the worker`);
  switch (block.name) {
    case 'get_category_context':
      return { result: await withCatalogDb(block.name, deps, (db) => runCategoryContext(db, block.input)) };
    case 'find_products': {
      // The find id is the tool_use_id of the call (`mvp.wiring`, the store).
      const findId = FindId.parse(block.id);
      const out = await withCatalogDb(block.name, deps, (db) => findProducts(db, block.input, { findId }));
      return out.ok ? { result: out.result, commit: { find: out.stored } } : { result: { errors: out.errors } };
    }
    case 'publish_answer':
      return publishAnswer(block.input, new FindStore(deps.storage));
    default:
      throw new Error(`unknown answer tool: ${block.name}`);
  }
}

// ── publish_answer ──

type PublishFailure = { rule: GateRule | 'input'; detail: string };

const REFUSED_NOTE = 'Fix each failure, then call publish_answer again with the same find_id. '
  + 'After one more refusal, the card shows the top cards with their facts and no verdicts.';
const FALLBACK_NOTE = {
  card_refused: 'The answer did not fit the limits of a card. The card shows the top cards with their facts and no verdicts.',
  second_refusal: 'The answer was refused twice. The card shows the top cards with their facts and no verdicts.',
} as const;
const NO_CARD_NOTE = 'No card can show this result. Answer the shopper in text.';

const inputFailure = (error: ArgError): PublishFailure => ({ rule: 'input', detail: `${error.path === '' ? 'The input' : error.path}: ${error.message}` });

/** The find id of an input that does not parse, when it names one. */
function findIdIn(input: unknown): string | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const parsed = FindId.safeParse((input as Record<string, unknown>)['find_id']);
  return parsed.success ? parsed.data : null;
}

/**
 * The gate, the refusal count and the fallback (`mvp.publish_answer`). A pass publishes its card. A
 * refusal of an answer to a stored find adds 1 to its count and returns each failure with its fix.
 * The second refusal publishes the fallback card instead. A refusal that names no stored find counts
 * nothing. Each call logs one publish_answer event with counts and fixed codes only.
 */
async function publishAnswer(input: unknown, finds: FindStore): Promise<AnswerToolOutput> {
  const parsed = parsePublishAnswerArgs(input);
  const findId = parsed.ok ? parsed.value.find_id : findIdIn(input);
  const stored: StoredFind | undefined = findId === null ? undefined : finds.get(findId);
  const gated: GateResult | { ok: false; failures: PublishFailure[] } = parsed.ok
    ? gateAnswer({ args: parsed.value, storedInThisChat: (id) => (id === findId ? stored?.result : undefined) })
    : { ok: false, failures: parsed.errors.map(inputFailure) };
  if (gated.ok) return published(gated, gated.fallback ? 'card_refused' : null, {});
  if (findId === null || stored === undefined) return refused(gated.failures, null);
  const refusals = { find_id: findId, from: stored.refusals, to: stored.refusals + 1 };
  if (refusals.to < MAX_REFUSALS) return refused(gated.failures, refusals);
  const fallback = gateFallback(stored.result);
  if (fallback === null) {
    logEvent('publish_answer', { outcome: 'no_card', count: 0, failures: gated.failures.length, refusals: refusals.to, reason: 'second_refusal' });
    return { result: { published: false, refusals: refusals.to, failures: gated.failures, note: NO_CARD_NOTE }, commit: { refusals } };
  }
  return published(fallback, 'second_refusal', { refusals });
}

async function published(gated: Gated, reason: keyof typeof FALLBACK_NOTE | null, commit: AnswerCommit): Promise<AnswerToolOutput> {
  const card = withBlocks(gated.answer, new Map());
  const digest = await sha256Tagged(canonicalJson({ name: 'render_answer_card', input: card as JsonValue }));
  logEvent('publish_answer', { outcome: card.outcome, count: card.items.length, failures: 0, refusals: commit.refusals?.to ?? null, trimmed: gated.trimmed, reason });
  return {
    result: {
      published: true,
      outcome: card.outcome,
      items: card.items.length,
      ...(reason === null ? {} : { fallback: true, note: FALLBACK_NOTE[reason] }),
    },
    commit: { ...commit, card: { input: card, digest } },
  };
}

function refused(failures: readonly PublishFailure[], refusals: NonNullable<AnswerCommit['refusals']> | null): AnswerToolOutput {
  logEvent('publish_answer', { outcome: 'refused', count: 0, failures: failures.length, refusals: refusals?.to ?? null, reason: refusals === null ? 'no_stored_find' : null });
  if (refusals === null) return { result: { published: false, failures } };
  return { result: { published: false, refusals: refusals.to, failures, note: REFUSED_NOTE }, commit: { refusals } };
}

// ── The writes ──

/**
 * The writes of an answer tool call. Call it inside the transaction that closes the call. It returns
 * the card to deliver: one render_answer_card tool use with its ledger row, closed as ack_only, so
 * the replay to the model holds a result for it. It returns 'moved' when the refusal count is not
 * the count that the tool read, and writes nothing.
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
