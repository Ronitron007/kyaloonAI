import type { Message } from '../database/schemas/chat';
import { INTERNAL_TOOL_NAMES } from '../llm/tool_specs';
import type { ContentBlock } from './frames';

type RawMessageRow = Pick<Message, 'seq' | 'role' | 'content_json'>;

export interface PublicMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

function parseContent(contentJson: string): ContentBlock[] {
  const parsed: unknown = JSON.parse(contentJson);
  return Array.isArray(parsed) ? parsed as ContentBlock[] : [];
}

export function collectInternalToolUseIds(
  rows: readonly Pick<RawMessageRow, 'content_json'>[],
): Set<string> {
  const ids = new Set<string>();

  for (const row of rows) {
    for (const block of parseContent(row.content_json)) {
      if (block.type === 'tool_use' && INTERNAL_TOOL_NAMES.has(block.name)) {
        ids.add(block.id);
      }
    }
  }

  return ids;
}

export function projectPublicContent(
  blocks: readonly ContentBlock[],
  internalToolUseIds: ReadonlySet<string>,
): ContentBlock[] {
  return blocks.filter((block) => {
    if (block.type === 'tool_use') {
      return !INTERNAL_TOOL_NAMES.has(block.name);
    }

    if (block.type === 'tool_result') {
      return !internalToolUseIds.has(block.tool_use_id);
    }

    return true;
  });
}

export function projectPublicMessages(rows: readonly RawMessageRow[]): PublicMessage[] {
  const internalToolUseIds = collectInternalToolUseIds(rows);
  const projected: PublicMessage[] = [];

  for (const row of rows) {
    const content = projectPublicContent(parseContent(row.content_json), internalToolUseIds);
    if (content.length === 0) continue;
    projected.push({ seq: row.seq, role: row.role, content });
  }

  return projected;
}
