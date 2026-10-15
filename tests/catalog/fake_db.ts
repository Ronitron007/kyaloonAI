import type { CatalogDb, SqlQuery } from '../../src/catalog/db';

type Row = Record<string, unknown>;

// Serves llm_products rows and llm_evaluations rows by the view the SQL names,
// or the rows that `respond` gives for each query, and records every query.
// Tests never open a real connection (spec T-K4).
export function fakeCatalogDb(views: { products?: Row[]; evaluations?: Row[]; error?: Error; respond?: (q: SqlQuery) => Row[] }) {
  const queries: SqlQuery[] = [];
  let closed = false;
  const db: CatalogDb = {
    async query<R extends Record<string, unknown>>(q: SqlQuery): Promise<R[]> {
      queries.push(q);
      if (views.error !== undefined) throw views.error;
      if (views.respond !== undefined) return views.respond(q) as R[];
      const rows = q.text.includes('public.llm_evaluations') ? views.evaluations ?? [] : views.products ?? [];
      return rows as R[];
    },
    async close(): Promise<void> {
      closed = true;
    },
  };
  return { db, queries, isClosed: () => closed };
}
