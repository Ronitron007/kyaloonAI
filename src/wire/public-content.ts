import type { Message } from '../database/schemas/chat';
import { activityLabel } from '../llm/agent_activity';
import { INTERNAL_TOOL_NAMES } from '../llm/tool_specs';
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
  // tool_use ids whose tool_use and tool_result stay private.
  internalToolUseIds: Set<string>;
  // tool_use ids that already have an agent_activity block in the chat.
  activityToolUseIds: Set<string>;
  // Legacy data tool_use ids whose result is an error or never arrived.
  erroredOrMissingResultIds: Set<string>;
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

  return { internalToolUseIds, activityToolUseIds, erroredOrMissingResultIds };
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

export function projectPublicContent(
  blocks: readonly ContentBlock[],
  index: ProjectionIndex,
): ContentBlock[] {
  return blocks.flatMap((block): ContentBlock[] => {
    if (block.type === 'tool_use') {
      if (LEGACY_DATA_TOOL_NAMES.has(block.name) && !index.activityToolUseIds.has(block.id)) {
        return [legacyActivity(block, index)];
      }
      return isPrivateTool(block.name) ? [] : [block];
    }

    if (block.type === 'tool_result') {
      return index.internalToolUseIds.has(block.tool_use_id) ? [] : [block];
    }

    return [block];
  });
}

export function projectPublicMessages(rows: readonly RawMessageRow[]): PublicMessage[] {
  const index = collectProjectionIndex(rows);
  const projected: PublicMessage[] = [];

  for (const row of rows) {
    const content = projectPublicContent(parseContent(row.content_json), index);
    if (content.length === 0) continue;
    projected.push({ seq: row.seq, role: row.role, content });
  }

  return projected;
}
