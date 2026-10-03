import { describe, expect, it, vi } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { PROXY_SECRET_HEADER } from '../../src/auth';
import type { VerifyResult } from '../../src/direct/auth';
import { handleDirectChatWs, type DirectRouteEnv } from '../../src/direct/route';

const USER = '22222222-2222-4222-8222-2222222222aa';
const SESSION = '33333333-3333-4333-8333-3333333333aa';

function chatId(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
}

function limiter(success: boolean) {
  return { limit: vi.fn(async () => ({ success })) };
}

function routeEnv(change: Partial<DirectRouteEnv> = {}): DirectRouteEnv {
  return {
    DIRECT_CHAT_ENABLED: 'true',
    DIRECT_CHAT_HOSTS: 'chat.test',
    DIRECT_CHAT_ORIGINS: 'https://chat.test',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
    CHAT_DO: env.CHAT_DO,
    DIRECT_IP_LIMITER: limiter(true),
    DIRECT_USER_LIMITER: limiter(true),
    ...change,
  };
}

function verifyWith(result: VerifyResult) {
  return vi.fn(async () => result);
}

const accepted: VerifyResult = {
  ok: true,
  principal: { user_id: USER, session_id: SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 },
};

function upgrade(id: string, host = 'chat.test', headers: Record<string, string> = {}): Request {
  return new Request(`https://${host}/v1/chat/ws?chat_id=${id}`, {
    headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc', ...headers },
  });
}

async function codeOf(response: Response): Promise<string> {
  const body = await response.json() as { error?: { code?: string } };
  return body.error?.code ?? '';
}

async function firstFrames(response: Response, count: number): Promise<Array<Record<string, unknown>>> {
  const socket = response.webSocket;
  if (socket === null) throw new Error(`expected a socket, got ${response.status}`);
  socket.accept();
  const frames: Array<Record<string, unknown>> = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data)) as Record<string, unknown>));
  const start = Date.now();
  while (frames.length < count) {
    if (Date.now() - start > 3000) throw new Error(`timed out: ${JSON.stringify(frames)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return frames;
}

describe('handleDirectChatWs', () => {
  it('accepts a verified upgrade and opens a direct socket that starts with session_ready', async () => {
    const response = await handleDirectChatWs(upgrade(chatId(1)), routeEnv(), { verify: verifyWith(accepted) });
    expect(response.status).toBe(101);
    expect((await firstFrames(response, 1))[0]).toMatchObject({ type: 'session_ready', protocol: 1 });
  });

  it('refuses a bad request before the IP limit and the token check', async () => {
    const ip = limiter(true);
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(2), 'evil.test'), routeEnv({ DIRECT_IP_LIMITER: ip }), { verify });
    expect(response.status).toBe(404);
    expect(ip.limit).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('applies the IP limit before the gate and the token check', async () => {
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(3)), routeEnv({ DIRECT_IP_LIMITER: limiter(false) }), { verify });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses every upgrade while the gate is off, before the token check', async () => {
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(4)), routeEnv({ DIRECT_CHAT_ENABLED: 'false' }), { verify });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'direct_disabled' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(verify).not.toHaveBeenCalled();
  });

  it('reports a missing publishable key as a config error, not as a sign-in problem', async () => {
    const response = await handleDirectChatWs(upgrade(chatId(5)), routeEnv({ SUPABASE_PUBLISHABLE_KEY: '' }), { verify: verifyWith(accepted) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'config_error' });
  });

  it.each([
    [{ ok: false, kind: 'invalid', reason: 'x' } as const, 401, 'auth_invalid'],
    [{ ok: false, kind: 'expired', reason: 'x' } as const, 401, 'auth_expired'],
    [{ ok: false, kind: 'unavailable', reason: 'x' } as const, 503, 'auth_unavailable'],
  ])('maps a failed token check to %j', async (result, status, code) => {
    const userLimit = limiter(true);
    const response = await handleDirectChatWs(upgrade(chatId(6)), routeEnv({ DIRECT_USER_LIMITER: userLimit }), { verify: verifyWith(result) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status, code });
    expect(userLimit.limit).not.toHaveBeenCalled();
  });

  it('applies the user limit after the token check, keyed by the verified user', async () => {
    const userLimit = limiter(false);
    const response = await handleDirectChatWs(upgrade(chatId(7)), routeEnv({ DIRECT_USER_LIMITER: userLimit }), { verify: verifyWith(accepted) });
    expect(response.status).toBe(429);
    expect(userLimit.limit).toHaveBeenCalledWith({ key: `user:${USER}` });
  });

  it('refuses the private chat of another user with 404', async () => {
    const id = chatId(8);
    await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, 'someone-else', 1, 1)`,
        id,
      );
    });
    const response = await handleDirectChatWs(upgrade(id), routeEnv(), { verify: verifyWith(accepted) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 404, code: 'chat_not_found' });
  });

  it('forks a shared temp chat to the verified user and announces the fork', async () => {
    const id = chatId(9);
    await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, 'temp-guest-1', 1, 1)`,
        id,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (1, 'user', ?, 1, 't-guest')`,
        JSON.stringify([{ type: 'text', text: 'Is whey safe?' }]),
      );
    });
    const response = await handleDirectChatWs(upgrade(id), routeEnv(), { verify: verifyWith(accepted) });
    const frames = await firstFrames(response, 2);
    expect(frames[0]).toMatchObject({ type: 'session_ready' });
    expect(frames[1]).toMatchObject({ type: 'chat_meta', chat_id: expect.stringMatching(/^fork_[0-9a-f]{64}$/), version: 1 });
  });
});

describe('gate separation (spec 1 section 5)', () => {
  it('the direct route refuses the proxy secret', async () => {
    const response = await SELF.fetch(`https://chat.test/v1/chat/ws?chat_id=${chatId(20)}`, {
      headers: { Upgrade: 'websocket', [PROXY_SECRET_HEADER]: env.PROXY_SHARED_SECRET },
    });
    expect(response.status).toBe(400);
  });

  it('the direct route does not sit behind the legacy secret gate', async () => {
    const response = await SELF.fetch(`https://chat.test/v1/chat/ws?chat_id=${chatId(21)}`, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc' },
    });
    // The test bindings keep the gate off, so the direct handler answers, not the 401 of the secret gate.
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'direct_disabled' });
  });

  it('the legacy route still needs the secret, and a user token does not replace it', async () => {
    const response = await SELF.fetch('http://x/chat?user_id=u-legacy&chat_id=c-legacy', {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc' },
    });
    expect(response.status).toBe(401);
  });
});
