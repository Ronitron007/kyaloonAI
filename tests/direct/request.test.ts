import { describe, expect, it } from 'vitest';
import { PROXY_SECRET_HEADER } from '../../src/auth';
import { readDirectConfig } from '../../src/direct/config';
import { isDirectChatId, parseDirectUpgrade } from '../../src/direct/request';

const CHAT = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'aaa.bbb.ccc';
const config = readDirectConfig({ DIRECT_CHAT_HOSTS: 'chat.test', DIRECT_CHAT_ORIGINS: 'https://chat.test' });

function upgrade(path = `/v1/chat/ws?chat_id=${CHAT}`, headers: Record<string, string> = {}, host = 'chat.test'): Request {
  return new Request(`https://${host}${path}`, {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${TOKEN}`, ...headers },
  });
}

function bare(headers: Record<string, string>): Request {
  return new Request(`https://chat.test/v1/chat/ws?chat_id=${CHAT}`, { headers });
}

describe('parseDirectUpgrade', () => {
  it('accepts a native upgrade with a bearer header and no Origin', () => {
    expect(parseDirectUpgrade(upgrade(), config)).toEqual({ ok: true, chatId: CHAT, token: TOKEN });
  });

  it('accepts an allowed Origin', () => {
    expect(parseDirectUpgrade(upgrade(undefined, { Origin: 'https://chat.test' }), config).ok).toBe(true);
  });

  it.each([
    ['an unknown host', upgrade(undefined, {}, 'evil.test'), 404],
    ['no upgrade header', bare({ Authorization: `Bearer ${TOKEN}` }), 426],
    ['a user_id field', upgrade(`/v1/chat/ws?chat_id=${CHAT}&user_id=u-1`), 400],
    ['an announce field', upgrade(`/v1/chat/ws?chat_id=${CHAT}&announce_chat_meta=1`), 400],
    ['no chat id', upgrade('/v1/chat/ws'), 400],
    ['a chat id that is not a uuid', upgrade('/v1/chat/ws?chat_id=temp-chat'), 400],
    ['the proxy secret header', upgrade(undefined, { [PROXY_SECRET_HEADER]: 'secret' }), 400],
    ['an Origin that is not allowed', upgrade(undefined, { Origin: 'https://evil.test' }), 403],
    ['no Authorization header', bare({ Upgrade: 'websocket' }), 401],
    ['a token in a cookie only', bare({ Upgrade: 'websocket', Cookie: `sb=${TOKEN}` }), 401],
    ['two credentials', upgrade(undefined, { Authorization: `Bearer ${TOKEN}, Bearer ${TOKEN}` }), 401],
    ['a token over 16 KiB', upgrade(undefined, { Authorization: `Bearer a.${'b'.repeat(16 * 1024)}.c` }), 401],
  ])('refuses %s', (_name, request, status) => {
    const result = parseDirectUpgrade(request, config);
    expect(result.ok ? 200 : result.status).toBe(status);
  });
});

describe('isDirectChatId', () => {
  it('accepts a UUID and a fork id only', () => {
    expect(isDirectChatId(CHAT)).toBe(true);
    expect(isDirectChatId(`fork_${'a'.repeat(64)}`)).toBe(true);
    expect(isDirectChatId('temp-chat')).toBe(false);
    expect(isDirectChatId(`fork_${'a'.repeat(63)}`)).toBe(false);
  });
});
