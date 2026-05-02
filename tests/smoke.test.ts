import { describe, it, expect } from 'vitest';
import { SELF } from 'cloudflare:test';

describe('worker smoke', () => {
  it('responds 200 on /', async () => {
    const res = await SELF.fetch('http://example.com/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('kyaloon-ai foundation up');
  });
});
