// Read-only catalog access through Hyperdrive (spec 2026-10-03 §5). The
// Worker connects as a login in role chat_catalog_read, which holds SELECT on
// llm_products and llm_evaluations only. The password lives in the Hyperdrive
// config, never in Worker code. One CatalogDb serves one tool call: the
// caller closes it in `finally`.

import pg from 'pg';
import { CATALOG_TEXT_PARSERS } from './pg_types';
import { logEvent } from '../llm/log';

export interface SqlQuery {
  text: string;
  values: unknown[];
}

export interface CatalogDb {
  query<Row extends Record<string, unknown>>(q: SqlQuery): Promise<Row[]>;
  close(): Promise<void>;
}

export type CatalogQueryErrorKind = 'timeout' | 'db_error';

export class CatalogQueryError extends Error {
  readonly kind: CatalogQueryErrorKind;

  constructor(kind: CatalogQueryErrorKind, message: string) {
    super(message);
    this.name = 'CatalogQueryError';
    this.kind = kind;
  }
}

// The role sets statement_timeout = 5s. This client-side limit is the backstop.
const CLIENT_TIMEOUT_MS = 6_000;
const STATEMENT_TIMEOUT_CODE = '57014';

export function toCatalogQueryError(err: unknown): CatalogQueryError {
  if (err instanceof CatalogQueryError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const code = err !== null && typeof err === 'object' && 'code' in err ? (err as { code: unknown }).code : undefined;
  const kind: CatalogQueryErrorKind = code === STATEMENT_TIMEOUT_CODE || /timeout/i.test(message) ? 'timeout' : 'db_error';
  return new CatalogQueryError(kind, message);
}

/** Sets the time of each later statement of the open transaction. */
export function statementTimeout(ms: number): SqlQuery {
  return { text: `SET LOCAL statement_timeout = '${Math.floor(ms)}ms'`, values: [] };
}

/**
 * Runs `work` in one read-only transaction, in which a statement gets at most `timeoutMs`, and
 * commits. When `work` throws, the transaction rolls back and the error propagates. With
 * `oneSnapshot`, every statement reads the same snapshot (repeatable read), so a later statement
 * reads the rows that an earlier one ranked.
 */
export async function inReadOnlyTransaction<T>(db: CatalogDb, timeoutMs: number, work: () => Promise<T>, oneSnapshot = false): Promise<T> {
  await db.query({ text: `BEGIN READ ONLY${oneSnapshot ? ' ISOLATION LEVEL REPEATABLE READ' : ''}; ${statementTimeout(timeoutMs).text}`, values: [] });
  try {
    const value = await work();
    await db.query({ text: 'COMMIT', values: [] });
    return value;
  } catch (err) {
    await db.query({ text: 'ROLLBACK', values: [] }).catch(() => undefined);
    throw err;
  }
}

export function catalogGetTypeParser(oid: number, format?: string): (text: string) => unknown {
  const parser = CATALOG_TEXT_PARSERS[oid];
  if (parser !== undefined) return parser;
  return pg.types.getTypeParser(oid, format === 'binary' ? 'binary' : 'text') as (text: string) => unknown;
}

// The part of pg.Client the catalog uses. Tests pass a fake.
export interface PgClientLike {
  connect(): Promise<unknown>;
  query(config: { text: string; values: unknown[] }): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<unknown>;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export type PgClientFactory = (config: pg.ClientConfig) => PgClientLike;

const defaultClientFactory: PgClientFactory = (config) => new pg.Client(config);

export function createCatalogDb(connectionString: string, makeClient: PgClientFactory = defaultClientFactory): CatalogDb {
  let client: PgClientLike | undefined;
  let connecting: Promise<PgClientLike> | undefined;
  let closing = false;

  const connect = (): Promise<PgClientLike> => {
    connecting ??= (async () => {
      const next = makeClient({
        connectionString,
        connectionTimeoutMillis: CLIENT_TIMEOUT_MS,
        query_timeout: CLIENT_TIMEOUT_MS,
        types: { getTypeParser: catalogGetTypeParser } as unknown as pg.CustomTypesConfig,
      });
      // pg.Client re-emits socket errors as 'error' events. Without a listener,
      // the one that pg-cloudflare raises after end() ("Stream was cancelled")
      // becomes an unhandled rejection. A failed query still rejects its promise.
      next.on('error', (err) => {
        if (closing) return;
        logEvent('catalog_db_client_error', { code: err.name });
      });
      client = next;
      await next.connect();
      return next;
    })();
    return connecting;
  };

  return {
    async query<Row extends Record<string, unknown>>(q: SqlQuery): Promise<Row[]> {
      try {
        const connected = await connect();
        const result = await connected.query({ text: q.text, values: q.values });
        return result.rows as Row[];
      } catch (err) {
        throw toCatalogQueryError(err);
      }
    },
    async close(): Promise<void> {
      if (client === undefined) return;
      closing = true;
      try {
        await client.end();
      } catch {
        // The connection is already gone. Nothing to release.
      }
    },
  };
}
