import { describe, it, expect } from 'vitest';
import { requireUserId, AuthError, bearerToken, checkSharedSecret } from '../src/auth';

describe('requireUserId', () => {
  it('returns the user_id from a valid query string', () => {
    const url = new URL('http://x/chat?user_id=abc-123');
    expect(requireUserId(url)).toBe('abc-123');
  });

  it('throws AuthError when user_id is missing', () => {
    const url = new URL('http://x/chat');
    expect(() => requireUserId(url)).toThrow(AuthError);
  });

  it('throws AuthError when user_id is empty', () => {
    const url = new URL('http://x/chat?user_id=');
    expect(() => requireUserId(url)).toThrow(AuthError);
  });

  it('rejects user_id with whitespace', () => {
    const url = new URL('http://x/chat?user_id=%20');
    expect(() => requireUserId(url)).toThrow(AuthError);
  });

  it('accepts the temp- prefix unchanged', () => {
    const url = new URL('http://x/chat?user_id=temp-abc-123');
    expect(requireUserId(url)).toBe('temp-abc-123');
  });
});

describe('checkSharedSecret', () => {
  it('returns ok when the provided secret equals the expected secret', async () => {
    await expect(checkSharedSecret('s3cret-value', 's3cret-value')).resolves.toBe('ok');
  });

  it('returns unauthorized when the provided secret differs', async () => {
    await expect(checkSharedSecret('wrong-value', 's3cret-value')).resolves.toBe('unauthorized');
  });

  it('returns unauthorized when the provided secret is a prefix of the expected secret', async () => {
    await expect(checkSharedSecret('s3cret', 's3cret-value')).resolves.toBe('unauthorized');
  });

  it('returns unauthorized when no secret is provided', async () => {
    await expect(checkSharedSecret(null, 's3cret-value')).resolves.toBe('unauthorized');
    await expect(checkSharedSecret(undefined, 's3cret-value')).resolves.toBe('unauthorized');
    await expect(checkSharedSecret('', 's3cret-value')).resolves.toBe('unauthorized');
  });

  it('returns missing_config when the expected secret is not set (fail closed)', async () => {
    await expect(checkSharedSecret('anything', undefined)).resolves.toBe('missing_config');
    await expect(checkSharedSecret('', '')).resolves.toBe('missing_config');
    await expect(checkSharedSecret(undefined, '   ')).resolves.toBe('missing_config');
  });
});

describe('bearerToken', () => {
  it('returns the token from a Bearer authorization header', () => {
    expect(bearerToken('Bearer abc.def')).toBe('abc.def');
  });

  it('accepts a lowercase scheme', () => {
    expect(bearerToken('bearer abc')).toBe('abc');
  });

  it('returns null for a missing header or another scheme', () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('Bearer ')).toBeNull();
  });
});
