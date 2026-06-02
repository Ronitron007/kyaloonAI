export const TEMP_USER_PREFIX = 'temp-';

export function isTempUser(userId: string): boolean {
  return userId.startsWith(TEMP_USER_PREFIX);
}

export function createChatId(): string {
  return crypto.randomUUID();
}

// Deterministic, opaque destination id for a temp-chat fork. Repeated forks of
// the same source by the same viewer resolve to the SAME destination DO, so the
// ChatStore.loadFromClone getMeta() guard fires on retries/reconnects and we
// reuse the existing fork instead of duplicating it. Web Crypto subtle.digest
// is available in the DO/Workers runtime and vitest-pool-workers.
export async function forkChatId(viewerUserId: string, sourceChatId: string): Promise<string> {
  const data = new TextEncoder().encode(`${viewerUserId}\n${sourceChatId}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `fork_${hex}`;
}
