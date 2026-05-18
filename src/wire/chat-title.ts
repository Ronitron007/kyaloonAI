const CHAT_TITLE_MAX_CHARS = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textFromBlock(block: unknown): string | undefined {
  if (!isRecord(block) || typeof block['text'] !== 'string') return undefined;
  const type = block['type'];
  return type === undefined || type === 'text' ? block['text'] : undefined;
}

export function titleFromContentBlocks(content: readonly unknown[]): string | undefined {
  const normalized = content
    .map(textFromBlock)
    .filter((text): text is string => text !== undefined)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (normalized.length === 0) return undefined;
  if (normalized.length <= CHAT_TITLE_MAX_CHARS) return normalized;

  return `${normalized.slice(0, CHAT_TITLE_MAX_CHARS - 3).trimEnd()}...`;
}
