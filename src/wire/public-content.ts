import type { Message } from '../database/schemas/chat';
import { activityLabel } from '../llm/agent_activity';
import { INTERNAL_TOOL_NAMES } from '../llm/tool_specs';
import { deriveDeviceActivity, getCapabilityContract } from '../agent-contracts';
import type { LedgerCall } from '../database/call-ledger';
import { isServerToolResultJson } from '../llm/server-outcomes';
import type { AgentActivityBlock, ContentBlock } from './frames';

type RawMessageRow = Pick<Message, 'seq' | 'role' | 'content_json'>;

export interface PublicMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

// Data tools that the RealDose relay ran before Phase 1. Their stored rows hold
// a tool_use and no agent_activity. get_prices is listed for rows from the
// reverted release, before it returns in release D.
export const LEGACY_DATA_TOOL_NAMES: ReadonlySet<string> = new Set([
  'search_products',
  'get_product_detail',
  'compare_products',
  'recommend_stack',
  'qc_deliverable_products',
  'get_prices',
]);

export interface ProjectionIndex {
  internalToolUseIds: Set<string>;
  activityToolUseIds: Set<string>;
  erroredOrMissingResultIds: Set<string>;
  /** Node 07: calls that the ledger closed before they reached any client. */
  hiddenToolUseIds: Set<string>;
  /** Node 07: device calls, by their activity status. */
  deviceCalls: Map<string, 'running' | 'complete' | 'error'>;
}

function isDeviceTool(name: string): boolean {
  return getCapabilityContract(name)?.role === 'device';
}

function holdsServerOutcome(block: Extract<ContentBlock, { type: 'tool_result' }>): boolean {
  return block.content.some((part) => part.type === 'json' && isServerToolResultJson(part.json));
}

function parseContent(contentJson: string): ContentBlock[] {
  const parsed: unknown = JSON.parse(contentJson);
  return Array.isArray(parsed) ? parsed as ContentBlock[] : [];
}

function isPrivateTool(name: string): boolean {
  return INTERNAL_TOOL_NAMES.has(name) || LEGACY_DATA_TOOL_NAMES.has(name);
}

// One pass over every row of the chat. getHistory and handleResume both build
// it from all rows, because a tool_result can sit in a later row than its tool_use.
export function collectProjectionIndex(
  rows: readonly Pick<RawMessageRow, 'content_json'>[],
  calls: readonly LedgerCall[] = [],
): ProjectionIndex {
  const internalToolUseIds = new Set<string>();
  const activityToolUseIds = new Set<string>();
  const legacyIds = new Set<string>();
  const resultIsError = new Map<string, boolean>();

  for (const row of rows) {
    for (const block of parseContent(row.content_json)) {
      if (block.type === 'tool_use') {
        if (isPrivateTool(block.name)) internalToolUseIds.add(block.id);
        if (LEGACY_DATA_TOOL_NAMES.has(block.name)) legacyIds.add(block.id);
      } else if (block.type === 'agent_activity') {
        activityToolUseIds.add(block.tool_use_id);
      } else if (block.type === 'tool_result') {
        resultIsError.set(block.tool_use_id, block.is_error === true);
      }
    }
  }

  const erroredOrMissingResultIds = new Set<string>();
  for (const id of legacyIds) {
    if (resultIsError.get(id) !== false) erroredOrMissingResultIds.add(id);
  }

  const hiddenToolUseIds = new Set<string>();
  const deviceCalls = new Map<string, 'running' | 'complete' | 'error'>();
  for (const call of calls) {
    if (call.status === 'closed' && call.outcome_kind === 'synthetic' && call.dispatch_state === 'prepared') hiddenToolUseIds.add(call.tool_use_id);
    if (call.capability_kind === 'device') {
      deviceCalls.set(call.tool_use_id, call.status === 'open' ? 'running' : call.outcome_kind === 'accepted' ? 'complete' : 'error');
    }
  }
  return { internalToolUseIds, activityToolUseIds, erroredOrMissingResultIds, hiddenToolUseIds, deviceCalls };
}

// Rule L1 (spec 2026-10-03 §9.6): a legacy data tool_use with no matching
// agent_activity shows as one, in place. Stored rows do not change.
function legacyActivity(block: Extract<ContentBlock, { type: 'tool_use' }>, index: ProjectionIndex): AgentActivityBlock {
  return {
    type: 'agent_activity',
    tool_use_id: block.id,
    name: block.name,
    label: activityLabel(block.name),
    status: index.erroredOrMissingResultIds.has(block.id) ? 'error' : 'complete',
  };
}

export function projectPublicContent(blocks: readonly ContentBlock[], index: ProjectionIndex): ContentBlock[] {
  return blocks.flatMap((block): ContentBlock[] => {
    if (block.type === 'note' || block.type === 'json') return [];
    if (block.type === 'tool_use') {
      if (index.hiddenToolUseIds.has(block.id)) return [];
      if (isDeviceTool(block.name)) {
        return [deriveDeviceActivity({ id: block.id, name: block.name, input: block.input }, index.deviceCalls.get(block.id) ?? 'error')];
      }
      if (LEGACY_DATA_TOOL_NAMES.has(block.name) && !index.activityToolUseIds.has(block.id)) return [legacyActivity(block, index)];
      return isPrivateTool(block.name) ? [] : [block];
    }
    if (block.type === 'tool_result') {
      if (index.internalToolUseIds.has(block.tool_use_id) || index.deviceCalls.has(block.tool_use_id)) return [];
      if (holdsServerOutcome(block)) return [];
      return [block];
    }
    return [block];
  });
}

export function projectPublicMessages(rows: readonly RawMessageRow[], calls: readonly LedgerCall[] = []): PublicMessage[] {
  const index = collectProjectionIndex(rows, calls);
  const projected: PublicMessage[] = [];

  for (const row of rows) {
    const content = projectPublicContent(parseContent(row.content_json), index);
    if (content.length === 0) continue;
    projected.push({ seq: row.seq, role: row.role, content });
  }

  return projected;
}
