// Trust-proxy auth. The RealDose proxy validates the user; this Worker reads
// `user_id` from the query string and does no JWT validation.
//
// The Worker is reachable directly on workers.dev, so trust in `user_id` is
// only valid when the request comes from the proxy. The proxy proves this with
// a shared secret in PROXY_SECRET_HEADER (checked in src/index.ts for /chat*).
// The /rag/* admin routes use a separate RAG_ADMIN_TOKEN bearer token, so a
// leak of one secret does not give the access of the other.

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

export const PROXY_SECRET_HEADER = 'x-kyaloon-proxy-secret';

export type SharedSecretCheck = 'ok' | 'unauthorized' | 'missing_config';

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
}

// Constant-time compare. Both values are hashed first so that timingSafeEqual
// always gets equal-length inputs and the secret length does not leak.
// An unset or blank expected secret fails closed as 'missing_config'.
export async function checkSharedSecret(
  provided: string | null | undefined,
  expected: string | undefined,
): Promise<SharedSecretCheck> {
  if (expected === undefined || expected.trim().length === 0) return 'missing_config';
  if (provided === null || provided === undefined || provided.length === 0) return 'unauthorized';
  const [a, b] = await Promise.all([sha256(provided), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b) ? 'ok' : 'unauthorized';
}

export function bearerToken(header: string | null | undefined): string | null {
  if (header === null || header === undefined) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}
