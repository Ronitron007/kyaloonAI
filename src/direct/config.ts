// Spec 1 (docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-design.md) section 11.
// The direct native chat route reads these env values. Each request reads them again,
// so a config change needs no code change.

export interface DirectEnv {
  DIRECT_CHAT_ENABLED?: string;
  DIRECT_CHAT_HOSTS?: string;
  DIRECT_CHAT_ORIGINS?: string;
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_JWT_AUDIENCE?: string;
  SUPABASE_JWT_ALGORITHMS?: string;
}

export interface SupabaseAuthConfig {
  /** HTTPS origin of the Supabase project, with no trailing slash. */
  url: string;
  /** Identifies the app to Supabase Auth. It is public and is not a user credential. */
  publishableKey: string;
  issuer: string;
  jwksUrl: string;
  audience: string;
  algorithms: string[];
}

export interface DirectConfig {
  enabled: boolean;
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  supabase: { ok: true; value: SupabaseAuthConfig } | { ok: false; reason: string };
}

// A shared HS256 secret can make user tokens, so it never goes into this Worker (spec 1 section 4.2).
const ALLOWED_ALGORITHMS: ReadonlySet<string> = new Set(['ES256', 'RS256']);

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0);
}

function readSupabase(env: DirectEnv): DirectConfig['supabase'] {
  let url: URL;
  try {
    url = new URL(env.SUPABASE_URL ?? '');
  } catch {
    return { ok: false, reason: 'SUPABASE_URL is not a URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'SUPABASE_URL must use https' };
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim() ?? '';
  if (publishableKey.length === 0) return { ok: false, reason: 'SUPABASE_PUBLISHABLE_KEY is not set' };
  const algorithms = list(env.SUPABASE_JWT_ALGORITHMS ?? 'ES256');
  if (algorithms.length === 0 || algorithms.some((alg) => !ALLOWED_ALGORITHMS.has(alg))) {
    return { ok: false, reason: 'SUPABASE_JWT_ALGORITHMS allows only ES256 and RS256' };
  }
  const audience = env.SUPABASE_JWT_AUDIENCE?.trim() || 'authenticated';
  const origin = url.origin;
  return {
    ok: true,
    value: {
      url: origin,
      publishableKey,
      issuer: `${origin}/auth/v1`,
      jwksUrl: `${origin}/auth/v1/.well-known/jwks.json`,
      audience,
      algorithms,
    },
  };
}

export function readDirectConfig(env: DirectEnv): DirectConfig {
  return {
    enabled: env.DIRECT_CHAT_ENABLED === 'true',
    hosts: new Set(list(env.DIRECT_CHAT_HOSTS).map((host) => host.toLowerCase())),
    origins: new Set(list(env.DIRECT_CHAT_ORIGINS)),
    supabase: readSupabase(env),
  };
}
