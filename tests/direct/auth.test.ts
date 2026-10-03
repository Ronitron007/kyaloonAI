import { describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTVerifyGetKey } from 'jose';
import {
  createTokenVerifier,
  lookupSupabaseUser,
  type FetchLike,
  type TokenVerifier,
  type UserLookup,
} from '../../src/direct/auth';
import type { SupabaseAuthConfig } from '../../src/direct/config';

const ISSUER = 'https://project.supabase.co/auth/v1';
const USER = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const NOW_S = 1_800_000_000;

interface Keys { privateKey: CryptoKey; getKey: JWTVerifyGetKey }

async function keys(kid = 'k1'): Promise<Keys> {
  const pair = await generateKeyPair('ES256');
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid, alg: 'ES256', use: 'sig' };
  return { privateKey: pair.privateKey, getKey: createLocalJWKSet({ keys: [jwk] }) };
}

interface TokenOptions {
  iss?: string;
  aud?: string;
  sub?: string;
  exp?: number | null;
  claims?: Record<string, unknown>;
}

async function sign(privateKey: CryptoKey, options: TokenOptions = {}, kid = 'k1'): Promise<string> {
  let jwt = new SignJWT({ role: 'authenticated', session_id: SESSION, ...options.claims })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setSubject(options.sub ?? USER)
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? 'authenticated')
    .setIssuedAt(NOW_S - 10);
  if (options.exp !== null) jwt = jwt.setExpirationTime(options.exp ?? NOW_S + 3600);
  return jwt.sign(privateKey);
}

function verifier(getKey: JWTVerifyGetKey, lookupUser: (token: string) => Promise<UserLookup> = async () => ({ kind: 'user', id: USER }), now = () => NOW_S * 1000): TokenVerifier {
  return createTokenVerifier({ getKey, lookupUser, issuer: ISSUER, audience: 'authenticated', algorithms: ['ES256'], now });
}

describe('createTokenVerifier', () => {
  it('accepts a valid ES256 token and builds the principal from its claims', async () => {
    const k = await keys();
    expect(await verifier(k.getKey)(await sign(k.privateKey))).toEqual({
      ok: true,
      principal: { user_id: USER, session_id: SESSION, expires_at: NOW_S + 3600 },
    });
  });

  it.each([
    ['a wrong issuer', { iss: 'https://other.supabase.co/auth/v1' }],
    ['a wrong audience', { aud: 'service' }],
    ['the anon role', { claims: { role: 'anon' } }],
    ['the service role', { claims: { role: 'service_role' } }],
    ['no exp', { exp: null }],
    ['a sub that is not a uuid', { sub: 'user-1' }],
    ['no session_id', { claims: { session_id: undefined } }],
    ['an anonymous user', { claims: { is_anonymous: true } }],
  ])('refuses a token with %s as invalid', async (_name, options: TokenOptions) => {
    const k = await keys();
    const result = await verifier(k.getKey)(await sign(k.privateKey, options));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('reports an expired token as expired', async () => {
    const k = await keys();
    const result = await verifier(k.getKey)(await sign(k.privateKey, { exp: NOW_S - 1 }));
    expect(result.ok ? 'ok' : result.kind).toBe('expired');
  });

  it('refuses a signature from another key', async () => {
    const trusted = await keys();
    const other = await keys();
    const result = await verifier(trusted.getKey)(await sign(other.privateKey));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses an unknown key id', async () => {
    const trusted = await keys('k1');
    const result = await verifier(trusted.getKey)(await sign(trusted.privateKey, {}, 'k2'));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses an HS256 token, because only ES256 is allowed', async () => {
    const k = await keys();
    const hs = await new SignJWT({ role: 'authenticated', session_id: SESSION })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER).setIssuer(ISSUER).setAudience('authenticated').setExpirationTime(NOW_S + 3600)
      .sign(new TextEncoder().encode('a shared secret that is long enough for HS256'));
    const result = await verifier(k.getKey)(hs);
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses a token when the auth server reports another user or rejects it', async () => {
    const k = await keys();
    const token = await sign(k.privateKey);
    const other = await verifier(k.getKey, async () => ({ kind: 'user', id: '44444444-4444-4444-8444-444444444444' }))(token);
    const rejected = await verifier(k.getKey, async () => ({ kind: 'invalid' }))(token);
    expect([other.ok ? 'ok' : other.kind, rejected.ok ? 'ok' : rejected.kind]).toEqual(['invalid', 'invalid']);
  });

  it('reports an auth server outage and a JWKS outage as unavailable, never as invalid', async () => {
    const k = await keys();
    const token = await sign(k.privateKey);
    const authDown = await verifier(k.getKey, async () => ({ kind: 'unavailable' }))(token);
    const jwksDown = await verifier(async () => { throw new TypeError('network connection lost'); })(token);
    expect([authDown.ok ? 'ok' : authDown.kind, jwksDown.ok ? 'ok' : jwksDown.kind]).toEqual(['unavailable', 'unavailable']);
  });

  it('checks expiry again after the auth server lookup', async () => {
    const k = await keys();
    let now = NOW_S * 1000;
    const verify = verifier(k.getKey, async () => {
      now = (NOW_S + 3601) * 1000;
      return { kind: 'user', id: USER };
    }, () => now);
    const result = await verify(await sign(k.privateKey));
    expect(result.ok ? 'ok' : result.kind).toBe('expired');
  });
});

describe('lookupSupabaseUser', () => {
  const config: SupabaseAuthConfig = {
    url: 'https://project.supabase.co',
    publishableKey: 'sb_publishable_test',
    issuer: ISSUER,
    jwksUrl: `${ISSUER}/.well-known/jwks.json`,
    audience: 'authenticated',
    algorithms: ['ES256'],
  };

  function reply(status: number, body: string): FetchLike {
    return async () => new Response(body, { status });
  }

  it('sends the token and the publishable key, and reads the user id', async () => {
    let seen: { url: string; headers: Headers } | undefined;
    const fetcher: FetchLike = async (input, init) => {
      seen = { url: input, headers: new Headers(init.headers) };
      return new Response(JSON.stringify({ id: USER }), { status: 200 });
    };
    expect(await lookupSupabaseUser(config, 'tok', fetcher)).toEqual({ kind: 'user', id: USER });
    expect(seen?.url).toBe('https://project.supabase.co/auth/v1/user');
    expect(seen?.headers.get('Authorization')).toBe('Bearer tok');
    expect(seen?.headers.get('apikey')).toBe('sb_publishable_test');
  });

  it.each([
    [401, 'invalid'],
    [403, 'invalid'],
    [400, 'invalid'],
    [429, 'unavailable'],
    [503, 'unavailable'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    expect((await lookupSupabaseUser(config, 'tok', reply(status, '{}'))).kind).toBe(kind);
  });

  it('maps a network failure and a body without an id to unavailable', async () => {
    const down: FetchLike = async () => { throw new TypeError('network'); };
    expect((await lookupSupabaseUser(config, 'tok', down)).kind).toBe('unavailable');
    expect((await lookupSupabaseUser(config, 'tok', reply(200, 'not json'))).kind).toBe('unavailable');
    expect((await lookupSupabaseUser(config, 'tok', reply(200, '{}'))).kind).toBe('unavailable');
  });
});
