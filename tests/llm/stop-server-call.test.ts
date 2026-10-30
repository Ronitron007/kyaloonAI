import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatStore, STALE_RUNNING_MS } from '../../src/database/chat-store';
import { boundedAwait } from '../../src/llm/bounded';

afterEach(() => {
  vi.useRealTimers();
});

async function readOnlyServerTool(name: string): Promise<boolean | undefined> {
  const loaded: unknown = await import('../../src/llm/tool_loop');
  if (typeof loaded !== 'object' || loaded === null) return undefined;
  const value = (loaded as Record<string, unknown>)['isReadOnlyServerTool'];
  if (typeof value !== 'function') return undefined;
  const call = value as (toolName: string) => boolean;
  return call(name);
}

function captureStore(): { queries: string[]; store: ChatStore } {
  const queries: string[] = [];
  const storage = {
    sql: {
      exec(query: string, ..._bindings: readonly unknown[]): { toArray: () => [] } {
        queries.push(query);
        return { toArray: () => [] };
      },
    },
  } as unknown as DurableObjectStorage;
  return { queries, store: new ChatStore(storage) };
}

function assertFlaggedLeaseEnd(query: string): void {
  const compact = query.replace(/\s+/g, ' ').toLowerCase();
  const lease = `coalesce(lease_expires_at, updated_at + ${STALE_RUNNING_MS})`;
  const earlierBound =
    compact.includes(`min(${lease}, cancel_deadline_at)`) ||
    compact.includes(`min(cancel_deadline_at, ${lease})`) ||
    compact.includes(`cancel_deadline_at < ${lease}`) ||
    compact.includes(`${lease} > cancel_deadline_at`);
  const onlyWhenFlagged =
    compact.includes('cancel_requested_at is not null') || compact.includes('cancel_deadline_at is not null');
  expect({ earlierBound, onlyWhenFlagged, keepsLease: compact.includes(lease) }).toEqual({
    earlierBound: true,
    onlyWhenFlagged: true,
    keepsLease: true,
  });
}

describe('read-only server calls stop within two ticks', () => {
  it('abandons a read-only server call within two ticks of the flag', async () => {
    vi.useFakeTimers();
    let stop = false;
    let toolSettled = false;
    const tool = new Promise<string>((resolve) => {
      setTimeout(() => {
        toolSettled = true;
        resolve('products');
      }, 60_000);
    });
    const options = {
      timeoutMs: 60_000,
      tickMs: 10,
      abandon: () => stop,
    };
    let kind = 'pending';
    const waiting = boundedAwait(tool, options).then((result) => {
      kind = result.kind;
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      stop = true;
      await vi.advanceTimersByTimeAsync(20);
      await Promise.resolve();
      expect(kind).toBe('abandoned');
      expect(toolSettled).toBe(false);
    } finally {
      await Promise.race([waiting, vi.advanceTimersByTimeAsync(120_000)]);
    }
  });

  it('isReadOnlyServerTool is true for find_products, lookup_safety, and catalog reads', async () => {
    expect(await readOnlyServerTool('find_products')).toBe(true);
    expect(await readOnlyServerTool('lookup_safety')).toBe(true);
    expect(await readOnlyServerTool('lookup_supplement_facts')).toBe(true);
    expect(await readOnlyServerTool('recommend_stack')).toBe(true);
    expect(await readOnlyServerTool('recommend_categories_from_goals')).toBe(true);
    expect(await readOnlyServerTool('get_user_profile')).toBe(true);
    expect(await readOnlyServerTool('get_chat_state')).toBe(true);
    expect(await readOnlyServerTool('get_category_context')).toBe(true);
    expect(await readOnlyServerTool('get_product_detail')).toBe(true);
    expect(await readOnlyServerTool('search_products')).toBe(true);
    expect(await readOnlyServerTool('compare_products')).toBe(true);
  });
});

describe('mutating server calls run to their own bound', () => {
  it('isReadOnlyServerTool is false for update_user_profile, update_chat_state, and abort_task', async () => {
    const profile = await readOnlyServerTool('update_user_profile');
    const chat = await readOnlyServerTool('update_chat_state');
    const abort = await readOnlyServerTool('abort_task');
    const publish = await readOnlyServerTool('publish_answer');
    expect(profile).toBe(false);
    expect(chat).toBe(false);
    expect(abort).toBe(false);
    expect(publish).toBe(false);

    vi.useFakeTimers();
    let stop = false;
    let toolSettled = false;
    const tool = new Promise<string>((resolve) => {
      setTimeout(() => {
        toolSettled = true;
        resolve('profile');
      }, 3_000);
    });
    const options = {
      timeoutMs: 60_000,
      tickMs: 100,
      abandon: () => stop && profile === true,
    };
    let kind = 'pending';
    const waiting = boundedAwait(tool, options).then((result) => {
      kind = result.kind;
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      stop = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(toolSettled).toBe(false);
      expect(kind).toBe('pending');
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      expect(toolSettled).toBe(true);
      expect(kind).toBe('value');
    } finally {
      await Promise.race([waiting, vi.advanceTimersByTimeAsync(120_000)]);
    }
  });
});

describe('flagged lease ends at the cancel deadline', () => {
  it('listExpiredLeases selects a flagged run at cancel_deadline_at', () => {
    const captured = captureStore();
    captured.store.listExpiredLeases(5_000);
    const query = captured.queries[0] ?? '';
    expect(query.length).toBeGreaterThan(0);
    assertFlaggedLeaseEnd(query);
  });

  it('nextLeaseExpiry wakes at cancel_deadline_at when that is earlier than the lease', () => {
    const captured = captureStore();
    captured.store.nextLeaseExpiry();
    const query = captured.queries[0] ?? '';
    expect(query.length).toBeGreaterThan(0);
    assertFlaggedLeaseEnd(query);
  });
});
