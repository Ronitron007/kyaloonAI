// Read-only catalog access through Hyperdrive (spec 2026-10-03 §5). The
// Worker connects as a login in role chat_catalog_read, which holds SELECT on
// llm_products and llm_evaluations only. The password lives in the Hyperdrive
// config, never in Worker code. One CatalogDb serves one tool call: the
// caller closes it in `finally`.

import pg from 'pg';
import { CATALOG_TEXT_PARSERS } from './pg_types';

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

export function catalogGetTypeParser(oid: number, format?: string): (text: string) => unknown {
  const parser = CATALOG_TEXT_PARSERS[oid];
  if (parser !== undefined) return parser;
  return pg.types.getTypeParser(oid, format === 'binary' ? 'binary' : 'text') as (text: string) => unknown;
}

export function createCatalogDb(connectionString: string): CatalogDb {
  let client: pg.Client | undefined;
  let connecting: Promise<pg.Client> | undefined;

  const connect = (): Promise<pg.Client> => {
    connecting ??= (async () => {
      const next = new pg.Client({
        connectionString,
        connectionTimeoutMillis: CLIENT_TIMEOUT_MS,
        query_timeout: CLIENT_TIMEOUT_MS,
        types: { getTypeParser: catalogGetTypeParser } as unknown as pg.CustomTypesConfig,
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
        const result = await connected.query<Row>({ text: q.text, values: q.values });
        return result.rows;
      } catch (err) {
        throw toCatalogQueryError(err);
      }
    },
    async close(): Promise<void> {
      if (client === undefined) return;
      try {
        await client.end();
      } catch {
        // The connection is already gone. Nothing to release.
      }
    },
  };
}
