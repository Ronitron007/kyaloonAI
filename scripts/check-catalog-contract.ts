// Live check of the catalog contract (spec 2026-10-03 §7, check 3).
//
// Usage:
//   pnpm check:catalog-contract
//
// Env: CATALOG_CONTRACT_DATABASE_URL — the chat_catalog_staging login on the
// Supabase session pooler (GitHub runners are IPv4-only). For each relation it
// runs SELECT <contract columns> ... LIMIT 0. A missing column or a lost grant
// on chat_catalog_read fails the query, and the script exits 1.

import pg from 'pg';
import { CATALOG_CONTRACT, selectList } from '../src/catalog/contract';

export interface ContractQuery {
    view: keyof typeof CATALOG_CONTRACT;
    text: string;
}

export function contractQueries(): ContractQuery[] {
    return (Object.keys(CATALOG_CONTRACT) as Array<keyof typeof CATALOG_CONTRACT>).map((view) => ({
        view,
        text: `SELECT ${selectList(CATALOG_CONTRACT[view])} FROM public.${view} LIMIT 0`,
    }));
}

export async function checkContract(run: (text: string) => Promise<void>): Promise<string[]> {
    const failures: string[] = [];
    for (const query of contractQueries()) {
        try {
            await run(query.text);
        } catch (err) {
            failures.push(`${query.view}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return failures;
}

async function main(): Promise<number> {
    const connectionString = process.env.CATALOG_CONTRACT_DATABASE_URL;
    if (connectionString === undefined || connectionString.trim() === '') {
        console.error('CATALOG_CONTRACT_DATABASE_URL is not set. Set the GitHub secret (owner step 0, item 5).');
        return 1;
    }

    // The pooler needs TLS. The Supabase CA is not pinned here, and the login is read-only.
    const client = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false } });
    await client.connect();
    try {
        const failures = await checkContract(async (text) => {
            await client.query(text);
        });
        if (failures.length > 0) {
            for (const failure of failures) console.error(`contract broken: ${failure}`);
            return 1;
        }
        const columns = contractQueries().map((q) => `${q.view} ${CATALOG_CONTRACT[q.view].length}`).join(', ');
        console.log(`ok: catalog contract holds (${columns} columns)`);
        return 0;
    } finally {
        await client.end();
    }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main()
        .then((code) => process.exit(code))
        .catch((err) => {
            console.error(err instanceof Error ? err.message : String(err));
            process.exit(1);
        });
}
