import { describe, expect, it } from 'vitest';
import { readDirectConfig } from '../../src/direct/config';

const base = {
  DIRECT_CHAT_ENABLED: 'true',
  DIRECT_CHAT_HOSTS: 'chat.example.com, Chat.Other.com',
  DIRECT_CHAT_ORIGINS: 'https://chat.example.com',
  SUPABASE_URL: 'https://project.supabase.co/',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SUPABASE_JWT_AUDIENCE: 'authenticated',
  SUPABASE_JWT_ALGORITHMS: 'ES256',
};

describe('readDirectConfig', () => {
  it('reads the gate, the lists and the Supabase settings', () => {
    const config = readDirectConfig(base);
    expect(config.enabled).toBe(true);
    expect([...config.hosts]).toEqual(['chat.example.com', 'chat.other.com']);
    expect([...config.origins]).toEqual(['https://chat.example.com']);
    expect(config.supabase).toEqual({
      ok: true,
      value: {
        url: 'https://project.supabase.co',
        publishableKey: 'sb_publishable_test',
        issuer: 'https://project.supabase.co/auth/v1',
        jwksUrl: 'https://project.supabase.co/auth/v1/.well-known/jwks.json',
        audience: 'authenticated',
        algorithms: ['ES256'],
      },
    });
  });

  it('keeps the route off unless the gate is exactly true', () => {
    expect(readDirectConfig({ ...base, DIRECT_CHAT_ENABLED: 'false' }).enabled).toBe(false);
    expect(readDirectConfig({ ...base, DIRECT_CHAT_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(readDirectConfig({}).enabled).toBe(false);
  });

  it.each([
    ['no publishable key', { SUPABASE_PUBLISHABLE_KEY: '' }],
    ['an http project url', { SUPABASE_URL: 'http://project.supabase.co' }],
    ['a project url that is not a url', { SUPABASE_URL: 'project' }],
    ['HS256', { SUPABASE_JWT_ALGORITHMS: 'HS256' }],
    ['an empty algorithm list', { SUPABASE_JWT_ALGORITHMS: '' }],
  ])('refuses the Supabase settings with %s', (_name, change) => {
    expect(readDirectConfig({ ...base, ...change }).supabase.ok).toBe(false);
  });

  it('uses authenticated as the default audience and ES256 as the default algorithm', () => {
    const config = readDirectConfig({ SUPABASE_URL: base.SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: 'k' });
    expect(config.supabase.ok && config.supabase.value.audience).toBe('authenticated');
    expect(config.supabase.ok && config.supabase.value.algorithms).toEqual(['ES256']);
  });
});
