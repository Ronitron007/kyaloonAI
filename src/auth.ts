// Trust-proxy auth: identical contract to the current Lambda. The upstream proxy
// signs/validates the user; this Worker just reads `user_id` from the query string.
// No JWT validation here. If the proxy is bypassed, callers can spoof user_id —
// that's an upstream concern, by design.

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export function requireUserId(url: URL): string {
  const raw = url.searchParams.get('user_id');
  if (raw === null || raw.trim().length === 0) {
    throw new AuthError('missing user_id');
  }
  return raw;
}

export function requireChatId(url: URL): string {
  const raw = url.searchParams.get('chat_id');
  if (raw === null || raw.trim().length === 0) {
    throw new AuthError('missing chat_id');
  }
  return raw;
}
