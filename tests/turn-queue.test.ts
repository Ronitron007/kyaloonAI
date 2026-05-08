import { describe, it, expect } from 'vitest';
import { TurnQueue } from '../src/durable-objects/turn-queue';

describe('TurnQueue', () => {
  it('runs a single enqueued fn and returns its value', async () => {
    const q = new TurnQueue();
    const result = await q.enqueue('req-1', async () => 42);
    expect(result).toEqual({ status: 'completed', value: 42 });
  });

  it('serializes two concurrent enqueues in submission order', async () => {
    const q = new TurnQueue();
    const log: string[] = [];

    const a = q.enqueue('a', async () => {
      log.push('a-start');
      await new Promise((r) => setTimeout(r, 10));
      log.push('a-end');
      return 'a';
    });
    const b = q.enqueue('b', async () => {
      log.push('b-start');
      log.push('b-end');
      return 'b';
    });

    await Promise.all([a, b]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('reset() advances generation; turns from older generation become stale', async () => {
    const q = new TurnQueue();
    let inFlightStarted = false;
    let inFlightFinished = false;

    const inFlight = q.enqueue('a', async () => {
      inFlightStarted = true;
      await new Promise((r) => setTimeout(r, 20));
      inFlightFinished = true;
      return 'a';
    });

    const stale = q.enqueue('b', async () => 'b-should-not-run');

    await new Promise((r) => setTimeout(r, 5));
    expect(inFlightStarted).toBe(true);

    q.reset();
    const inFlightResult = await inFlight;
    const staleResult = await stale;

    expect(inFlightFinished).toBe(true);
    expect(inFlightResult).toEqual({ status: 'completed', value: 'a' });
    expect(staleResult).toEqual({ status: 'stale' });
  });

  it('rethrows when fn throws; cleanup still runs (next enqueue proceeds)', async () => {
    const q = new TurnQueue();
    const err = new Error('boom');

    await expect(q.enqueue('a', async () => { throw err; })).rejects.toBe(err);

    const after = await q.enqueue('b', async () => 'b');
    expect(after).toEqual({ status: 'completed', value: 'b' });
    expect(q.isActive).toBe(false);
    expect(q.activeRequestId).toBeNull();
  });

  it('activeRequestId reflects in-flight request', async () => {
    const q = new TurnQueue();
    let observed: string | null = null;

    const p = q.enqueue('xyz', async () => {
      observed = q.activeRequestId;
      return null;
    });
    await p;
    expect(observed).toBe('xyz');
    expect(q.activeRequestId).toBeNull();
  });

  it('waitForIdle resolves once queue is drained', async () => {
    const q = new TurnQueue();
    void q.enqueue('a', async () => new Promise((r) => setTimeout(r, 10)));
    void q.enqueue('b', async () => new Promise((r) => setTimeout(r, 10)));
    await q.waitForIdle();
    expect(q.isActive).toBe(false);
  });
});
