# Data Layer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Echo-chat persists end-to-end with reconnect-resume, two windows on the same chat see each other's messages, and per-user throttle works — no LLM yet.

**Architecture:** ChatDO becomes hibernation-safe (`acceptWebSocket`), reads `user_id` from the URL and lazy-creates `chat_meta` on first connect. UserDO becomes a real RPC service (profile, chat index, throttle) using single-statement atomic SQL (`json_patch`, `INSERT … ON CONFLICT`, `INSERT OR IGNORE`) instead of `blockConcurrencyWhile`. Migration runner gets transactional rollback. New `src/wire/frames.ts` is the single source of truth for the WS protocol.

**Tech Stack:** TypeScript (strict), Workers, Durable Objects (SQLite, hibernated WS), Drizzle ORM (`drizzle-orm/durable-sqlite`), Hono, Vitest with `@cloudflare/vitest-pool-workers`.

**Linear:** [KYA-82](https://linear.app/kyaloon/issue/KYA-82), [KYA-83](https://linear.app/kyaloon/issue/KYA-83), [KYA-70](https://linear.app/kyaloon/issue/KYA-70), [KYA-74](https://linear.app/kyaloon/issue/KYA-74).

**Spec reference:** `docs/superpowers/specs/2026-05-02-data-layer-design.md`. The master design (`2026-05-01-cloudflare-migration-design.md`) is the architectural source of truth.

---

## File structure (what this plan creates/modifies)

```
kyaloonAI/
├─ src/
│  ├─ database/
│  │  ├─ migrate.ts                          ← MODIFY: ctx-based signature, transaction wrapper, drop SqlExec type
│  │  ├─ migrations-list.ts                  ← MODIFY: add 0001_messages_turn_id
│  │  ├─ migrations/
│  │  │  └─ 0001_messages_turn_id.sql        ← CREATE: ALTER TABLE + partial UNIQUE index
│  │  └─ schemas/
│  │     └─ chat.ts                          ← MODIFY: add turn_id column to messages
│  ├─ durable-objects/
│  │  ├─ chat.ts                             ← REWRITE: hibernation-safe upgrade, lazy init, message handlers
│  │  └─ user.ts                             ← REWRITE: real RPC methods + alarm
│  ├─ index.ts                               ← MODIFY: throttle middleware, drop x-user-id header injection
│  └─ wire/
│     └─ frames.ts                           ← CREATE: frame types + parser + builder + ErrorCode enum
└─ tests/
   ├─ migrate.test.ts                        ← MODIFY: signature update + new transactional test
   ├─ do-init.test.ts                        ← (no change — DO constructor signature update is internal)
   ├─ routing.test.ts                        ← MODIFY: throttle middleware test, header-removal regression, handshake survival
   ├─ wire-frames.test.ts                    ← CREATE: parser + builder unit tests
   ├─ user-do.test.ts                        ← CREATE: all UserDO RPC tests
   └─ chat-ws.test.ts                        ← CREATE: all ChatDO message handler tests via runInDurableObject
```

**Boundaries:**
- **Schemas + migrations** own SQL surface; nothing else writes DDL.
- **`src/wire/frames.ts`** owns WS frame types + parsing/serialization; ChatDO never JSON-stringifies a frame inline.
- **UserDO** owns profile/chat-index/throttle SQL; never directly touched by Worker — always via RPC.
- **ChatDO** owns `messages` + `chat_meta` SQL and the WS lifecycle; never touches UserDO state directly.
- **`src/index.ts`** is stateless routing + throttle middleware; never holds state.

---

## Task 1: Create the implementation branch

**Pre-condition:** Plan 1 PR ([apps#1](https://github.com/) — actual URL filled in by `gh pr list`) merged to `main`.

**Files:** none.

- [ ] **Step 1.1: Verify Plan 1 PR is merged**

```bash
cd /Users/rohanmalik/kyaloonAI
gh pr list --state merged --search "KYA-72 KYA-73 KYA-69" --limit 1
```

Expected: one merged PR (or run `gh pr view 1` and check `state: MERGED`). If still OPEN, **stop** — wait for merge before proceeding.

- [ ] **Step 1.2: Rebase the spec branch onto main, then rename to the implementation branch**

```bash
git fetch origin
git checkout rohan/cf-data-layer-spec
git rebase origin/main
git branch -m rohan/cf-data-layer
```

Expected: clean rebase (the spec doc + this plan are pure additions; no conflicts with Plan 1's source code).

- [ ] **Step 1.3: Push the new branch (no PR yet)**

```bash
git push -u origin rohan/cf-data-layer
```

Expected: branch published. Linear ticket KYA-70 etc. can attach this PR later.

---

## Task 2: KYA-83 — Tighten SqlExec type

**Files:**
- Modify: `src/database/migrate.ts:13-18`

- [ ] **Step 2.1: Verify baseline (existing tests green)**

```bash
pnpm test
pnpm typecheck
```

Expected: all green.

- [ ] **Step 2.2: Replace the hand-rolled `SqlExec` with `Pick<SqlStorage, 'exec'>`**

Open `src/database/migrate.ts`. Replace lines 13-18 (the entire `type SqlExec = { … }` block) with:

```ts
type SqlExec = Pick<SqlStorage, 'exec'>;
```

`SqlStorage` is exported from `worker-configuration.d.ts` (the `@cloudflare/workers-types` ambient — already in scope via tsconfig `types`).

- [ ] **Step 2.3: Verify everything still passes**

```bash
pnpm test
pnpm typecheck
```

Expected: all green. The shape of `Pick<SqlStorage, 'exec'>.exec` is identical to what we had hand-rolled.

- [ ] **Step 2.4: Commit**

```bash
git add src/database/migrate.ts
git commit -m "refactor(KYA-83): tighten SqlExec to Pick<SqlStorage,'exec'>"
```

---

## Task 3: KYA-82 — Transactional migration runner

**Files:**
- Modify: `src/database/migrate.ts` (signature + transaction wrap)
- Modify: `src/durable-objects/chat.ts:8-9` (call site)
- Modify: `src/durable-objects/user.ts:8-9` (call site)
- Modify: `tests/migrate.test.ts` (signature update)
- Modify: `tests/do-init.test.ts` (no functional change but verify still-green)
- Create: `tests/migrate-tx.test.ts` (new transactional rollback test)

- [ ] **Step 3.1: Write the failing transactional rollback test**

Create `tests/migrate-tx.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import { applyMigrations, type Migration } from '../src/database/migrate';

// Two-statement migration where stmt 2 is intentionally invalid.
// If the wrapper transactions correctly, stmt 1's table must NOT exist after
// failure (rollback). And re-running must NOT throw "table already exists".
const FIXTURE: readonly Migration[] = [
  {
    id: 1,
    name: 'fixture_partial_fail',
    sql:
      `CREATE TABLE fixture_a (x INTEGER PRIMARY KEY);` +
      `--> statement-breakpoint` +
      `CREATE TABLE fixture_a (x INTEGER PRIMARY KEY);`, // duplicate → fails
  },
];

describe('applyMigrations transactional behavior', () => {
  it('rolls back the entire migration if any statement fails', async () => {
    const id = env.USER_DO.idFromName('mig-tx-test-1');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      // First attempt — must throw.
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow();

      // The successful CREATE TABLE from stmt 1 must have been rolled back.
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='fixture_a'")
        .toArray();
      expect(tables).toHaveLength(0);

      // The migration tracking row must NOT have been inserted.
      const tracked = ctx.storage.sql
        .exec("SELECT id FROM _sql_schema_migrations WHERE id=1 AND name='fixture_partial_fail'")
        .toArray();
      expect(tracked).toHaveLength(0);
    });
  });

  it('re-running after a failure does not produce "already exists" errors', async () => {
    const id = env.USER_DO.idFromName('mig-tx-test-2');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_instance, ctx) => {
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow();
      // Second attempt should still throw the same SQL error (duplicate),
      // NOT "table fixture_a already exists" (which would mean stmt 1 leaked).
      expect(() => applyMigrations(ctx, FIXTURE)).toThrow(/(duplicate|already)/i);
      const tables = ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='fixture_a'")
        .toArray();
      expect(tables).toHaveLength(0);
    });
  });
});
```

- [ ] **Step 3.2: Run the new test — expect FAIL (signature mismatch)**

```bash
pnpm test tests/migrate-tx.test.ts
```

Expected: TypeScript / runtime error — `applyMigrations` currently takes `sql: SqlExec`, not `ctx`.

- [ ] **Step 3.3: Update `applyMigrations` signature + add transaction wrapper**

Replace `src/database/migrate.ts` entirely:

```ts
// Thin wrapper around DO SQLite. Applies a list of (id, sql) migrations in order,
// tracking applied ids in `_sql_schema_migrations`. Idempotent: re-running with
// the same list applies nothing. Each migration is wrapped in a storage transaction
// so partial failure rolls back cleanly. Returns the number of migrations applied.
//
// PRAGMA user_version is not supported on DO SQLite, so we maintain our own table.

export interface Migration {
  id: number;       // dense 1..N
  name: string;     // for debugging
  sql: string;
}

export function applyMigrations(ctx: DurableObjectState, migrations: readonly Migration[]): number {
  const sql = ctx.storage.sql;

  // Tracking table.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Highest applied id.
  const row = sql.exec(
    'SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations',
  ).one();
  const version = Number(row['version'] ?? 0);

  let applied = 0;
  for (const m of migrations) {
    if (m.id <= version) continue;
    // Atomic per migration: body + tracking-row INSERT inside one transaction.
    // Drizzle-generated SQL contains multiple statements separated by
    // `--> statement-breakpoint`. Split + exec each (DO SQLite's exec runs one stmt).
    ctx.storage.transactionSync(() => {
      for (const stmt of m.sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) {
        sql.exec(stmt);
      }
      sql.exec(
        'INSERT INTO _sql_schema_migrations (id, name) VALUES (?, ?)',
        m.id, m.name,
      );
    });
    applied += 1;
  }
  return applied;
}
```

Note: `transactionSync` (not `transaction`). The migration loop is fully synchronous (`sql.exec` is sync), and `transactionSync` matches that — `transaction` is for async closures.

- [ ] **Step 3.4: Update both DO constructors to pass `ctx`**

Replace lines 8-10 of `src/durable-objects/chat.ts`:

```ts
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
```

Replace lines 8-10 of `src/durable-objects/user.ts` identically.

- [ ] **Step 3.5: Update `tests/migrate.test.ts` to pass `ctx` instead of `ctx.storage.sql`**

Open `tests/migrate.test.ts`. Find the two `applyMigrations(ctx.storage.sql, migrations)` calls and replace with `applyMigrations(ctx, migrations)`.

- [ ] **Step 3.6: Run all tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: all green, including the new `migrate-tx.test.ts`.

- [ ] **Step 3.7: Commit**

```bash
git add src/database/migrate.ts src/durable-objects/ tests/migrate.test.ts tests/migrate-tx.test.ts
git commit -m "feat(KYA-82): wrap each migration in transactionSync; ctx-based signature"
```

---

## Task 4: Schema delta — turn_id column + migration 0001

**Files:**
- Modify: `src/database/schemas/chat.ts` (add `turn_id` column to `messages`)
- Create: `src/database/migrations/0001_messages_turn_id.sql`
- Modify: `src/database/migrations-list.ts` (append 0001 entry)
- Modify: `tests/do-init.test.ts` (add `turn_id` to expected columns assertion)

- [ ] **Step 4.1: Add `turn_id` to the Drizzle schema**

In `src/database/schemas/chat.ts`, change the `messages` definition. Replace the table-definition block with:

```ts
import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    seq: integer('seq').notNull().unique(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content_json: text('content_json').notNull(),
    created_at: integer('created_at').notNull(),
    turn_id: text('turn_id'),
  },
  (t) => [
    uniqueIndex('messages_turn_id_unique')
      .on(t.turn_id)
      .where(sql`${t.turn_id} IS NOT NULL`),
  ],
);
```

Add to the imports at the top: `import { sql } from 'drizzle-orm';`. The `chatMeta` table definition + the type exports stay unchanged.

- [ ] **Step 4.2: Generate the migration via drizzle-kit**

```bash
pnpm db:generate
```

Expected: writes `src/database/migrations/0001_<some-name>.sql`. Inspect it:

```bash
ls src/database/migrations/
cat src/database/migrations/0001_*.sql
```

Should contain something like:
```sql
ALTER TABLE `messages` ADD `turn_id` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_turn_id_unique` ON `messages` (`turn_id`) WHERE turn_id IS NOT NULL;
```

If the generated SQL differs cosmetically (e.g. no statement-breakpoint between the two), that's fine — the runner handles both.

- [ ] **Step 4.3: Rename to a descriptive filename + update `_journal.json`**

```bash
mv src/database/migrations/0001_*.sql src/database/migrations/0001_messages_turn_id.sql
```

Open `src/database/migrations/meta/_journal.json`. The newest entry will have a `tag` like `0001_<auto-generated>`. Edit it to `0001_messages_turn_id` to match the filename. Drizzle uses this when diffing for the next migration; mismatch causes spurious diffs.

- [ ] **Step 4.4: Append the migration to `migrations-list.ts`**

Open `src/database/migrations-list.ts`. Read the contents of `src/database/migrations/0001_messages_turn_id.sql`:

```bash
cat src/database/migrations/0001_messages_turn_id.sql
```

Then append to `migrations-list.ts` after the `M0001_INITIAL` constant:

```ts
const M0001_MESSAGES_TURN_ID = `<paste the body of 0001_messages_turn_id.sql here verbatim, including --> statement-breakpoint lines>`;

export const migrations: readonly Migration[] = [
  { id: 1, name: '0000_initial', sql: M0000_INITIAL },
  { id: 2, name: '0001_messages_turn_id', sql: M0001_MESSAGES_TURN_ID },
] as const;
```

Note: the existing constant in `migrations-list.ts` is `M0000_INITIAL` (matches file `0000_initial.sql`); the new constant `M0001_MESSAGES_TURN_ID` matches the file `0001_messages_turn_id.sql`. The migration `id` is dense (1 then 2), independent of the filename's leading zeros.

The `id: 2` value (not 1) is important — `_sql_schema_migrations` uses dense incrementing IDs.

- [ ] **Step 4.5: Update do-init.test.ts to assert `turn_id` column exists on messages**

Open `tests/do-init.test.ts`. In the ChatDO test block, add an assertion after the existing tables check:

```ts
const cols = ctx.storage.sql
  .exec("PRAGMA table_info('messages')")
  .toArray()
  .map((r) => r['name']);
expect(cols).toEqual(expect.arrayContaining(['id', 'seq', 'role', 'content_json', 'created_at', 'turn_id']));
```

- [ ] **Step 4.6: Run all tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: all green. The migration is applied on cold start of every fresh DO; the new column is queryable.

- [ ] **Step 4.7: Commit**

```bash
git add src/database/schemas/chat.ts src/database/migrations/ src/database/migrations-list.ts tests/do-init.test.ts
git commit -m "feat: add turn_id column to messages (migration 0001)"
```

---

## Task 5: KYA-70 — UserDO precondition: verify json_patch is available

**Files:**
- Create: `tests/user-do.test.ts` (new — first test verifies the SQLite version supports json_patch)

This is a defensive precondition. Spec §11 calls out `json_patch` SQLite version as an open question; we resolve it by testing.

- [ ] **Step 5.1: Write the precondition test**

Create `tests/user-do.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';

describe('UserDO SQLite preconditions', () => {
  it('json_patch is available and behaves per RFC 7396', async () => {
    const id = env.USER_DO.idFromName('precond-json-patch');
    const stub = env.USER_DO.get(id);

    await runInDurableObject(stub, async (_, ctx) => {
      // Patch a key:
      const r1 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1,"b":2}', '{"b":3}') AS r`).one();
      expect(JSON.parse(String(r1['r']))).toEqual({ a: 1, b: 3 });

      // Add a key:
      const r2 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1}', '{"c":4}') AS r`).one();
      expect(JSON.parse(String(r2['r']))).toEqual({ a: 1, c: 4 });

      // Remove a key (RFC 7396: null removes):
      const r3 = ctx.storage.sql
        .exec(`SELECT json_patch('{"a":1,"b":2}', '{"b":null}') AS r`).one();
      expect(JSON.parse(String(r3['r']))).toEqual({ a: 1 });
    });
  });
});
```

- [ ] **Step 5.2: Run the test**

```bash
pnpm test tests/user-do.test.ts
```

Expected: PASS. If it fails (function unavailable), STOP — the spec's fallback (read-then-write under `blockConcurrencyWhile`) needs to be applied to all of Task 6 and revise Task 7. (Confirm this with `select sqlite_version()` and look for json1 build flag.)

- [ ] **Step 5.3: Commit**

```bash
git add tests/user-do.test.ts
git commit -m "test(KYA-70): json_patch availability precondition"
```

---

## Task 6: KYA-70 — `getProfile` RPC

**Files:**
- Modify: `src/durable-objects/user.ts` (add `getProfile` method)
- Modify: `tests/user-do.test.ts` (add `getProfile` tests)

- [ ] **Step 6.1: Write the failing tests**

Append to `tests/user-do.test.ts`:

```ts
describe('UserDO.getProfile', () => {
  it('lazy-materializes the profile on first call', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-1'));
    const p = await stub.getProfile('user-getp-1');
    expect(p.id).toBe(1);
    expect(p.user_id).toBe('user-getp-1');
    expect(JSON.parse(p.data_json)).toEqual({});
    expect(p.last_updated_at).toBeGreaterThan(0);
  });

  it('returns the same row on subsequent calls without a user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-2'));
    const first = await stub.getProfile('user-getp-2');
    const second = await stub.getProfile();
    expect(second.user_id).toBe(first.user_id);
    expect(second.last_updated_at).toBe(first.last_updated_at);
  });

  it('throws when user_id arg disagrees with stored row', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-3'));
    await stub.getProfile('user-getp-3');
    await expect(stub.getProfile('different-user')).rejects.toThrow(/mismatched user_id/);
  });

  it('throws when called with no row and no user_id arg', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('getp-4'));
    await expect(stub.getProfile()).rejects.toThrow(/user_id required/);
  });
});
```

- [ ] **Step 6.2: Run the tests — expect FAIL (method doesn't exist or stub returns empty)**

```bash
pnpm test tests/user-do.test.ts
```

Expected: failures (UserDO.getProfile undefined, OR returns wrong shape).

- [ ] **Step 6.3: Implement `getProfile`**

Open `src/durable-objects/user.ts`. Replace the file with:

```ts
import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';
import type { Profile } from '../database/schemas/user';

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }

  async getProfile(user_id?: string): Promise<Profile> {
    const sql = this.ctx.storage.sql;
    const existing = sql.exec('SELECT * FROM profile WHERE id = 1').toArray();
    if (existing.length > 0) {
      const row = existing[0]!;
      if (user_id !== undefined && row['user_id'] !== user_id) {
        throw new Error(`mismatched user_id (stored=${row['user_id']}, given=${user_id})`);
      }
      return row as unknown as Profile;
    }
    if (user_id === undefined) {
      throw new Error('user_id required for first getProfile call');
    }
    const now = Date.now();
    sql.exec(
      'INSERT INTO profile (id, user_id, last_updated_at) VALUES (1, ?, ?)',
      user_id, now,
    );
    return sql.exec('SELECT * FROM profile WHERE id = 1').one() as unknown as Profile;
  }

  // Phase 3 stub kept until Task 8 replaces it.
  async listChats(): Promise<Array<{ chat_id: string; title: string | null; last_msg_at: number }>> {
    return [];
  }
}
```

Note: the `as unknown as Profile` cast bridges DO SQLite's row shape (`Record<string, unknown>`) to the Drizzle-inferred `Profile` type. Drizzle's `$inferSelect` doesn't run against the raw SQL exec API — only against `db.select()` builder calls. We keep the cast minimal.

- [ ] **Step 6.4: Run tests — expect PASS**

```bash
pnpm test tests/user-do.test.ts
```

Expected: 4 tests pass plus the precondition test from Task 5.

- [ ] **Step 6.5: Commit**

```bash
git add src/durable-objects/user.ts tests/user-do.test.ts
git commit -m "feat(KYA-70): UserDO.getProfile (lazy materialize)"
```

---

## Task 7: KYA-70 — `updateProfile` RPC (atomic json_patch)

**Files:**
- Modify: `src/durable-objects/user.ts` (add `updateProfile`)
- Modify: `tests/user-do.test.ts` (add tests)

- [ ] **Step 7.1: Write the failing tests**

Append to `tests/user-do.test.ts`:

```ts
describe('UserDO.updateProfile', () => {
  it('shallow-merges patch into data_json', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-1'));
    await stub.getProfile('user-up-1');
    const r1 = await stub.updateProfile({ age: 30, gender: 'male' }, 'chat-A');
    expect(JSON.parse(r1.data_json)).toEqual({ age: 30, gender: 'male' });
    expect(r1.last_updated_by).toBe('chat-A');

    const r2 = await stub.updateProfile({ age: 31 });
    expect(JSON.parse(r2.data_json)).toEqual({ age: 31, gender: 'male' });
  });

  it('removes a key when set to null per RFC 7396', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-2'));
    await stub.getProfile('user-up-2');
    await stub.updateProfile({ age: 40, gender: 'female' });
    const r = await stub.updateProfile({ gender: null });
    expect(JSON.parse(r.data_json)).toEqual({ age: 40 });
  });

  it('two parallel updates with disjoint keys both land', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-3'));
    await stub.getProfile('user-up-3');
    await Promise.all([
      stub.updateProfile({ a: 1 }),
      stub.updateProfile({ b: 2 }),
    ]);
    const r = await stub.getProfile();
    expect(JSON.parse(r.data_json)).toEqual({ a: 1, b: 2 });
  });

  it('bumps last_updated_at on each call', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('up-4'));
    const p0 = await stub.getProfile('user-up-4');
    await new Promise((r) => setTimeout(r, 5));
    const p1 = await stub.updateProfile({ x: 1 });
    expect(p1.last_updated_at).toBeGreaterThan(p0.last_updated_at);
  });
});
```

- [ ] **Step 7.2: Run tests — expect FAIL**

```bash
pnpm test tests/user-do.test.ts
```

Expected: `updateProfile` undefined.

- [ ] **Step 7.3: Implement `updateProfile`**

Add to `src/durable-objects/user.ts` (inside the class, after `getProfile`):

```ts
  async updateProfile(patch: Record<string, unknown>, by_chat_id?: string): Promise<Profile> {
    const sql = this.ctx.storage.sql;
    // Lazy-init defense: if no row exists, this throws. Caller must getProfile() first.
    const exists = sql.exec('SELECT id FROM profile WHERE id = 1').toArray();
    if (exists.length === 0) {
      throw new Error('updateProfile called before getProfile (no row to merge into)');
    }
    const now = Date.now();
    // Single atomic statement: json_patch does the RFC 7396 shallow merge.
    sql.exec(
      `UPDATE profile
         SET data_json       = json_patch(data_json, ?),
             last_updated_at = ?,
             last_updated_by = ?
       WHERE id = 1`,
      JSON.stringify(patch), now, by_chat_id ?? null,
    );
    return sql.exec('SELECT * FROM profile WHERE id = 1').one() as unknown as Profile;
  }
```

- [ ] **Step 7.4: Run tests — expect PASS**

```bash
pnpm test tests/user-do.test.ts
```

Expected: all UserDO tests green.

- [ ] **Step 7.5: Commit**

```bash
git add src/durable-objects/user.ts tests/user-do.test.ts
git commit -m "feat(KYA-70): UserDO.updateProfile (atomic json_patch merge)"
```

---

## Task 8: KYA-70 — `addChat` + `listChats`

**Files:**
- Modify: `src/durable-objects/user.ts` (add `addChat`, replace stub `listChats`)
- Modify: `tests/user-do.test.ts` (add tests)

- [ ] **Step 8.1: Write the failing tests**

Append to `tests/user-do.test.ts`:

```ts
describe('UserDO.addChat + listChats', () => {
  it('addChat inserts and listChats returns the row', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-1'));
    await stub.addChat('c-1', { title: 'first', last_msg_at: 1000 });
    const list = await stub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ chat_id: 'c-1', title: 'first', last_msg_at: 1000 });
    expect(list[0]!.created_at).toBeGreaterThan(0);
  });

  it('addChat is idempotent on chat_id and refreshes last_msg_at', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-2'));
    await stub.addChat('c-1', { title: 'first', last_msg_at: 1000 });
    await stub.addChat('c-1', { title: 'IGNORED-on-conflict', last_msg_at: 2000 });
    const list = await stub.listChats();
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('first');     // title only set on first insert
    expect(list[0]!.last_msg_at).toBe(2000);  // last_msg_at refreshed by upsert
  });

  it('listChats orders by last_msg_at desc', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('chats-3'));
    await stub.addChat('older', { last_msg_at: 100 });
    await stub.addChat('newer', { last_msg_at: 200 });
    await stub.addChat('newest', { last_msg_at: 300 });
    const list = await stub.listChats();
    expect(list.map((c) => c.chat_id)).toEqual(['newest', 'newer', 'older']);
  });
});
```

- [ ] **Step 8.2: Run tests — expect FAIL**

```bash
pnpm test tests/user-do.test.ts
```

Expected: `addChat` undefined; `listChats` returns `[]`.

- [ ] **Step 8.3: Implement `addChat` + replace `listChats`**

In `src/durable-objects/user.ts`, add `drizzle` imports at the top and add to the existing imports:

```ts
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { desc } from 'drizzle-orm';
import { userChats, type UserChat } from '../database/schemas/user';
```

Then replace the existing `listChats` stub and add `addChat`:

```ts
  async addChat(
    chat_id: string,
    opts?: { title?: string; last_msg_at?: number },
  ): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO user_chats (chat_id, title, last_msg_at, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET last_msg_at = excluded.last_msg_at`,
      chat_id, opts?.title ?? null, opts?.last_msg_at ?? now, now,
    );
  }

  async listChats(): Promise<UserChat[]> {
    const db = drizzle(this.ctx.storage);
    return db.select().from(userChats).orderBy(desc(userChats.last_msg_at));
  }
```

Note: the `Phase 3 stub` `listChats` from Plan 1 is fully replaced. Drop the stub's signature comment.

- [ ] **Step 8.4: Run tests — expect PASS**

```bash
pnpm test tests/user-do.test.ts
```

Expected: all green.

- [ ] **Step 8.5: Commit**

```bash
git add src/durable-objects/user.ts tests/user-do.test.ts
git commit -m "feat(KYA-70): UserDO.addChat (upsert) + listChats (real query)"
```

---

## Task 9: KYA-70 — `checkThrottle`

**Files:**
- Modify: `src/durable-objects/user.ts` (add `checkThrottle`)
- Modify: `tests/user-do.test.ts` (add tests)

- [ ] **Step 9.1: Write the failing tests**

Append to `tests/user-do.test.ts`:

```ts
describe('UserDO.checkThrottle', () => {
  it('returns ok:true and INSERTs a throttle event for normal traffic', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-1'));
    const r = await stub.checkThrottle();
    expect(r).toEqual({ ok: true });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one();
      expect(Number(rows['c'])).toBe(1);
    });
  });

  it('returns ok:false on the 101st call within 10 minutes', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-2'));
    for (let i = 0; i < 100; i++) {
      const r = await stub.checkThrottle();
      expect(r.ok).toBe(true);
    }
    const blocked = await stub.checkThrottle();
    expect(blocked).toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('does NOT INSERT a throttle event when blocked', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-3'));
    for (let i = 0; i < 100; i++) await stub.checkThrottle();
    const before = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
    await stub.checkThrottle();  // expected blocked
    const after = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
    expect(after).toBe(before);
  });

  it('blocks on the 1001st call within 24h (day window)', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('thr-4'));
    // Seed 1000 historical events spread across the last 24h, all outside the 10-min window:
    await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      const start = now - 86_300_000;  // ~23h 58m ago
      const step = 86_000_000 / 1000;  // ~23.9h spread
      for (let i = 0; i < 1000; i++) {
        const ts = Math.floor(start + i * step);
        ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', ts);
      }
    });
    const r = await stub.checkThrottle();
    expect(r).toEqual({ ok: false, reason: 'rate_limited' });
  });
});
```

- [ ] **Step 9.2: Run tests — expect FAIL**

```bash
pnpm test tests/user-do.test.ts
```

Expected: `checkThrottle` undefined.

- [ ] **Step 9.3: Implement `checkThrottle`**

Add to `src/durable-objects/user.ts` (inside the class):

```ts
  async checkThrottle(): Promise<{ ok: true } | { ok: false; reason: 'rate_limited' }> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();

    const minuteCount = Number(sql.exec(
      'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 600_000,
    ).one()['c']);
    if (minuteCount >= 100) return { ok: false, reason: 'rate_limited' };

    const dayCount = Number(sql.exec(
      'SELECT COUNT(*) AS c FROM throttle_events WHERE ts > ?', now - 86_400_000,
    ).one()['c']);
    if (dayCount >= 1000) return { ok: false, reason: 'rate_limited' };

    sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now);
    return { ok: true };
  }
```

- [ ] **Step 9.4: Run tests — expect PASS**

```bash
pnpm test tests/user-do.test.ts
```

Expected: all UserDO tests green.

- [ ] **Step 9.5: Commit**

```bash
git add src/durable-objects/user.ts tests/user-do.test.ts
git commit -m "feat(KYA-70): UserDO.checkThrottle (sliding window 100/10min, 1000/24h)"
```

---

## Task 10: KYA-70 — Daily prune alarm

**Files:**
- Modify: `src/durable-objects/user.ts` (constructor sets alarm; add `alarm()` handler)
- Modify: `tests/user-do.test.ts` (add alarm tests)

- [ ] **Step 10.1: Write the failing tests**

Append to `tests/user-do.test.ts`:

```ts
describe('UserDO daily prune alarm', () => {
  it('alarm() deletes throttle_events older than 24h and re-arms', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('alarm-1'));
    // Seed: 5 events, 3 of them older than 24h.
    await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 100);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 200);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_000);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_001);
      ctx.storage.sql.exec('INSERT INTO throttle_events (ts) VALUES (?)', now - 90_000_002);
    });
    // Fire alarm by calling the method directly.
    await runInDurableObject(stub, async (instance, _ctx) => instance.alarm());
    // Only the 2 fresh events remain.
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one();
      expect(Number(rows['c'])).toBe(2);
    });
  });

  it('constructor sets an alarm only when none is pending', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('alarm-2'));
    // Force materialize.
    await stub.fetch(new Request('http://x/'));
    await runInDurableObject(stub, async (_, ctx) => {
      const a1 = await ctx.storage.getAlarm();
      expect(a1).not.toBeNull();
    });
  });
});
```

- [ ] **Step 10.2: Run tests — expect FAIL**

```bash
pnpm test tests/user-do.test.ts
```

Expected: `alarm` method undefined; second test may fail since constructor doesn't set alarm yet.

- [ ] **Step 10.3: Add the alarm wiring**

In `src/durable-objects/user.ts`, replace the constructor block and add the `alarm` method:

```ts
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
      const pending = await ctx.storage.getAlarm();
      if (pending === null) {
        await ctx.storage.setAlarm(Date.now() + 86_400_000);
      }
    });
  }

  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec(
      'DELETE FROM throttle_events WHERE ts < ?',
      Date.now() - 86_400_000,
    );
    await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }
```

- [ ] **Step 10.4: Run tests — expect PASS**

```bash
pnpm test tests/user-do.test.ts
```

Expected: all UserDO tests green.

- [ ] **Step 10.5: Commit**

```bash
git add src/durable-objects/user.ts tests/user-do.test.ts
git commit -m "feat(KYA-70): UserDO daily prune alarm"
```

**KYA-70 done.** Move to `In Review` in Linear.

---

## Task 11: KYA-74 — Wire frames module

**Files:**
- Create: `src/wire/frames.ts`
- Create: `tests/wire-frames.test.ts`

- [ ] **Step 11.1: Write the failing parser/builder tests**

Create `tests/wire-frames.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseClientFrame, buildServerFrame } from '../src/wire/frames';

describe('parseClientFrame', () => {
  it('parses a valid user_msg', () => {
    const r = parseClientFrame(JSON.stringify({
      type: 'user_msg', turn_id: 't-1', content: [{ type: 'text', text: 'hi' }],
    }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.frame.type).toBe('user_msg');
  });

  it('parses a valid resume', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: 5 }));
    expect(r.ok).toBe(true);
    if (r.ok && r.frame.type === 'resume') expect(r.frame.last_seq).toBe(5);
  });

  it('parses a valid render_ack', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'render_ack', tool_use_id: 'tu-1' }));
    expect(r.ok).toBe(true);
  });

  it('parses a valid tool_result', () => {
    const r = parseClientFrame(JSON.stringify({
      type: 'tool_result', turn_id: 't-2', tool_use_id: 'tu-2',
      content: [{ type: 'text', text: 'result' }],
    }));
    expect(r.ok).toBe(true);
  });

  it('rejects non-JSON', () => {
    const r = parseClientFrame('not-json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('invalid_frame');
  });

  it('rejects unknown type', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'banana' }));
    expect(r.ok).toBe(false);
  });

  it('rejects user_msg with missing turn_id', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'user_msg', content: [] }));
    expect(r.ok).toBe(false);
  });

  it('rejects user_msg with non-array content', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'user_msg', turn_id: 't', content: 'oops' }));
    expect(r.ok).toBe(false);
  });

  it('rejects resume with negative last_seq', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: -1 }));
    expect(r.ok).toBe(false);
  });

  it('rejects resume with non-integer last_seq', () => {
    const r = parseClientFrame(JSON.stringify({ type: 'resume', last_seq: 'five' }));
    expect(r.ok).toBe(false);
  });

  it('accepts ArrayBuffer input', () => {
    const buf = new TextEncoder().encode(JSON.stringify({ type: 'render_ack', tool_use_id: 't' })).buffer;
    const r = parseClientFrame(buf);
    expect(r.ok).toBe(true);
  });
});

describe('buildServerFrame', () => {
  it('serializes block_end faithfully', () => {
    const out = buildServerFrame({
      type: 'block_end', seq: 3,
      block: { type: 'text', text: 'hello' },
    });
    expect(JSON.parse(out)).toEqual({ type: 'block_end', seq: 3, block: { type: 'text', text: 'hello' } });
  });

  it('serializes error', () => {
    const out = buildServerFrame({ type: 'error', code: 'rate_limited', message: 'too many' });
    expect(JSON.parse(out)).toEqual({ type: 'error', code: 'rate_limited', message: 'too many' });
  });

  it('serializes turn_end without turn_id (resume terminator)', () => {
    const out = buildServerFrame({ type: 'turn_end', seq: 7 });
    expect(JSON.parse(out)).toEqual({ type: 'turn_end', seq: 7 });
  });
});
```

- [ ] **Step 11.2: Run tests — expect FAIL (module missing)**

```bash
pnpm test tests/wire-frames.test.ts
```

Expected: `Cannot find module '../src/wire/frames'`.

- [ ] **Step 11.3: Implement `src/wire/frames.ts`**

Create `src/wire/frames.ts`:

```ts
// WS protocol — single source of truth. Per spec
// `2026-05-02-data-layer-design.md` §6 and master spec §6.3.
// Both ChatDO and Plan 3's tool loop import from here.

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: object }
  | { type: 'tool_result'; tool_use_id: string; content: ContentBlock[]; is_error?: boolean }
  | { type: 'thinking'; thinking: string };

export type ToolUseBlock = Extract<ContentBlock, { type: 'tool_use' }>;

// Client → server.
export type ClientFrame =
  | { type: 'user_msg'; turn_id: string; content: ContentBlock[] }
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: ContentBlock[] }
  | { type: 'render_ack'; tool_use_id: string }
  | { type: 'resume'; last_seq: number };

// Server → client.
export type ServerFrame =
  | { type: 'turn_begin'; turn_id: string; seq: number }
  | { type: 'delta'; seq: number; block: Partial<ContentBlock> }
  | { type: 'block_end'; seq: number; block: ContentBlock }
  | { type: 'tool_use'; seq: number; block: ToolUseBlock }
  | { type: 'turn_end'; turn_id?: string; seq: number }   // turn_id optional: omitted on resume-replay terminator (no specific turn)
  | { type: 'error'; code: ErrorCode; message: string; turn_id?: string }
  | { type: 'pong' };

export type ErrorCode =
  | 'invalid_frame'
  | 'rate_limited'
  | 'unknown_chat'
  | 'not_owner'
  | 'internal_error';

export type ParseResult<T> =
  | { ok: true; frame: T }
  | { ok: false; code: 'invalid_frame'; message: string };

function isString(v: unknown): v is string { return typeof v === 'string'; }
function isInt(v: unknown): v is number { return typeof v === 'number' && Number.isInteger(v); }
function isArr(v: unknown): v is unknown[] { return Array.isArray(v); }
function isObj(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === 'object' && !Array.isArray(v); }

export function parseClientFrame(raw: string | ArrayBuffer): ParseResult<ClientFrame> {
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else {
    text = new TextDecoder().decode(raw);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'invalid_frame', message: 'not valid JSON' };
  }

  if (!isObj(parsed) || !isString(parsed['type'])) {
    return { ok: false, code: 'invalid_frame', message: 'missing or non-string type' };
  }

  const type = parsed['type'];
  switch (type) {
    case 'user_msg': {
      if (!isString(parsed['turn_id'])) return { ok: false, code: 'invalid_frame', message: 'user_msg.turn_id must be string' };
      if (!isArr(parsed['content'])) return { ok: false, code: 'invalid_frame', message: 'user_msg.content must be array' };
      return { ok: true, frame: { type: 'user_msg', turn_id: parsed['turn_id'], content: parsed['content'] as ContentBlock[] } };
    }
    case 'tool_result': {
      if (!isString(parsed['turn_id'])) return { ok: false, code: 'invalid_frame', message: 'tool_result.turn_id must be string' };
      if (!isString(parsed['tool_use_id'])) return { ok: false, code: 'invalid_frame', message: 'tool_result.tool_use_id must be string' };
      if (!isArr(parsed['content'])) return { ok: false, code: 'invalid_frame', message: 'tool_result.content must be array' };
      return { ok: true, frame: { type: 'tool_result', turn_id: parsed['turn_id'], tool_use_id: parsed['tool_use_id'], content: parsed['content'] as ContentBlock[] } };
    }
    case 'render_ack': {
      if (!isString(parsed['tool_use_id'])) return { ok: false, code: 'invalid_frame', message: 'render_ack.tool_use_id must be string' };
      return { ok: true, frame: { type: 'render_ack', tool_use_id: parsed['tool_use_id'] } };
    }
    case 'resume': {
      if (!isInt(parsed['last_seq']) || parsed['last_seq'] < 0) return { ok: false, code: 'invalid_frame', message: 'resume.last_seq must be non-negative integer' };
      return { ok: true, frame: { type: 'resume', last_seq: parsed['last_seq'] } };
    }
    default:
      return { ok: false, code: 'invalid_frame', message: `unknown type "${type}"` };
  }
}

export function buildServerFrame(f: ServerFrame): string {
  return JSON.stringify(f);
}
```

- [ ] **Step 11.4: Run tests — expect PASS**

```bash
pnpm test tests/wire-frames.test.ts
pnpm typecheck
```

Expected: all wire-frame tests green; typecheck clean.

- [ ] **Step 11.5: Commit**

```bash
git add src/wire/frames.ts tests/wire-frames.test.ts
git commit -m "feat(KYA-74): src/wire/frames.ts (types + parser + builder)"
```

---

## Task 12: KYA-74 — Remove x-user-id header injection from src/index.ts

**Files:**
- Modify: `src/index.ts:42-56` (drop the header-injecting Request clone)
- Modify: `tests/routing.test.ts` (add regression test)

- [ ] **Step 12.1: Write the failing regression test**

Append to `tests/routing.test.ts`:

```ts
describe('WS upgrade forwarding (regression)', () => {
  it('forwards the inbound request without injecting x-user-id', async () => {
    // We can't easily intercept the stub.fetch call from outside, so we assert
    // that the route handler in src/index.ts does NOT clone the request to add
    // x-user-id. Indirectly: send the upgrade and verify ChatDO can read user_id
    // from the URL (the canonical path now). See chat-ws.test.ts for the
    // ChatDO-side assertion. Here we just guard against the file containing
    // the literal string 'x-user-id'.
    const fs = await import('node:fs/promises');
    const src = await fs.readFile('src/index.ts', 'utf8');
    expect(src).not.toMatch(/x-user-id/i);
  });
});
```

This is a static-source regression — heavy-handed but correct given the test pool can't easily intercept inter-Worker calls. (If the file structure changes, the regex-based assertion may need updating — that's a feature.)

- [ ] **Step 12.2: Run the test — expect FAIL**

```bash
pnpm test tests/routing.test.ts
```

Expected: the new test fails because `src/index.ts:52-54` currently contains `'x-user-id'`.

- [ ] **Step 12.3: Replace the WS upgrade handler in src/index.ts**

Open `src/index.ts`. Replace the `app.get('/chat', ...)` block:

```ts
// WebSocket upgrade — forwards to the ChatDO. ChatDO reads user_id from the URL.
app.get('/chat', async (c) => {
  const url = new URL(c.req.url);
  requireUserId(url);
  const chatId = requireChatId(url);
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.text('expected websocket upgrade', 426);
  }
  const stub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId));
  return stub.fetch(c.req.raw);
});
```

(The unused `userId` from `requireUserId(url)` is intentionally discarded — the call still validates presence for early 4xx; ChatDO re-reads from the URL itself.)

- [ ] **Step 12.4: Run tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: routing tests green (including the new regression); typecheck clean (the unused-result warning is fine because the discard is intentional and `requireUserId` returns the value but we ignore it).

If typecheck flags the discarded return, change to `void requireUserId(url);`.

- [ ] **Step 12.5: Commit**

```bash
git add src/index.ts tests/routing.test.ts
git commit -m "feat(KYA-74): drop x-user-id header injection; ChatDO reads user_id from URL"
```

---

## Task 13: KYA-74 — ChatDO WS upgrade with hibernation + lazy chat_meta init

**Files:**
- Modify: `src/durable-objects/chat.ts` (replace `server.accept()` with `ctx.acceptWebSocket(server)`, add lazy chat_meta init, addChat call)
- Create: `tests/chat-ws.test.ts` (new)

- [ ] **Step 13.1: Write the failing tests for upgrade + lazy init**

Create `tests/chat-ws.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { runInDurableObject, env } from 'cloudflare:test';
import type { ChatDO } from '../src/durable-objects/chat';

function upgradeReq(chatId: string, userId: string): Request {
  return new Request(`http://x/?chat_id=${chatId}&user_id=${userId}`, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
  });
}

describe('ChatDO WS upgrade + lazy chat_meta init', () => {
  it('returns 101 with a webSocket on upgrade and accepts via hibernation API', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-1'));
    const res = await stub.fetch(upgradeReq('upg-1', 'u-1'));
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
  });

  it('lazy-creates chat_meta with chat_id + owner_user_id from the URL', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-2'));
    await stub.fetch(upgradeReq('upg-2', 'u-2'));
    await runInDurableObject(stub, async (_, ctx) => {
      const row = ctx.storage.sql.exec('SELECT * FROM chat_meta WHERE id=1').one();
      expect(row['chat_id']).toBe('upg-2');
      expect(row['owner_user_id']).toBe('u-2');
      expect(Number(row['created_at'])).toBeGreaterThan(0);
    });
  });

  it('a second connect to the same chat does not create a duplicate chat_meta', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-3'));
    await stub.fetch(upgradeReq('upg-3', 'u-3'));
    await stub.fetch(upgradeReq('upg-3', 'u-3-different'));
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM chat_meta').toArray();
      expect(rows).toHaveLength(1);
      // Owner is from the FIRST connect (INSERT OR IGNORE).
      expect(rows[0]!['owner_user_id']).toBe('u-3');
    });
  });

  it('mirrors the chat into the user_chats index via UserDO.addChat', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-4'));
    await stub.fetch(upgradeReq('upg-4', 'u-4'));
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-4'));
    const list = await userStub.listChats();
    expect(list.map((c) => c.chat_id)).toContain('upg-4');
  });

  it('rejects non-upgrade requests with 426', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-5'));
    const res = await stub.fetch(new Request('http://x/?chat_id=upg-5&user_id=u-5'));
    expect(res.status).toBe(426);
  });

  it('rejects upgrade with missing user_id with 400', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('upg-6'));
    const res = await stub.fetch(new Request('http://x/?chat_id=upg-6', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    }));
    expect(res.status).toBe(400);
  });
});
```

- [ ] **Step 13.2: Run tests — expect FAIL**

```bash
pnpm test tests/chat-ws.test.ts
```

Expected: failures (current `fetch` uses `server.accept()` and doesn't init chat_meta or call addChat).

- [ ] **Step 13.3: Rewrite ChatDO**

Replace `src/durable-objects/chat.ts`:

```ts
import { DurableObject } from 'cloudflare:workers';
import { applyMigrations } from '../database/migrate';
import { migrations } from '../database/migrations-list';

interface WsAttachment {
  user_id: string;
  chat_id: string;
}

export class ChatDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      applyMigrations(ctx, migrations);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const url = new URL(request.url);
    const userId = url.searchParams.get('user_id');
    const chatId = url.searchParams.get('chat_id');
    if (!userId || !chatId) {
      return new Response('missing user_id or chat_id', { status: 400 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ user_id: userId, chat_id: chatId } satisfies WsAttachment);

    // Lazy chat_meta init — single atomic INSERT OR IGNORE.
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
       VALUES (1, ?, ?, ?, ?)`,
      chatId, userId, now, now,
    );

    // Mirror in user's chat index ONLY for the actual owner. In Plan 2 every
    // connect IS the owner (lazy init sets owner = first connecter); the guard
    // is forward-compat for Plan 4 sharing where viewers connect to non-owned
    // chats and must NOT pollute their own user_chats index.
    const meta = this.ctx.storage.sql.exec(
      'SELECT owner_user_id FROM chat_meta WHERE id = 1',
    ).one();
    if (meta['owner_user_id'] === userId) {
      await this.env.USER_DO.get(this.env.USER_DO.idFromName(userId))
        .addChat(chatId, { last_msg_at: now });
    }

    return new Response(null, { status: 101, webSocket: client });
  }
}
```

- [ ] **Step 13.4: Run tests — expect PASS**

```bash
pnpm test tests/chat-ws.test.ts
pnpm typecheck
```

Expected: all chat-ws upgrade tests green.

- [ ] **Step 13.5: Commit**

```bash
git add src/durable-objects/chat.ts tests/chat-ws.test.ts
git commit -m "feat(KYA-74): hibernation-safe WS upgrade + lazy chat_meta init + addChat mirror"
```

---

## Task 14: KYA-74 — `handleUserMsg` (persist + broadcast + dedup)

**Files:**
- Modify: `src/durable-objects/chat.ts` (add `webSocketMessage` + `handleUserMsg`)
- Modify: `tests/chat-ws.test.ts` (add tests)

- [ ] **Step 14.1: Write the failing tests**

Append to `tests/chat-ws.test.ts`:

```ts
// Setup chat_meta directly without going through the WS upgrade (which would attach an
// extra anonymous WS we have no reference to). Tests in this block want exactly the WSes
// they explicitly attach below.
async function setupChat(stub: DurableObjectStub<ChatDO>, chat_id: string, owner_user_id: string): Promise<void> {
  await runInDurableObject(stub, async (_, ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at)
       VALUES (1, ?, ?, ?, ?)`,
      chat_id, owner_user_id, now, now,
    );
  });
}

async function attach(stub: DurableObjectStub<ChatDO>, attachment: { user_id: string; chat_id: string }): Promise<WebSocket> {
  let server: WebSocket | undefined;
  await runInDurableObject(stub, async (_, ctx) => {
    const { 0: _client, 1: s } = new WebSocketPair();
    ctx.acceptWebSocket(s);
    s.serializeAttachment(attachment);
    server = s;
  });
  return server!;
}

describe('ChatDO.handleUserMsg', () => {
  it('persists a user message with seq=1 and broadcasts block_end to all attached WSes', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-1'));
    await setupChat(stub, 'um-1', 'u-1');
    const w1 = await attach(stub, { user_id: 'u-1', chat_id: 'um-1' });
    const w2 = await attach(stub, { user_id: 'u-1', chat_id: 'um-1' });

    const sent1: string[] = [];
    const sent2: string[] = [];
    const orig1 = w1.send.bind(w1); w1.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent1.push(String(d)); return orig1(d); }) as any;
    const orig2 = w2.send.bind(w2); w2.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent2.push(String(d)); return orig2(d); }) as any;

    await runInDurableObject(stub, async (instance, _ctx) => {
      await instance.webSocketMessage(w1, JSON.stringify({
        type: 'user_msg', turn_id: 't-1',
        content: [{ type: 'text', text: 'hello' }],
      }));
    });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM messages').toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['seq']).toBe(1);
      expect(rows[0]!['role']).toBe('user');
      expect(rows[0]!['turn_id']).toBe('t-1');
      expect(JSON.parse(String(rows[0]!['content_json']))).toEqual([{ type: 'text', text: 'hello' }]);
    });

    // Both WSes (including sender) saw block_end seq=1.
    const parsed1 = sent1.map((s) => JSON.parse(s));
    const parsed2 = sent2.map((s) => JSON.parse(s));
    expect(parsed1.find((f) => f.type === 'block_end' && f.seq === 1)).toBeDefined();
    expect(parsed2.find((f) => f.type === 'block_end' && f.seq === 1)).toBeDefined();
  });

  it('assigns monotonic seq across two messages', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-2'));
    await setupChat(stub, 'um-2', 'u-2');
    const w = await attach(stub, { user_id: 'u-2', chat_id: 'um-2' });
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'user_msg', turn_id: 't-a', content: [{type:'text', text:'a'}] }));
      await instance.webSocketMessage(w, JSON.stringify({ type: 'user_msg', turn_id: 't-b', content: [{type:'text', text:'b'}] }));
    });
    await runInDurableObject(stub, async (_, ctx) => {
      const seqs = ctx.storage.sql.exec('SELECT seq FROM messages ORDER BY seq').toArray().map((r) => r['seq']);
      expect(seqs).toEqual([1, 2]);
    });
  });

  it('dedupes user_msg with the same turn_id (idempotent)', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-3'));
    await setupChat(stub, 'um-3', 'u-3');
    const w = await attach(stub, { user_id: 'u-3', chat_id: 'um-3' });
    const same = JSON.stringify({ type: 'user_msg', turn_id: 'dup', content: [{type:'text', text:'x'}] });
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, same);
      await instance.webSocketMessage(w, same);
    });
    await runInDurableObject(stub, async (_, ctx) => {
      const count = Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM messages WHERE turn_id=?', 'dup').one()['c']);
      expect(count).toBe(1);
    });
  });

  it('replies with error frame on invalid frame', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('um-4'));
    await setupChat(stub, 'um-4', 'u-4');
    const w = await attach(stub, { user_id: 'u-4', chat_id: 'um-4' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: string | ArrayBufferView | ArrayBuffer) => { sent.push(String(d)); return orig(d); }) as any;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, 'not-json');
    });
    expect(sent.length).toBe(1);
    const f = JSON.parse(sent[0]!);
    expect(f.type).toBe('error');
    expect(f.code).toBe('invalid_frame');
  });
});
```

- [ ] **Step 14.2: Run tests — expect FAIL**

```bash
pnpm test tests/chat-ws.test.ts
```

Expected: `webSocketMessage` undefined.

- [ ] **Step 14.3: Add `webSocketMessage` + `handleUserMsg` to ChatDO**

Add imports at the top of `src/durable-objects/chat.ts` (in addition to the existing imports):

```ts
import { parseClientFrame, buildServerFrame, type ClientFrame, type ContentBlock } from '../wire/frames';
```

Inside the `ChatDO` class, add `webSocketMessage` and `handleUserMsg`:

```ts
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const result = parseClientFrame(raw);
    if (!result.ok) {
      ws.send(buildServerFrame({ type: 'error', code: 'invalid_frame', message: result.message }));
      return;
    }
    const { user_id, chat_id } = ws.deserializeAttachment() as WsAttachment;
    const frame = result.frame;
    switch (frame.type) {
      case 'user_msg':    return this.handleUserMsg(ws, frame, user_id, chat_id);
      case 'tool_result': return; // Task 17 implements
      case 'render_ack':  return; // Task 16 implements
      case 'resume':      return; // Task 15 implements
    }
  }

  private async handleUserMsg(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'user_msg' }>,
    user_id: string,
    chat_id: string,
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const contentJson = JSON.stringify(frame.content);

    // Atomic INSERT with monotonic seq + turn_id dedup. RETURNING is empty on conflict.
    const inserted = sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?, ?)
       ON CONFLICT(turn_id) DO NOTHING
       RETURNING seq, content_json`,
      contentJson, now, frame.turn_id,
    ).toArray();

    if (inserted.length === 0) {
      // Dedup hit — re-emit the prior block_end(s) to the sender ONLY.
      // Other windows already saw it on the first insert.
      const prior = sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        frame.turn_id,
      ).toArray();
      if (prior.length > 0) {
        const seq = Number(prior[0]!['seq']);
        const content = JSON.parse(String(prior[0]!['content_json'])) as ContentBlock[];
        for (const block of content) {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      return;
    }

    const seq = Number(inserted[0]!['seq']);

    // Sync recency on chat_meta + user's chat index.
    sql.exec('UPDATE chat_meta SET last_msg_at = ? WHERE id = 1', now);
    await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id))
      .addChat(chat_id, { last_msg_at: now });

    // Broadcast block_end to ALL attached WSes including the sender (sender uses
    // it to confirm landing + sync seq). One block_end per content block.
    for (const block of frame.content) {
      const out = buildServerFrame({ type: 'block_end', seq, block });
      for (const peer of this.ctx.getWebSockets()) {
        peer.send(out);
      }
    }
  }
```

- [ ] **Step 14.4: Run tests — expect PASS**

```bash
pnpm test tests/chat-ws.test.ts
pnpm typecheck
```

Expected: all handleUserMsg tests green.

- [ ] **Step 14.5: Commit**

```bash
git add src/durable-objects/chat.ts tests/chat-ws.test.ts
git commit -m "feat(KYA-74): handleUserMsg (atomic seq, turn_id dedup, broadcast)"
```

---

## Task 15: KYA-74 — `handleResume`

**Files:**
- Modify: `src/durable-objects/chat.ts` (implement `handleResume`)
- Modify: `tests/chat-ws.test.ts` (add tests)

- [ ] **Step 15.1: Write the failing tests**

Append to `tests/chat-ws.test.ts`:

```ts
describe('ChatDO.handleResume', () => {
  it('replays messages with seq > last_seq in order then emits turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rs-1'));
    await setupChat(stub, 'rs-1', 'u-r');
    const w = await attach(stub, { user_id: 'u-r', chat_id: 'rs-1' });
    // Seed 3 messages.
    await runInDurableObject(stub, async (instance, _) => {
      for (const t of ['a', 'b', 'c']) {
        await instance.webSocketMessage(w, JSON.stringify({
          type: 'user_msg', turn_id: t, content: [{type:'text', text:t}],
        }));
      }
    });
    // Resume from seq=1; should replay 2 + 3 + turn_end with seq=3.
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: any) => { sent.push(String(d)); return orig(d); }) as any;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'resume', last_seq: 1 }));
    });
    const frames = sent.map((s) => JSON.parse(s));
    const blockEnds = frames.filter((f) => f.type === 'block_end');
    expect(blockEnds.map((f) => f.seq)).toEqual([2, 3]);
    const turnEnd = frames.find((f) => f.type === 'turn_end');
    expect(turnEnd).toBeDefined();
    expect(turnEnd.seq).toBe(3);
  });

  it('resume with last_seq >= max emits only turn_end', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('rs-2'));
    await setupChat(stub, 'rs-2', 'u-r');
    const w = await attach(stub, { user_id: 'u-r', chat_id: 'rs-2' });
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg', turn_id: 'only', content: [{type:'text', text:'x'}],
      }));
    });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: any) => { sent.push(String(d)); return orig(d); }) as any;
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'resume', last_seq: 5 }));
    });
    const frames = sent.map((s) => JSON.parse(s));
    expect(frames.filter((f) => f.type === 'block_end')).toHaveLength(0);
    const turnEnd = frames.find((f) => f.type === 'turn_end');
    expect(turnEnd).toBeDefined();
  });
});
```

- [ ] **Step 15.2: Run tests — expect FAIL**

```bash
pnpm test tests/chat-ws.test.ts -t handleResume
```

Expected: resume cases fail (currently a no-op stub).

- [ ] **Step 15.3: Implement `handleResume`**

In `src/durable-objects/chat.ts`, replace `case 'resume': return;` with `case 'resume': return this.handleResume(ws, frame);` and add the handler. (Note: `turn_end.turn_id` is already declared optional in `frames.ts` from Task 11 — the resume terminator omits it because no turn is in scope.)

```ts
  private async handleResume(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'resume' }>,
  ): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec(
      'SELECT seq, role, content_json FROM messages WHERE seq > ? ORDER BY seq',
      frame.last_seq,
    ).toArray();

    let highest = frame.last_seq;
    for (const row of rows) {
      const seq = Number(row['seq']);
      const content = JSON.parse(String(row['content_json'])) as ContentBlock[];
      for (const block of content) {
        ws.send(buildServerFrame({ type: 'block_end', seq, block }));
      }
      if (seq > highest) highest = seq;
    }
    ws.send(buildServerFrame({ type: 'turn_end', seq: highest }));
  }
```

- [ ] **Step 15.4: Run tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: all green.

- [ ] **Step 15.5: Commit**

```bash
git add src/durable-objects/chat.ts src/wire/frames.ts tests/chat-ws.test.ts
git commit -m "feat(KYA-74): handleResume (replay > last_seq + turn_end)"
```

---

## Task 16: KYA-74 — `handleRenderAck`

**Files:**
- Modify: `src/durable-objects/chat.ts`
- Modify: `tests/chat-ws.test.ts`

- [ ] **Step 16.1: Write the failing test**

Append to `tests/chat-ws.test.ts`:

```ts
describe('ChatDO.handleRenderAck', () => {
  it('persists a synthetic user-role tool_result message with NULL turn_id', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('ra-1'));
    await setupChat(stub, 'ra-1', 'u-ra');
    const w = await attach(stub, { user_id: 'u-ra', chat_id: 'ra-1' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: any) => { sent.push(String(d)); return orig(d); }) as any;

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({ type: 'render_ack', tool_use_id: 'tu-42' }));
    });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM messages WHERE role=?', 'user').toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['turn_id']).toBeNull();
      const content = JSON.parse(String(rows[0]!['content_json']));
      expect(content).toEqual([{
        type: 'tool_result', tool_use_id: 'tu-42',
        content: [{ type: 'text', text: 'displayed' }],
      }]);
    });

    // No broadcast (ack is for LLM history only).
    expect(sent).toEqual([]);
  });
});
```

- [ ] **Step 16.2: Run test — expect FAIL**

```bash
pnpm test tests/chat-ws.test.ts -t handleRenderAck
```

Expected: no message persisted (current stub no-ops).

- [ ] **Step 16.3: Implement `handleRenderAck`**

In `src/durable-objects/chat.ts`, replace `case 'render_ack': return;` with `case 'render_ack': return this.handleRenderAck(ws, frame);` and add:

```ts
  private async handleRenderAck(
    _ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'render_ack' }>,
  ): Promise<void> {
    const synthetic: ContentBlock[] = [{
      type: 'tool_result', tool_use_id: frame.tool_use_id,
      content: [{ type: 'text', text: 'displayed' }],
    }];
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?)`,
      JSON.stringify(synthetic), Date.now(),
    );
    // No broadcast, no chat_meta update (ack is internal — doesn't bump last_msg_at).
  }
```

- [ ] **Step 16.4: Run tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: all green.

- [ ] **Step 16.5: Commit**

```bash
git add src/durable-objects/chat.ts tests/chat-ws.test.ts
git commit -m "feat(KYA-74): handleRenderAck (synthetic tool_result, no broadcast)"
```

---

## Task 17: KYA-74 — `handleToolResult`

**Files:**
- Modify: `src/durable-objects/chat.ts`
- Modify: `tests/chat-ws.test.ts`

- [ ] **Step 17.1: Write the failing test**

Append to `tests/chat-ws.test.ts`:

```ts
describe('ChatDO.handleToolResult', () => {
  it('persists a user-role row with the frame turn_id, content verbatim, no broadcast', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('tr-1'));
    await setupChat(stub, 'tr-1', 'u-tr');
    const w = await attach(stub, { user_id: 'u-tr', chat_id: 'tr-1' });
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: any) => { sent.push(String(d)); return orig(d); }) as any;

    const content = [{
      type: 'tool_result', tool_use_id: 'tu-7',
      content: [{ type: 'text', text: 'product fetched' }],
    }];
    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'tool_result', turn_id: 'tr-turn-1', tool_use_id: 'tu-7', content,
      }));
    });

    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec("SELECT * FROM messages WHERE turn_id=?", 'tr-turn-1').toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]!['role']).toBe('user');
      expect(JSON.parse(String(rows[0]!['content_json']))).toEqual(content);
    });

    expect(sent).toEqual([]);
  });
});
```

- [ ] **Step 17.2: Run test — expect FAIL**

```bash
pnpm test tests/chat-ws.test.ts -t handleToolResult
```

- [ ] **Step 17.3: Implement `handleToolResult`**

In `src/durable-objects/chat.ts`, replace `case 'tool_result': return;` with `case 'tool_result': return this.handleToolResult(ws, frame);` and add:

```ts
  private async handleToolResult(
    _ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'tool_result' }>,
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?, ?)
       ON CONFLICT(turn_id) DO NOTHING`,
      JSON.stringify(frame.content), Date.now(), frame.turn_id,
    );
    // No broadcast, no chat_meta update — tool_result is part of an in-flight
    // turn (Plan 3) and shouldn't show as the user's "last activity".
  }
```

- [ ] **Step 17.4: Run tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

- [ ] **Step 17.5: Commit**

```bash
git add src/durable-objects/chat.ts tests/chat-ws.test.ts
git commit -m "feat(KYA-74): handleToolResult (persist user-role row, no broadcast)"
```

---

## Task 18: KYA-74 — Throttle integration in handleUserMsg + Worker middleware

**Files:**
- Modify: `src/durable-objects/chat.ts` (call `checkThrottle` in `handleUserMsg`)
- Modify: `src/index.ts` (add throttle middleware on `/chat/list`, `/chat/get`, `/chat/delete`)
- Modify: `tests/chat-ws.test.ts` (add throttle test)
- Modify: `tests/routing.test.ts` (add throttle middleware test)

- [ ] **Step 18.1: Write the failing tests**

Append to `tests/chat-ws.test.ts`:

```ts
describe('ChatDO throttle integration', () => {
  it('emits error frame and skips persist when throttle is hit on user_msg', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('thr-cd-1'));
    await setupChat(stub, 'thr-cd-1', 'u-thr');
    const w = await attach(stub, { user_id: 'u-thr', chat_id: 'thr-cd-1' });
    // Burn throttle to the limit on the UserDO.
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-thr'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const sent: string[] = [];
    const orig = w.send.bind(w); w.send = ((d: any) => { sent.push(String(d)); return orig(d); }) as any;

    await runInDurableObject(stub, async (instance, _) => {
      await instance.webSocketMessage(w, JSON.stringify({
        type: 'user_msg', turn_id: 't-blocked', content: [{type:'text', text:'nope'}],
      }));
    });

    const frames = sent.map((s) => JSON.parse(s));
    const err = frames.find((f) => f.type === 'error');
    expect(err).toBeDefined();
    expect(err.code).toBe('rate_limited');

    // Nothing persisted with this turn_id.
    await runInDurableObject(stub, async (_, ctx) => {
      const rows = ctx.storage.sql.exec('SELECT * FROM messages WHERE turn_id=?', 't-blocked').toArray();
      expect(rows).toHaveLength(0);
    });
  });
});
```

Append to `tests/routing.test.ts` (add `env` to the existing top-level `import { SELF } from 'cloudflare:test'` if not already present):

```ts
import { env } from 'cloudflare:test';

describe('Worker throttle middleware', () => {
  it('returns 429 on /chat/list when throttle is hit', async () => {
    // Burn throttle for u-rt-throttle by directly calling UserDO.
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-rt-throttle'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const res = await SELF.fetch('http://x/chat/list?user_id=u-rt-throttle');
    expect(res.status).toBe(429);
  });

  it('does not throttle the WS upgrade route (ChatDO enforces per-frame)', async () => {
    const userStub = env.USER_DO.get(env.USER_DO.idFromName('u-rt-ws'));
    for (let i = 0; i < 100; i++) await userStub.checkThrottle();
    const res = await SELF.fetch('http://x/chat?user_id=u-rt-ws&chat_id=c', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    });
    expect(res.status).toBe(101);
  });
});
```

If `tests/routing.test.ts` already imports `env` (it doesn't in Plan 1's version but may by now), skip the duplicate import.

- [ ] **Step 18.2: Run tests — expect FAIL**

```bash
pnpm test
```

Expected: throttle tests fail (no enforcement yet).

- [ ] **Step 18.3: Add throttle to `handleUserMsg`**

In `src/durable-objects/chat.ts`, replace the entire `handleUserMsg` method with this version (just adds the throttle check at the top; everything else is unchanged from Task 14):

```ts
  private async handleUserMsg(
    ws: WebSocket,
    frame: Extract<ClientFrame, { type: 'user_msg' }>,
    user_id: string,
    chat_id: string,
  ): Promise<void> {
    const userStub = this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id));
    const throttle = await userStub.checkThrottle();
    if (!throttle.ok) {
      ws.send(buildServerFrame({
        type: 'error', code: 'rate_limited',
        message: 'too many requests', turn_id: frame.turn_id,
      }));
      return;
    }

    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const contentJson = JSON.stringify(frame.content);

    const inserted = sql.exec(
      `INSERT INTO messages (seq, role, content_json, created_at, turn_id)
       VALUES (COALESCE((SELECT MAX(seq) FROM messages), 0) + 1, 'user', ?, ?, ?)
       ON CONFLICT(turn_id) DO NOTHING
       RETURNING seq, content_json`,
      contentJson, now, frame.turn_id,
    ).toArray();

    if (inserted.length === 0) {
      const prior = sql.exec(
        'SELECT seq, content_json FROM messages WHERE turn_id = ?',
        frame.turn_id,
      ).toArray();
      if (prior.length > 0) {
        const seq = Number(prior[0]!['seq']);
        const content = JSON.parse(String(prior[0]!['content_json'])) as ContentBlock[];
        for (const block of content) {
          ws.send(buildServerFrame({ type: 'block_end', seq, block }));
        }
      }
      return;
    }

    const seq = Number(inserted[0]!['seq']);

    sql.exec('UPDATE chat_meta SET last_msg_at = ? WHERE id = 1', now);
    await this.env.USER_DO.get(this.env.USER_DO.idFromName(user_id))
      .addChat(chat_id, { last_msg_at: now });

    for (const block of frame.content) {
      const out = buildServerFrame({ type: 'block_end', seq, block });
      for (const peer of this.ctx.getWebSockets()) {
        peer.send(out);
      }
    }
  }
```

- [ ] **Step 18.4: Add throttle middleware to `src/index.ts`**

In `src/index.ts`, add a middleware BEFORE the route handlers (after the `app.onError` block):

```ts
// Throttle middleware for HTTP control endpoints. WS upgrade is excluded —
// ChatDO enforces per-frame instead (see src/durable-objects/chat.ts).
app.use('/chat/*', async (c, next) => {
  if (c.req.path === '/chat') return next();
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const result = await c.env.USER_DO.get(c.env.USER_DO.idFromName(userId)).checkThrottle();
  if (!result.ok) return c.text('rate_limited', 429);
  return next();
});
```

Order matters: this middleware runs before `/chat/list`, `/chat/get`, `/chat/delete` handlers, but skips the bare `/chat` (WS upgrade) path.

- [ ] **Step 18.5: Run tests — expect PASS**

```bash
pnpm test
pnpm typecheck
```

Expected: all green.

- [ ] **Step 18.6: Commit**

```bash
git add src/durable-objects/chat.ts src/index.ts tests/chat-ws.test.ts tests/routing.test.ts
git commit -m "feat(KYA-74): two-tier throttle (Worker HTTP + ChatDO per user_msg)"
```

---

## Task 19: KYA-74 — Handshake survival test (last sanity check)

**Files:**
- Modify: `tests/routing.test.ts` (add handshake survival test)

The Plan 1 `routing.test.ts` already verifies many cases. Add the explicit "WS upgrade returns 101 with a webSocket attached" case — the high-level handshake survival check.

- [ ] **Step 19.1: Append the test**

Append to `tests/routing.test.ts`:

```ts
describe('WS upgrade handshake survival', () => {
  it('GET /chat with Upgrade returns 101 and a webSocket', async () => {
    const res = await SELF.fetch('http://x/chat?user_id=u-h&chat_id=c-h', {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Key': 'test' },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
  });
});
```

- [ ] **Step 19.2: Run tests — expect PASS**

```bash
pnpm test
```

If this fails, the inter-Worker WS forwarding is broken — investigate before declaring KYA-74 done.

- [ ] **Step 19.3: Commit**

```bash
git add tests/routing.test.ts
git commit -m "test(KYA-74): handshake survival sanity check"
```

**KYA-74 done.** Move to `In Review` in Linear.

---

## Task 20: Plan completion + PR

- [ ] **Step 20.1: Run the full suite + typecheck**

```bash
pnpm test
pnpm typecheck
```

Expected: all green. If anything is red, fix before pushing.

- [ ] **Step 20.2: Confirm `wrangler dev` boots end-to-end**

```bash
pnpm dev &
sleep 3
curl -i 'http://localhost:8787/'
curl -i 'http://localhost:8787/chat/list?user_id=u-smoke'
curl -i 'http://localhost:8787/chat/list'   # → 400 missing user_id
kill %1
```

Expected: 200, 200, 400.

- [ ] **Step 20.3: Push the branch and open the PR**

```bash
git push -u origin rohan/cf-data-layer
gh pr create --title "feat: data layer (KYA-82, KYA-83, KYA-70, KYA-74)" --body "$(cat <<'EOF'
## Summary

Plan 2 (data layer) of the AWS → Cloudflare migration:

- **KYA-83** tighten `SqlExec` to `Pick<SqlStorage, 'exec'>`
- **KYA-82** wrap each migration in `transactionSync` for atomic rollback; signature now takes `ctx: DurableObjectState`
- Schema delta: `turn_id` column on `messages` (partial UNIQUE) for `user_msg` dedup; ships as migration `0001`
- **KYA-70** UserDO core RPCs:
  - `getProfile` (lazy materialize)
  - `updateProfile` (atomic single-statement `UPDATE … json_patch`, no `blockConcurrencyWhile`)
  - `addChat` (upsert refreshing `last_msg_at`)
  - `listChats` (real `db.select()` query)
  - `checkThrottle` (sliding window: 100/10-min, 1000/24h)
  - daily prune `alarm()` + idempotent re-arm
- **KYA-74** ChatDO WS skeleton:
  - `ctx.acceptWebSocket` (hibernation-safe), no instance vars
  - URL-param read for `user_id` (header injection in routing removed)
  - lazy `chat_meta` init via `INSERT OR IGNORE`
  - frame parsing via new `src/wire/frames.ts` (hand-rolled validator, no Zod dep)
  - `handleUserMsg` — atomic monotonic `seq`, `turn_id` dedup, broadcast to all attached WSes including sender
  - `handleResume` — replay `seq > last_seq` then `turn_end`
  - `handleRenderAck` — synthetic user-role `tool_result` row, no broadcast
  - `handleToolResult` — persist verbatim, no broadcast (Plan 3 reads from history)
- Two-tier throttle: Worker middleware on HTTP control endpoints + ChatDO per `user_msg`. Single `rate_limited` error code on the wire.

Spec: `docs/superpowers/specs/2026-05-02-data-layer-design.md`

## Test plan

- [x] `pnpm test` green (smoke, migrate, migrate-tx, do-init, auth, routing, wire-frames, user-do, chat-ws)
- [x] `pnpm typecheck` green
- [x] `pnpm dev` boots locally; HTTP control endpoints behave per tests
- [x] Concurrency: two parallel `updateProfile` patches with disjoint keys both land
- [x] `turn_id` retry of `user_msg` is a no-op (single row, sender re-receives prior `block_end`)
- [x] Throttle hit on user_msg → `error rate_limited` frame, no persist
- [x] Daily prune alarm deletes events older than 24h
- [x] Migration 0001 applied on cold start of every fresh DO

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
gh pr list --state open
```

- [ ] **Step 20.4: Update Linear**

Move KYA-82, KYA-83, KYA-70, KYA-74 to `In Review`. Attach the PR link to each.

---

## Self-review checklist (run before handing to executor)

- **Spec coverage:** every section of `docs/superpowers/specs/2026-05-02-data-layer-design.md` has at least one task implementing it. (§2 schema → Task 4; §3 migration runner → Tasks 2-3; §4 UserDO → Tasks 5-10; §5 ChatDO WS → Tasks 13-17; §6 frames → Task 11; §7 invariants → distributed across the implementation tasks; §8 throttle → Task 18; §9 tests → all tasks have TDD pairs; §10 branch → Task 1.)
- **Placeholders:** no "TBD"/"TODO"/"appropriate handling" anywhere. Future work explicitly references the Plan it belongs to.
- **Type consistency:** `applyMigrations(ctx, migrations)` consistent across migrate.ts, migrate-tx.test.ts, migrate.test.ts, chat.ts, user.ts. `ContentBlock`, `ClientFrame`, `ServerFrame`, `ErrorCode` defined in frames.ts and imported correctly. `WsAttachment` defined where used.
- **Drizzle conventions:** `db.select()` builder used in `UserDO.listChats`. All other queries use raw `sql.exec` (acceptable — they're INSERT/UPDATE with json_patch / json column-level work that the builder doesn't simplify).
- **TDD discipline:** every implementation task has `test → fail → impl → pass → commit`. The handshake survival test (Task 19) is a sanity check post-implementation, not a TDD pair — that's appropriate for an integration-shape verification.
- **Commit cadence:** one commit per task. Each commit message references the Linear ticket where applicable.
