// KYA-75 — pure functions only. No this, no DO storage, no I/O.
// See spec §4 for the full design.

import type { MentionItem, MentionsBlock } from '../agent-contracts';
import type { Message } from '../database/schemas/chat';
import type { ContentBlock, ToolUseBlock } from '../wire/frames';
import { buildStateBlock } from './state_block';
import type { ToolSpec } from './tool_specs';
import type { CapabilityKind, OutcomeKind } from '../database/call-ledger';
import { isServerToolResultJson, renderSyntheticForModel } from './server-outcomes';
import { isDisplayEffectTool } from './tool_specs';
import { getCapabilityContract } from '../agent-contracts';
import { COMPACT_EVERY, compactionPlan, type DeviceResult } from '../buying/compaction';
import { startNote } from '../buying/prompt';

export type { ContentBlock, ToolUseBlock };

// --- OpenAI shape (Workers AI Kimi K2.6) ---

export type OpenAITextPart = { type: 'text'; text: string };

export type OpenAIToolCall = {
  id: string;
  type: 'function';
  index?: number;
  function: { name: string; arguments: string };
};

export type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAITextPart[] }
  | {
      role: 'assistant';
      content: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAIToolCall[];
    }
  | { role: 'tool'; content: string; tool_call_id: string };

export type OpenAITool = {
  type: 'function';
  function: { name: string; description: string; parameters: object };
};

// --- Translator API ---


type TextBlock = Extract<ContentBlock, { type: 'text' }>;
type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>;
/** A direct user row also stores the app's mentions block (spec 1 section 10). */
type StoredBlock = ContentBlock | MentionsBlock;

function isTextBlock(block: StoredBlock): block is TextBlock {
  return block.type === 'text';
}

export function toOpenAITools(specs: ToolSpec[]): OpenAITool[] {
  return specs.map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema,
    },
  }));
}

/**
 * Flattens tool_result content blocks into a single OpenAI role:'tool' content string.
 * Per spec §4.4 (L7): text -> text, else JSON.stringify(block), joined by '\n'.
 */
export function stringifyToolResultContent(content: ContentBlock[]): string {
  return content
    .map((block) => (block.type === 'text' ? block.text : JSON.stringify(block)))
    .join('\n');
}

export interface CallSummary {
  tool_use_id: string;
  run_id: string;
  assistant_seq: number;
  tool_name: string;
  capability_kind: CapabilityKind;
  outcome_kind: OutcomeKind | null;
  task_id: string | null;
}

export interface ToOpenAIInput {
  history: Message[];
  /** The ledger. A row from before migration 6 has no entry. */
  calls?: readonly CallSummary[];
  systemPrompt: string;
  state: Record<string, unknown>;
  profile: Record<string, unknown>;
  /** The surface offers start_purchase_task, so a final lookup result can end with its start note. */
  startOffered?: boolean;
}

/** Spec 5.3: a provider-only acknowledgement of a display call. It is never a phone result. */
export const DISPLAY_ACK = '{"displayed":true}';
/** A call from an old failed batch with no saved outcome. The provider history still needs one. */
export const MISSING_RESULT = 'No result was saved for this call.';

export function providerCallId(name: string, position: number): string {
  return `functions.${name}:${position}`;
}

type NoteBlock = Extract<ContentBlock, { type: 'note' }>;

function isNoteBlock(block: StoredBlock): block is NoteBlock {
  return block.type === 'note';
}

function parseBlocks(contentJson: string): StoredBlock[] {
  const parsed: unknown = JSON.parse(contentJson);
  return Array.isArray(parsed) ? (parsed as StoredBlock[]) : [];
}

/** The app's @ picks carry exact catalog ids, so tools need no lookup by label. */
function renderMentions(items: MentionItem[]): OpenAITextPart {
  return { type: 'text', text: `<mentions>\n${JSON.stringify(items.map(({ type, id, label }) => ({ type, id, label })))}\n</mentions>` };
}

function renderResult(result: ToolResultBlock, toolName: string): string {
  return result.content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'json') return isServerToolResultJson(block.json) ? renderSyntheticForModel(block.json, toolName) : JSON.stringify(block.json);
      return JSON.stringify(block);
    })
    .join('\n');
}

function jsonPayload(result: ToolResultBlock): unknown {
  return result.content.find((part) => part.type === 'json')?.json ?? null;
}

function missingOutcome(use: ToolUseBlock, summary: CallSummary | undefined): string {
  const display = summary !== undefined ? summary.outcome_kind === 'ack_only' : isDisplayEffectTool(use.name);
  return display ? DISPLAY_ACK : MISSING_RESULT;
}

/**
 * A card that publish_answer delivered (`mvp.wiring`, the delivery): a render_answer_card with no
 * result. The model never calls it. The model keeps its own publish_answer call and result, so the
 * card and its ACK stay out of the provider history. A card can hold 32 KiB. The app history keeps it.
 */
function isDeliveredCard(block: ContentBlock, hasResult: boolean): boolean {
  return block.type === 'tool_use' && block.name === 'render_answer_card' && !hasResult;
}

export function toOpenAI(input: ToOpenAIInput): OpenAIMessage[] {
  const rows = input.history.map((row) => ({ seq: row.seq, role: row.role, blocks: parseBlocks(row.content_json) }));
  const calls = input.calls ?? [];
  // Old rows can repeat a provider ID, so the saved row and the ID together find the ledger row.
  const ledger = new Map(calls.map((call) => [`${call.assistant_seq}:${call.tool_use_id}`, call]));
  const callOf = (seq: number, use: ToolUseBlock): CallSummary | undefined => ledger.get(`${seq}:${use.id}`);
  // A task has one driving run. Only its wait call carries the pin, so a dropped or invalid call of the run takes the task from it.
  const taskOfRun = new Map(calls.flatMap((call) => (call.task_id === null ? [] : [[call.run_id, call.task_id] as const])));

  // Attach each result to the latest earlier call with its ID that has no result yet.
  // Old rows can repeat a provider ID, so the position decides, not the ID alone.
  const unmatched = new Map<string, string[]>();
  const results = new Map<string, ToolResultBlock>();
  rows.forEach(({ role, blocks }, r) => {
    blocks.forEach((block, b) => {
      if (role === 'assistant' && block.type === 'tool_use') {
        const keys = unmatched.get(block.id) ?? [];
        keys.push(`${r}:${b}`);
        unmatched.set(block.id, keys);
      } else if (block.type === 'tool_result') {
        const key = unmatched.get(block.tool_use_id)?.pop();
        if (key !== undefined) results.set(key, block);
      }
    });
  });

  const device: DeviceResult[] = [];
  rows.forEach(({ seq, role, blocks }, r) => {
    if (role !== 'assistant') return;
    blocks.forEach((block, b) => {
      const result = results.get(`${r}:${b}`);
      if (block.type !== 'tool_use' || result === undefined || getCapabilityContract(block.name)?.role !== 'device') return;
      const call = callOf(seq, block);
      const task_id = call === undefined ? null : call.task_id ?? taskOfRun.get(call.run_id) ?? null;
      device.push({ key: `${r}:${b}`, task_id, name: block.name, input: block.input, payload: jsonPayload(result) });
    });
  });
  const compacted = compactionPlan(device, COMPACT_EVERY);

  const messages: OpenAIMessage[] = [{ role: 'system', content: input.systemPrompt }];
  let position = 0;
  let lastToolName = '';
  rows.forEach(({ seq, role, blocks }, r) => {
    if (role === 'user') {
      const text = blocks.filter(isTextBlock).map((block) => block.text);
      const mentions = blocks.flatMap((block) => (block.type === 'mentions' ? block.items : []));
      if (text.length > 0) {
        const joined = text.join('\n');
        messages.push({ role: 'user', content: mentions.length > 0 ? [{ type: 'text', text: joined }, renderMentions(mentions)] : joined });
      }
      // A late note is stored already wrapped as untrusted data (spec 8.3).
      for (const note of blocks.filter(isNoteBlock)) messages.push({ role: 'user', content: note.text });
      return;
    }
    const uses = blocks.flatMap((block, b) => (block.type === 'tool_use' && !isDeliveredCard(block, results.has(`${r}:${b}`)) ? [{ block, key: `${r}:${b}` }] : []));
    const text = blocks.filter(isTextBlock).map((block) => block.text).join('');
    const assistant: Extract<OpenAIMessage, { role: 'assistant' }> = { role: 'assistant', content: text.length > 0 ? text : null };
    const ids = uses.map(({ block }) => providerCallId(block.name, position++));
    if (uses.length > 0) {
      assistant.tool_calls = uses.map(({ block }, i) => ({
        id: ids[i] ?? providerCallId(block.name, position),
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input) },
      }));
    }
    messages.push(assistant);
    uses.forEach(({ block, key }, i) => {
      const result = results.get(key);
      messages.push({
        role: 'tool',
        tool_call_id: ids[i] ?? providerCallId(block.name, position),
        content: compacted.get(key) ?? (result !== undefined ? renderResult(result, block.name) : missingOutcome(block, callOf(seq, block))),
      });
      lastToolName = block.name;
    });
  });

  const last = messages.at(-1);
  if (input.startOffered === true && last?.role === 'tool') {
    const note = startNote(lastToolName, last.content);
    if (note !== null) last.content = `${last.content}\n${note}`;
  }

  const stateBlock = buildStateBlock(input.state, input.profile);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    const existing = message.content;
    const parts: OpenAITextPart[] = typeof existing === 'string' ? [{ type: 'text', text: existing }] : existing;
    message.content = [...parts, { type: 'text', text: stateBlock }];
    return messages;
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: stateBlock }] });
  return messages;
}
