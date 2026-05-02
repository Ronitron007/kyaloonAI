import { describe, it, expect } from 'vitest';
import { requireUserId, AuthError } from '../src/auth';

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
