import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import {
  CatalogQueryError,
  catalogGetTypeParser,
  createCatalogDb,
  toCatalogQueryError,
  type PgClientLike,
} from '../../src/catalog/db';

// pg-cloudflare cancels its read loop when the socket closes, and pg.Client
// re-emits that as an 'error' event after end(). Seen live against Postgres.
class ClosingClient extends EventEmitter implements PgClientLike {
  connected = 0;
  queries: string[] = [];
  async connect(): Promise<void> {
    this.connected += 1;
  }
  async query(config: { text: string; values: unknown[] }): Promise<{ rows: Record<string, unknown>[] }> {
    this.queries.push(config.text);
    return { rows: [{ one: 1 }] };
  }
  async end(): Promise<void> {
    setTimeout(() => this.emit('error', new Error('Stream was cancelled.')), 0);
  }
}

describe('catalog db client', () => {
  it('uses the catalog parsers for numeric and date', () => {
    expect(catalogGetTypeParser(1700, 'text')('8.60')).toBe(8.6);
    expect(catalogGetTypeParser(1082, 'text')('2026-09-01')).toBe('2026-09-01');
  });

  it('keeps the pg defaults for every other type', () => {
    expect(catalogGetTypeParser(23, 'text')('42')).toBe(42); // int4
    expect(catalogGetTypeParser(16, 'text')('t')).toBe(true); // bool
    expect(catalogGetTypeParser(3802, 'text')('{"a":1}')).toEqual({ a: 1 }); // jsonb
    expect(catalogGetTypeParser(1009, 'text')('{a,b}')).toEqual(['a', 'b']); // text[]
  });

  it('classifies a client or statement timeout as timeout', () => {
    expect(toCatalogQueryError(new Error('Query read timeout')).kind).toBe('timeout');
    expect(toCatalogQueryError(new Error('Connection terminated due to connection timeout')).kind).toBe('timeout');
    expect(toCatalogQueryError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })).kind)
      .toBe('timeout');
  });

  it('classifies every other failure as db_error', () => {
    const err = toCatalogQueryError(new Error('permission denied for materialized view llm_products'));
    expect(err).toBeInstanceOf(CatalogQueryError);
    expect(err.kind).toBe('db_error');
    expect(err.message).toContain('permission denied');
    expect(toCatalogQueryError('boom').kind).toBe('db_error');
  });

  it('passes an existing CatalogQueryError through', () => {
    const original = new CatalogQueryError('timeout', 'slow');
    expect(toCatalogQueryError(original)).toBe(original);
  });

  it('connects once per CatalogDb, however many queries run', async () => {
    const client = new ClosingClient();
    const db = createCatalogDb('postgres://x', () => client);
    await Promise.all([db.query({ text: 'SELECT 1', values: [] }), db.query({ text: 'SELECT 2', values: [] })]);
    expect(client.connected).toBe(1);
    expect(client.queries).toEqual(['SELECT 1', 'SELECT 2']);
    await db.close();
  });

  it('listens for the socket error pg emits after close, so it is not unhandled', async () => {
    const client = new ClosingClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = createCatalogDb('postgres://x', () => client);
    await db.query({ text: 'SELECT 1', values: [] });
    await db.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(client.listenerCount('error')).toBe(1);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('logs a client error that arrives while the connection is open', async () => {
    const client = new ClosingClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = createCatalogDb('postgres://x', () => client);
    await db.query({ text: 'SELECT 1', values: [] });
    client.emit('error', new Error('connection reset'));
    expect(String(log.mock.calls[0]?.[0])).toContain('catalog_db_client_error');
    log.mockRestore();
  });
});

