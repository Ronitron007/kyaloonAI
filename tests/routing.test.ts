import { describe, it, expect } from 'vitest';
import { SELF } from 'cloudflare:test';

describe('HTTP routing', () => {
  it('GET / returns 200', async () => {
    const res = await SELF.fetch('http://x/');
    expect(res.status).toBe(200);
  });

  it('GET /chat/list rejects missing user_id with 400', async () => {
    const res = await SELF.fetch('http://x/chat/list');
    expect(res.status).toBe(400);
  });

  it('GET /chat/list with user_id returns 200 and an array', async () => {
    const res = await SELF.fetch('http://x/chat/list?user_id=u-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
  });

  it('GET /chat/get rejects missing chat_id with 400', async () => {
    const res = await SELF.fetch('http://x/chat/get?user_id=u-1');
    expect(res.status).toBe(400);
  });

  it('GET /chat without user_id returns 400', async () => {
    const res = await SELF.fetch('http://x/chat?chat_id=c-1', {
      headers: { Upgrade: 'websocket' },
    });
    expect(res.status).toBe(400);
  });

  it('GET /chat without Upgrade header returns 426', async () => {
    const res = await SELF.fetch('http://x/chat?user_id=u-1&chat_id=c-1');
    expect(res.status).toBe(426);
  });

  it('GET /unknown returns 404', async () => {
    const res = await SELF.fetch('http://x/unknown');
    expect(res.status).toBe(404);
  });
});

// Static-source regression: the routing layer in src/index.ts must not clone
// the request to add x-user-id. ChatDO reads user_id from the URL. `?raw`
// inlines the source file contents at build time (vitest-pool-workers can't
// read from the host filesystem at runtime).
import indexSrc from '../src/index.ts?raw';

describe('WS upgrade forwarding (regression)', () => {
  it('does not contain any x-user-id literal', () => {
    expect(indexSrc).not.toMatch(/x-user-id/i);
  });
});
