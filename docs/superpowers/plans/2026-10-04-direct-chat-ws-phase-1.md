# Direct Chat WebSocket, Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the iOS app open its chat WebSocket directly on this Worker (`GET /v1/chat/ws`), with a Supabase access token, while chat HTTP stays on the Railway proxy.

**Architecture:** A new `src/direct/` module holds the route, the token check, the socket attachment, the strict frame parser, the per-recipient send rule, the resume logic and the one alarm scheduler. `ChatDO` gets a second entry point that only the Worker can call, a dispatch by socket mode, and an alarm that closes expired sockets and then runs turns. The legacy `/chat*` routes keep their shared-secret gate and their frames.

**Tech Stack:** Cloudflare Workers, Durable Objects (SQLite), Hono, `jose` 6, Vitest with `@cloudflare/vitest-pool-workers`, pnpm.

**Spec:** `docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-design.md` (spec 1). Context: `docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-context.md`. The mobile side is kyaloon-app PR #11 (branch `abhay/direct-mobile-chat`).

## Phase 1 scope (owner decision, 2026-10-04)

- In: the direct WebSocket route and everything that it needs from spec 1 sections 4 to 10: token check, ownership, expiry, resume, limits, the alarm scheduler, and config.
- Out: the direct HTTP routes `/v1/chat/history`, `/v1/chat/get` and `/v1/chat/access`. The app keeps its chat HTTP calls on Railway in phase 1. Phase 2 moves them.
- Out: spec 2 (tools in the Worker). Rohan's PR #31 does that work. Until it lands, a turn that calls a data tool on a direct-only chat waits for a proxy that is not there. `DIRECT_CHAT_ENABLED` stays `false` in staging and production until both are ready.
- Out: DNS, custom domains, `workers_dev` and preview settings. The route checks the host, but the owner sets the host list at release time.

## Global Constraints

- Strict TS: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no `any`, no `@ts-ignore`. `pnpm typecheck` and `pnpm test` pass before each commit.
- Run `pnpm types` after each `wrangler.jsonc` change.
- DO discipline (CLAUDE.md invariant 6): `ctx.acceptWebSocket`, per-socket state only in `serializeAttachment`, no instance caches, turn work only through `turn_runs` rows and the alarm.
- Never `--legacy-peer-deps`.
- Never log a token, an `Authorization` header, a request body or a raw frame (spec 1 section 16).
- The direct route takes identity only from the verified token. It rejects `user_id`, every other query field except `chat_id`, and the proxy secret header (spec 1 section 5).
- The legacy routes never accept a user JWT in place of the secret. The direct route never accepts the secret (spec 1 section 5).
- Token checks: algorithms from `SUPABASE_JWT_ALGORITHMS` (ES256 by default, RS256 the only other value), issuer `<SUPABASE_URL>/auth/v1`, audience `authenticated`, `role` `authenticated`, UUID `sub` and `session_id`, no anonymous user, zero clock tolerance, then `GET /auth/v1/user` with a 5 s limit. JWKS cache 10 minutes, fetch limit 5 s.
- Limits: frame 64 KiB, 60 frames in 60 s per socket, 3 direct sockets per owner per chat, user text 1 to 8,000 UTF-16 units in 1 to 16 text blocks, one mentions block of 10 items at most (id up to 256, label up to 300), IP 300 and user 60 upgrades in 60 s, resume deadline 15 s (spec 1 section 10).
- Close codes: `4401` expired token, `4403` not the owner, `4408` no resume in 15 s, `1008` bad frame, `1009` frame too large or too many frames.
- Commit messages, docs and code comments use ASD-STE100 Simplified Technical English. End each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Branch `abhay/direct-chat-ws` in `.worktrees/abhay/direct-chat-ws`, cut from `origin/staging`. Use `git -C <worktree>` for every git command. Open the PR with `--base staging`.

## Review Focus

1. A socket of user B is open on an unclaimed chat, and user A sends the first message. Expected: B gets no echo, no replay and no live frame, and B's socket closes with `4403`. Pinned by "evicts the sockets of other users when a message claims the chat" (Task 8).
2. A token expires while a turn streams. Expected: the next live frame closes that socket with `4401`, and the turn still finishes and is stored. Pinned by "closes an expired socket on the next live frame and keeps the turn" (Task 7).
3. A socket expiry alarm and a queued turn compete for the one alarm. Expected: the turn still runs, and the socket still closes. Pinned by "an expiry deadline does not push a runnable turn later" (Task 7).
4. A client sends the same `turn_id` twice: once with the same content and once with other content. Expected: one turn run, one quota charge, then `turn_conflict`. Pinned by "an exact retry makes no second run or charge" and "the same turn id with other content is a conflict" (Task 8).
5. A request carries a valid proxy secret but no user token on `/v1/chat/ws`, or a user token on the legacy `/chat` route. Expected: both are refused. Pinned by "the direct route refuses the proxy secret" (Task 9) and "the legacy route still needs the secret" (Task 9).

## Choices the spec leaves open

| Topic | Choice |
|---|---|
| Fork chat ids | The direct route accepts a UUID or a `fork_<64 hex>` id, because shared-chat forks get `fork_` ids (`src/sharing.ts`). |
| `getUser` | A direct `fetch` to `<SUPABASE_URL>/auth/v1/user` with the publishable key. No runtime `supabase-js`. |
| Resume deadline close code | `4408 resume_timeout`. The app treats it as a transient close. |
| A failed upgrade | HTTP status only: 400, 401, 403, 404, 426, 429, 503. There is no `/v1/chat/access` route in phase 1. |
| Public turn outcome | `turn_runs.status`: a caught model error now ends as `failed`, not `completed`. No new column. |
| Legacy sockets | Same frames as before. The per-recipient owner rule now also skips a legacy socket of another user. |
| Data-tool results from a direct socket | Refused with `invalid_frame` and close `1008`. |
| A negative or fractional resume cursor | The strict parser refuses the frame: `invalid_frame` and close `1008`. A cursor past the last allocated seq gets the `invalid_cursor` error. |

## File structure

| File | Change | Job |
|---|---|---|
| `src/direct/config.ts` | Create | Read the direct-route env values. |
| `src/direct/request.ts` | Create | Cheap upgrade checks: host, method, query, chat id, Origin, bearer header. |
| `src/direct/auth.ts` | Create | Token check with `jose` and the Supabase user lookup. |
| `src/direct/attachment.ts` | Create | Legacy and direct socket attachments. |
| `src/direct/frames.ts` | Create | Strict client frame parser, control frames, close codes. |
| `src/direct/broadcast.ts` | Create | The per-recipient send rule and the checked broadcast. |
| `src/direct/resume.ts` | Create | Stable `resume_seq`, turn status, replay frames. |
| `src/direct/scheduler.ts` | Create | The one alarm scheduler. |
| `src/direct/route.ts` | Create | `GET /v1/chat/ws` admission and the internal request to `ChatDO`. |
| `src/durable-objects/chat-direct.ts` | Create | Direct accept and direct frame handling inside `ChatDO`. |
| `src/durable-objects/chat.ts` | Modify | Direct entry point, dispatch by mode, alarm, checked echo. |
| `src/llm/stream.ts` | Modify | The sink uses the checked broadcast. |
| `src/llm/tool_loop.ts` | Modify | A `failed` outcome for caught model errors and the iteration cap. |
| `src/database/chat-store.ts` | Modify | `firstUnfinishedTriggerSeq()`. |
| `src/database/schemas/user.ts`, `user-store.ts`, `migrations/0004_turn_charges.sql`, `migrations-list.ts` | Modify, Create | Turn charges table for one quota charge per turn. |
| `src/durable-objects/user.ts` | Modify | `chargeTurnOnce(key)`, daily prune. |
| `src/index.ts` | Modify | Register the route. |
| `wrangler.jsonc`, `worker-configuration.d.ts`, `package.json`, `pnpm-lock.yaml` | Modify | Vars, rate-limit bindings, `jose`. |
| `CLAUDE.md`, `AGENTS.md` | Modify | Invariant 7: trust-proxy applies to the legacy routes only. |
| `tests/direct/*.test.ts`, `tests/user-do.test.ts`, `tests/llm/tool_loop.test.ts` | Create, Modify | Tests. |
| kyaloon-app `src/lib/chat/transport-config.ts`, `src/lib/chat-api.ts`, `src/lib/chat/stream/DirectChatSession.ts` | Modify | Phase 1 split: socket direct, chat HTTP on Railway. |

---
### Task 1: Direct-route config and the cheap upgrade checks

**Files:**
- Create: `src/direct/config.ts`, `src/direct/request.ts`
- Test: `tests/direct/config.test.ts`, `tests/direct/request.test.ts`
- Modify: `wrangler.jsonc`, `worker-configuration.d.ts` (generated), `vitest.config.ts`, `.dev.vars.example`

**Interfaces:**
- Produces:
  - `interface DirectEnv { DIRECT_CHAT_ENABLED?; DIRECT_CHAT_HOSTS?; DIRECT_CHAT_ORIGINS?; SUPABASE_URL?; SUPABASE_PUBLISHABLE_KEY?; SUPABASE_JWT_AUDIENCE?; SUPABASE_JWT_ALGORITHMS? }` (all `string`)
  - `interface SupabaseAuthConfig { url; publishableKey; issuer; jwksUrl; audience: string; algorithms: string[] }`
  - `interface DirectConfig { enabled: boolean; hosts: ReadonlySet<string>; origins: ReadonlySet<string>; supabase: { ok: true; value: SupabaseAuthConfig } | { ok: false; reason: string } }`
  - `readDirectConfig(env: DirectEnv): DirectConfig`
  - `DIRECT_WS_PATH = '/v1/chat/ws'`, `isUuid(value: string): boolean`, `isDirectChatId(value: string): boolean`
  - `interface DirectRequestError { ok: false; status: 400 | 401 | 403 | 404 | 426; code: string; message: string }`
  - `type DirectUpgrade = { ok: true; chatId: string; token: string } | DirectRequestError`
  - `parseDirectUpgrade(request: Request, config: DirectConfig): DirectUpgrade`
  - Env bindings: `DIRECT_IP_LIMITER: RateLimit`, `DIRECT_USER_LIMITER: RateLimit`, and the seven vars above.

- [ ] **Step 1: Write the failing tests**

Create `tests/direct/config.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { readDirectConfig } from '../../src/direct/config';

const base = {
  DIRECT_CHAT_ENABLED: 'true',
  DIRECT_CHAT_HOSTS: 'chat.example.com, Chat.Other.com',
  DIRECT_CHAT_ORIGINS: 'https://chat.example.com',
  SUPABASE_URL: 'https://project.supabase.co/',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SUPABASE_JWT_AUDIENCE: 'authenticated',
  SUPABASE_JWT_ALGORITHMS: 'ES256',
};

describe('readDirectConfig', () => {
  it('reads the gate, the lists and the Supabase settings', () => {
    const config = readDirectConfig(base);
    expect(config.enabled).toBe(true);
    expect([...config.hosts]).toEqual(['chat.example.com', 'chat.other.com']);
    expect([...config.origins]).toEqual(['https://chat.example.com']);
    expect(config.supabase).toEqual({
      ok: true,
      value: {
        url: 'https://project.supabase.co',
        publishableKey: 'sb_publishable_test',
        issuer: 'https://project.supabase.co/auth/v1',
        jwksUrl: 'https://project.supabase.co/auth/v1/.well-known/jwks.json',
        audience: 'authenticated',
        algorithms: ['ES256'],
      },
    });
  });

  it('keeps the route off unless the gate is exactly true', () => {
    expect(readDirectConfig({ ...base, DIRECT_CHAT_ENABLED: 'false' }).enabled).toBe(false);
    expect(readDirectConfig({ ...base, DIRECT_CHAT_ENABLED: 'TRUE' }).enabled).toBe(false);
    expect(readDirectConfig({}).enabled).toBe(false);
  });

  it.each([
    ['no publishable key', { SUPABASE_PUBLISHABLE_KEY: '' }],
    ['an http project url', { SUPABASE_URL: 'http://project.supabase.co' }],
    ['a project url that is not a url', { SUPABASE_URL: 'project' }],
    ['HS256', { SUPABASE_JWT_ALGORITHMS: 'HS256' }],
    ['an empty algorithm list', { SUPABASE_JWT_ALGORITHMS: '' }],
  ])('refuses the Supabase settings with %s', (_name, change) => {
    expect(readDirectConfig({ ...base, ...change }).supabase.ok).toBe(false);
  });

  it('uses authenticated as the default audience and ES256 as the default algorithm', () => {
    const config = readDirectConfig({ SUPABASE_URL: base.SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY: 'k' });
    expect(config.supabase.ok && config.supabase.value.audience).toBe('authenticated');
    expect(config.supabase.ok && config.supabase.value.algorithms).toEqual(['ES256']);
  });
});
```

Create `tests/direct/request.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { PROXY_SECRET_HEADER } from '../../src/auth';
import { readDirectConfig } from '../../src/direct/config';
import { isDirectChatId, parseDirectUpgrade } from '../../src/direct/request';

const CHAT = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'aaa.bbb.ccc';
const config = readDirectConfig({ DIRECT_CHAT_HOSTS: 'chat.test', DIRECT_CHAT_ORIGINS: 'https://chat.test' });

function upgrade(path = `/v1/chat/ws?chat_id=${CHAT}`, headers: Record<string, string> = {}, host = 'chat.test'): Request {
  return new Request(`https://${host}${path}`, {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${TOKEN}`, ...headers },
  });
}

function bare(headers: Record<string, string>): Request {
  return new Request(`https://chat.test/v1/chat/ws?chat_id=${CHAT}`, { headers });
}

describe('parseDirectUpgrade', () => {
  it('accepts a native upgrade with a bearer header and no Origin', () => {
    expect(parseDirectUpgrade(upgrade(), config)).toEqual({ ok: true, chatId: CHAT, token: TOKEN });
  });

  it('accepts an allowed Origin', () => {
    expect(parseDirectUpgrade(upgrade(undefined, { Origin: 'https://chat.test' }), config).ok).toBe(true);
  });

  it.each([
    ['an unknown host', upgrade(undefined, {}, 'evil.test'), 404],
    ['no upgrade header', bare({ Authorization: `Bearer ${TOKEN}` }), 426],
    ['a user_id field', upgrade(`/v1/chat/ws?chat_id=${CHAT}&user_id=u-1`), 400],
    ['an announce field', upgrade(`/v1/chat/ws?chat_id=${CHAT}&announce_chat_meta=1`), 400],
    ['no chat id', upgrade('/v1/chat/ws'), 400],
    ['a chat id that is not a uuid', upgrade('/v1/chat/ws?chat_id=temp-chat'), 400],
    ['the proxy secret header', upgrade(undefined, { [PROXY_SECRET_HEADER]: 'secret' }), 400],
    ['an Origin that is not allowed', upgrade(undefined, { Origin: 'https://evil.test' }), 403],
    ['no Authorization header', bare({ Upgrade: 'websocket' }), 401],
    ['a token in a cookie only', bare({ Upgrade: 'websocket', Cookie: `sb=${TOKEN}` }), 401],
    ['two credentials', upgrade(undefined, { Authorization: `Bearer ${TOKEN}, Bearer ${TOKEN}` }), 401],
    ['a token over 16 KiB', upgrade(undefined, { Authorization: `Bearer a.${'b'.repeat(16 * 1024)}.c` }), 401],
  ])('refuses %s', (_name, request, status) => {
    const result = parseDirectUpgrade(request, config);
    expect(result.ok ? 200 : result.status).toBe(status);
  });
});

describe('isDirectChatId', () => {
  it('accepts a UUID and a fork id only', () => {
    expect(isDirectChatId(CHAT)).toBe(true);
    expect(isDirectChatId(`fork_${'a'.repeat(64)}`)).toBe(true);
    expect(isDirectChatId('temp-chat')).toBe(false);
    expect(isDirectChatId(`fork_${'a'.repeat(63)}`)).toBe(false);
  });
});
```

- [ ] **Step 2: Run the tests and make sure they fail**

Run: `pnpm vitest run tests/direct/config.test.ts tests/direct/request.test.ts`
Expected: FAIL, because `src/direct/config.ts` and `src/direct/request.ts` do not exist.

- [ ] **Step 3: Write the config module**

Create `src/direct/config.ts`:

```typescript
// Spec 1 (docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-design.md) section 11.
// The direct native chat route reads these env values. Each request reads them again,
// so a config change needs no code change.

export interface DirectEnv {
  DIRECT_CHAT_ENABLED?: string;
  DIRECT_CHAT_HOSTS?: string;
  DIRECT_CHAT_ORIGINS?: string;
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  SUPABASE_JWT_AUDIENCE?: string;
  SUPABASE_JWT_ALGORITHMS?: string;
}

export interface SupabaseAuthConfig {
  /** HTTPS origin of the Supabase project, with no trailing slash. */
  url: string;
  /** Identifies the app to Supabase Auth. It is public and is not a user credential. */
  publishableKey: string;
  issuer: string;
  jwksUrl: string;
  audience: string;
  algorithms: string[];
}

export interface DirectConfig {
  enabled: boolean;
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  supabase: { ok: true; value: SupabaseAuthConfig } | { ok: false; reason: string };
}

// A shared HS256 secret can make user tokens, so it never goes into this Worker (spec 1 section 4.2).
const ALLOWED_ALGORITHMS: ReadonlySet<string> = new Set(['ES256', 'RS256']);

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0);
}

function readSupabase(env: DirectEnv): DirectConfig['supabase'] {
  let url: URL;
  try {
    url = new URL(env.SUPABASE_URL ?? '');
  } catch {
    return { ok: false, reason: 'SUPABASE_URL is not a URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'SUPABASE_URL must use https' };
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim() ?? '';
  if (publishableKey.length === 0) return { ok: false, reason: 'SUPABASE_PUBLISHABLE_KEY is not set' };
  const algorithms = list(env.SUPABASE_JWT_ALGORITHMS ?? 'ES256');
  if (algorithms.length === 0 || algorithms.some((alg) => !ALLOWED_ALGORITHMS.has(alg))) {
    return { ok: false, reason: 'SUPABASE_JWT_ALGORITHMS allows only ES256 and RS256' };
  }
  const audience = env.SUPABASE_JWT_AUDIENCE?.trim() || 'authenticated';
  const origin = url.origin;
  return {
    ok: true,
    value: {
      url: origin,
      publishableKey,
      issuer: `${origin}/auth/v1`,
      jwksUrl: `${origin}/auth/v1/.well-known/jwks.json`,
      audience,
      algorithms,
    },
  };
}

export function readDirectConfig(env: DirectEnv): DirectConfig {
  return {
    enabled: env.DIRECT_CHAT_ENABLED === 'true',
    hosts: new Set(list(env.DIRECT_CHAT_HOSTS).map((host) => host.toLowerCase())),
    origins: new Set(list(env.DIRECT_CHAT_ORIGINS)),
    supabase: readSupabase(env),
  };
}
```

- [ ] **Step 4: Write the request checks**

Create `src/direct/request.ts`:

```typescript
import { PROXY_SECRET_HEADER } from '../auth';
import type { DirectConfig } from './config';

/** Spec 1 section 5: the native WebSocket route. */
export const DIRECT_WS_PATH = '/v1/chat/ws';

const MAX_AUTHORIZATION_BYTES = 16 * 1024 + 'Bearer '.length;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORK_ID = /^fork_[0-9a-f]{64}$/;
const BEARER_JWT = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** A UUID, or the id of a fork of a shared chat (forkChatId in src/sharing.ts). */
export function isDirectChatId(value: string): boolean {
  return UUID.test(value) || FORK_ID.test(value);
}

export interface DirectRequestError {
  ok: false;
  status: 400 | 401 | 403 | 404 | 426;
  code: string;
  message: string;
}

export type DirectUpgrade = { ok: true; chatId: string; token: string } | DirectRequestError;

function fail(status: DirectRequestError['status'], code: string, message: string): DirectRequestError {
  return { ok: false, status, code, message };
}

/**
 * Spec 1 section 10, step 1: checks that cost nothing, before any token work.
 * Identity never comes from the request. Only the verified token gives it.
 */
export function parseDirectUpgrade(request: Request, config: DirectConfig): DirectUpgrade {
  const url = new URL(request.url);
  if (!config.hosts.has(url.hostname.toLowerCase())) return fail(404, 'not_found', 'not found');
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return fail(426, 'upgrade_required', 'this route takes a websocket upgrade only');
  }
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'chat_id') return fail(400, 'invalid_request', 'the query takes chat_id only');
  const chatId = url.searchParams.get('chat_id') ?? '';
  if (!isDirectChatId(chatId)) return fail(400, 'invalid_request', 'chat_id is not valid');
  if (request.headers.has(PROXY_SECRET_HEADER)) {
    return fail(400, 'invalid_request', 'this route does not take the proxy secret');
  }
  const origin = request.headers.get('Origin');
  if (origin !== null && !config.origins.has(origin)) return fail(403, 'origin_not_allowed', 'origin not allowed');
  const authorization = request.headers.get('Authorization') ?? '';
  if (new TextEncoder().encode(authorization).length > MAX_AUTHORIZATION_BYTES) {
    return fail(401, 'auth_invalid', 'the credential is too large');
  }
  const token = BEARER_JWT.exec(authorization)?.[1];
  if (token === undefined) return fail(401, 'auth_invalid', 'one bearer token is required');
  return { ok: true, chatId, token };
}
```

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/config.test.ts tests/direct/request.test.ts`
Expected: PASS.

- [ ] **Step 6: Add the vars and the rate-limit bindings**

In `wrangler.jsonc`, add these keys to the top-level `vars`, to `env.staging.vars` and to `env.production.vars`:

```jsonc
        // Spec 1: the direct native chat route. It stays off until the owner sets the host,
        // the Origin list and the publishable key, and then sets DIRECT_CHAT_ENABLED to "true".
        "DIRECT_CHAT_ENABLED": "false",
        "DIRECT_CHAT_HOSTS": "",
        "DIRECT_CHAT_ORIGINS": "",
        "SUPABASE_URL": "https://jcwjehiiilfougysswis.supabase.co",
        "SUPABASE_PUBLISHABLE_KEY": "",
        "SUPABASE_JWT_AUDIENCE": "authenticated",
        "SUPABASE_JWT_ALGORITHMS": "ES256",
```

Add this block at the top level, after `ai_search`, and the same block in `env.staging` (namespace ids `2001` and `2002`) and in `env.production` (namespace ids `3001` and `3002`). Bindings are not inherited by named envs.

```jsonc
    // Spec 1 section 10: abuse limits for the direct route. They are not exact quotas.
    // The owner checks that these namespace ids are free in the account before the first deploy.
    "ratelimits": [
        { "name": "DIRECT_IP_LIMITER", "namespace_id": "1001", "simple": { "limit": 300, "period": 60 } },
        { "name": "DIRECT_USER_LIMITER", "namespace_id": "1002", "simple": { "limit": 60, "period": 60 } },
    ],
```

In `vitest.config.ts`, add to `miniflare.bindings`:

```typescript
          // Direct route test values. The gate stays off here. Route tests pass their own env.
          DIRECT_CHAT_HOSTS: 'chat.test',
          DIRECT_CHAT_ORIGINS: 'https://chat.test',
          SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
```

In `.dev.vars.example`, add:

```text
# Spec 1 direct chat route, local only. Set the publishable key of the project to test with the app.
# DIRECT_CHAT_ENABLED=true
# DIRECT_CHAT_HOSTS=localhost,127.0.0.1
# DIRECT_CHAT_ORIGINS=http://localhost:8787,http://127.0.0.1:8787
# SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

Run: `pnpm types`
Expected: `worker-configuration.d.ts` now has `DIRECT_IP_LIMITER: RateLimit`, `DIRECT_USER_LIMITER: RateLimit` and the seven vars.

- [ ] **Step 7: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`
Expected: both pass. The full suite also proves that miniflare accepts the `ratelimits` bindings.

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/config.ts src/direct/request.ts tests/direct/config.test.ts tests/direct/request.test.ts wrangler.jsonc worker-configuration.d.ts vitest.config.ts .dev.vars.example
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): config and upgrade checks for the direct chat route (spec 1)"
```

---

### Task 2: Token check with `jose` and the Supabase user lookup

**Files:**
- Modify: `package.json`, `pnpm-lock.yaml` (`jose` 6)
- Create: `src/direct/auth.ts`
- Test: `tests/direct/auth.test.ts`

**Interfaces:**
- Consumes: `SupabaseAuthConfig` (Task 1), `isUuid` (Task 1).
- Produces:
  - `interface DirectPrincipal { user_id: string; session_id: string; expires_at: number /* Unix s */ }`
  - `type UserLookup = { kind: 'user'; id: string } | { kind: 'invalid' } | { kind: 'unavailable' }`
  - `type VerifyResult = { ok: true; principal: DirectPrincipal } | { ok: false; kind: 'invalid' | 'expired' | 'unavailable'; reason: string }`
  - `type TokenVerifier = (token: string) => Promise<VerifyResult>`
  - `type FetchLike = (input: string, init: RequestInit) => Promise<Response>`
  - `createTokenVerifier(deps: { getKey: JWTVerifyGetKey; lookupUser(token): Promise<UserLookup>; issuer; audience: string; algorithms: string[]; now?(): number }): TokenVerifier`
  - `lookupSupabaseUser(config: SupabaseAuthConfig, token: string, fetcher?: FetchLike): Promise<UserLookup>`
  - `supabaseTokenVerifier(config: SupabaseAuthConfig): TokenVerifier`

- [ ] **Step 1: Add `jose`**

Run: `pnpm add jose@^6`
Expected: `package.json` lists `"jose": "^6.2.12"` (or a later 6.x) under `dependencies`.

- [ ] **Step 2: Write the failing test**

Create `tests/direct/auth.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTVerifyGetKey } from 'jose';
import {
  createTokenVerifier,
  lookupSupabaseUser,
  type FetchLike,
  type TokenVerifier,
  type UserLookup,
} from '../../src/direct/auth';
import type { SupabaseAuthConfig } from '../../src/direct/config';

const ISSUER = 'https://project.supabase.co/auth/v1';
const USER = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const NOW_S = 1_800_000_000;

interface Keys { privateKey: CryptoKey; getKey: JWTVerifyGetKey }

async function keys(kid = 'k1'): Promise<Keys> {
  const pair = await generateKeyPair('ES256');
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid, alg: 'ES256', use: 'sig' };
  return { privateKey: pair.privateKey, getKey: createLocalJWKSet({ keys: [jwk] }) };
}

interface TokenOptions {
  iss?: string;
  aud?: string;
  sub?: string;
  exp?: number | null;
  claims?: Record<string, unknown>;
}

async function sign(privateKey: CryptoKey, options: TokenOptions = {}, kid = 'k1'): Promise<string> {
  let jwt = new SignJWT({ role: 'authenticated', session_id: SESSION, ...options.claims })
    .setProtectedHeader({ alg: 'ES256', kid })
    .setSubject(options.sub ?? USER)
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? 'authenticated')
    .setIssuedAt(NOW_S - 10);
  if (options.exp !== null) jwt = jwt.setExpirationTime(options.exp ?? NOW_S + 3600);
  return jwt.sign(privateKey);
}

function verifier(getKey: JWTVerifyGetKey, lookupUser: (token: string) => Promise<UserLookup> = async () => ({ kind: 'user', id: USER }), now = () => NOW_S * 1000): TokenVerifier {
  return createTokenVerifier({ getKey, lookupUser, issuer: ISSUER, audience: 'authenticated', algorithms: ['ES256'], now });
}

describe('createTokenVerifier', () => {
  it('accepts a valid ES256 token and builds the principal from its claims', async () => {
    const k = await keys();
    expect(await verifier(k.getKey)(await sign(k.privateKey))).toEqual({
      ok: true,
      principal: { user_id: USER, session_id: SESSION, expires_at: NOW_S + 3600 },
    });
  });

  it.each([
    ['a wrong issuer', { iss: 'https://other.supabase.co/auth/v1' }],
    ['a wrong audience', { aud: 'service' }],
    ['the anon role', { claims: { role: 'anon' } }],
    ['the service role', { claims: { role: 'service_role' } }],
    ['no exp', { exp: null }],
    ['a sub that is not a uuid', { sub: 'user-1' }],
    ['no session_id', { claims: { session_id: undefined } }],
    ['an anonymous user', { claims: { is_anonymous: true } }],
  ])('refuses a token with %s as invalid', async (_name, options: TokenOptions) => {
    const k = await keys();
    const result = await verifier(k.getKey)(await sign(k.privateKey, options));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('reports an expired token as expired', async () => {
    const k = await keys();
    const result = await verifier(k.getKey)(await sign(k.privateKey, { exp: NOW_S - 1 }));
    expect(result.ok ? 'ok' : result.kind).toBe('expired');
  });

  it('refuses a signature from another key', async () => {
    const trusted = await keys();
    const other = await keys();
    const result = await verifier(trusted.getKey)(await sign(other.privateKey));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses an unknown key id', async () => {
    const trusted = await keys('k1');
    const result = await verifier(trusted.getKey)(await sign(trusted.privateKey, {}, 'k2'));
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses an HS256 token, because only ES256 is allowed', async () => {
    const k = await keys();
    const hs = await new SignJWT({ role: 'authenticated', session_id: SESSION })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER).setIssuer(ISSUER).setAudience('authenticated').setExpirationTime(NOW_S + 3600)
      .sign(new TextEncoder().encode('a shared secret that is long enough for HS256'));
    const result = await verifier(k.getKey)(hs);
    expect(result.ok ? 'ok' : result.kind).toBe('invalid');
  });

  it('refuses a token when the auth server reports another user or rejects it', async () => {
    const k = await keys();
    const token = await sign(k.privateKey);
    const other = await verifier(k.getKey, async () => ({ kind: 'user', id: '44444444-4444-4444-8444-444444444444' }))(token);
    const rejected = await verifier(k.getKey, async () => ({ kind: 'invalid' }))(token);
    expect([other.ok ? 'ok' : other.kind, rejected.ok ? 'ok' : rejected.kind]).toEqual(['invalid', 'invalid']);
  });

  it('reports an auth server outage and a JWKS outage as unavailable, never as invalid', async () => {
    const k = await keys();
    const token = await sign(k.privateKey);
    const authDown = await verifier(k.getKey, async () => ({ kind: 'unavailable' }))(token);
    const jwksDown = await verifier(async () => { throw new TypeError('network connection lost'); })(token);
    expect([authDown.ok ? 'ok' : authDown.kind, jwksDown.ok ? 'ok' : jwksDown.kind]).toEqual(['unavailable', 'unavailable']);
  });

  it('checks expiry again after the auth server lookup', async () => {
    const k = await keys();
    let now = NOW_S * 1000;
    const verify = verifier(k.getKey, async () => {
      now = (NOW_S + 3601) * 1000;
      return { kind: 'user', id: USER };
    }, () => now);
    const result = await verify(await sign(k.privateKey));
    expect(result.ok ? 'ok' : result.kind).toBe('expired');
  });
});

describe('lookupSupabaseUser', () => {
  const config: SupabaseAuthConfig = {
    url: 'https://project.supabase.co',
    publishableKey: 'sb_publishable_test',
    issuer: ISSUER,
    jwksUrl: `${ISSUER}/.well-known/jwks.json`,
    audience: 'authenticated',
    algorithms: ['ES256'],
  };

  function reply(status: number, body: string): FetchLike {
    return async () => new Response(body, { status });
  }

  it('sends the token and the publishable key, and reads the user id', async () => {
    let seen: { url: string; headers: Headers } | undefined;
    const fetcher: FetchLike = async (input, init) => {
      seen = { url: input, headers: new Headers(init.headers) };
      return new Response(JSON.stringify({ id: USER }), { status: 200 });
    };
    expect(await lookupSupabaseUser(config, 'tok', fetcher)).toEqual({ kind: 'user', id: USER });
    expect(seen?.url).toBe('https://project.supabase.co/auth/v1/user');
    expect(seen?.headers.get('Authorization')).toBe('Bearer tok');
    expect(seen?.headers.get('apikey')).toBe('sb_publishable_test');
  });

  it.each([
    [401, 'invalid'],
    [403, 'invalid'],
    [400, 'invalid'],
    [429, 'unavailable'],
    [503, 'unavailable'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    expect((await lookupSupabaseUser(config, 'tok', reply(status, '{}'))).kind).toBe(kind);
  });

  it('maps a network failure and a body without an id to unavailable', async () => {
    const down: FetchLike = async () => { throw new TypeError('network'); };
    expect((await lookupSupabaseUser(config, 'tok', down)).kind).toBe('unavailable');
    expect((await lookupSupabaseUser(config, 'tok', reply(200, 'not json'))).kind).toBe('unavailable');
    expect((await lookupSupabaseUser(config, 'tok', reply(200, '{}'))).kind).toBe('unavailable');
  });
});
```

- [ ] **Step 3: Run the test and make sure it fails**

Run: `pnpm vitest run tests/direct/auth.test.ts`
Expected: FAIL, because `src/direct/auth.ts` does not exist.

- [ ] **Step 4: Write the module**

Create `src/direct/auth.ts`:

```typescript
// Spec 1 section 4.2. The direct route checks the Supabase access token here.
// Public keys verify a token. They cannot make one, so this Worker holds no signing secret.
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { SupabaseAuthConfig } from './config';
import { isUuid } from './request';

export interface DirectPrincipal {
  user_id: string;
  session_id: string;
  /** Unix seconds, from the verified token. */
  expires_at: number;
}

export type UserLookup = { kind: 'user'; id: string } | { kind: 'invalid' } | { kind: 'unavailable' };

export type VerifyResult =
  | { ok: true; principal: DirectPrincipal }
  | { ok: false; kind: 'invalid' | 'expired' | 'unavailable'; reason: string };

export type TokenVerifier = (token: string) => Promise<VerifyResult>;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TokenVerifierDeps {
  getKey: JWTVerifyGetKey;
  lookupUser: (token: string) => Promise<UserLookup>;
  issuer: string;
  audience: string;
  algorithms: string[];
  now?: () => number;
}

const AUTH_TIMEOUT_MS = 5_000;
const JWKS_CACHE_MS = 600_000;
const JWKS_COOLDOWN_MS = 30_000;

function invalid(reason: string): VerifyResult {
  return { ok: false, kind: 'invalid', reason };
}

function unavailable(reason: string): VerifyResult {
  return { ok: false, kind: 'unavailable', reason };
}

function fromJoseError(error: unknown): VerifyResult {
  if (error instanceof errors.JWTExpired) return { ok: false, kind: 'expired', reason: error.code };
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return unavailable(error.code);
  if (error instanceof errors.JOSEError) {
    // A plain JOSEError comes from the key set fetch (for example a reply that is not 200), not from the token.
    return error.code === 'ERR_JOSE_GENERIC' ? unavailable(error.code) : invalid(error.code);
  }
  // A network error from the key set fetch. An outage never counts as a bad token.
  return unavailable('jwks fetch failed');
}

export function createTokenVerifier(deps: TokenVerifierDeps): TokenVerifier {
  const now = deps.now ?? Date.now;
  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, deps.getKey, {
        algorithms: deps.algorithms,
        issuer: deps.issuer,
        audience: deps.audience,
        requiredClaims: ['exp', 'sub', 'session_id', 'role'],
        clockTolerance: 0,
        currentDate: new Date(now()),
      }));
    } catch (error) {
      return fromJoseError(error);
    }
    const { sub, exp, iat } = payload;
    const sessionId = payload['session_id'];
    if (typeof sub !== 'string' || !isUuid(sub)) return invalid('sub is not a uuid');
    if (typeof sessionId !== 'string' || !isUuid(sessionId)) return invalid('session_id is not a uuid');
    if (payload['role'] !== 'authenticated') return invalid('role is not authenticated');
    if (payload['is_anonymous'] === true) return invalid('anonymous users cannot use this route');
    if (typeof exp !== 'number' || !Number.isInteger(exp)) return invalid('exp is not an integer');
    if (iat !== undefined && iat * 1000 > now()) return invalid('iat is in the future');
    const user = await deps.lookupUser(token);
    if (user.kind === 'unavailable') return unavailable('auth server unavailable');
    if (user.kind === 'invalid' || user.id !== sub) return invalid('auth server did not confirm the user');
    // The lookup awaited. Check the expiry again before the caller accepts a socket.
    if (exp * 1000 <= now()) return { ok: false, kind: 'expired', reason: 'token expired' };
    return { ok: true, principal: { user_id: sub, session_id: sessionId, expires_at: exp } };
  };
}

/** Supabase getUser over plain fetch: the stateless server check of spec 1 section 4.2, step 5. */
export async function lookupSupabaseUser(
  config: SupabaseAuthConfig,
  token: string,
  fetcher: FetchLike = (input, init) => fetch(input, init),
): Promise<UserLookup> {
  let response: Response;
  try {
    response = await fetcher(`${config.url}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: config.publishableKey },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
  } catch {
    return { kind: 'unavailable' };
  }
  if (response.status === 429 || response.status >= 500) return { kind: 'unavailable' };
  if (!response.ok) return { kind: 'invalid' };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: 'unavailable' };
  }
  if (typeof body === 'object' && body !== null && 'id' in body && typeof body.id === 'string') {
    return { kind: 'user', id: body.id };
  }
  return { kind: 'unavailable' };
}

// One key set for each JWKS URL in this isolate. jose caches the keys inside it.
// This is the Worker isolate, not a Durable Object, so the DO no-cache rule does not apply.
const remoteKeySets = new Map<string, JWTVerifyGetKey>();

function remoteKeySet(jwksUrl: string): JWTVerifyGetKey {
  let getKey = remoteKeySets.get(jwksUrl);
  if (getKey === undefined) {
    getKey = createRemoteJWKSet(new URL(jwksUrl), {
      cacheMaxAge: JWKS_CACHE_MS,
      cooldownDuration: JWKS_COOLDOWN_MS,
      timeoutDuration: AUTH_TIMEOUT_MS,
    });
    remoteKeySets.set(jwksUrl, getKey);
  }
  return getKey;
}

export function supabaseTokenVerifier(config: SupabaseAuthConfig): TokenVerifier {
  return createTokenVerifier({
    getKey: remoteKeySet(config.jwksUrl),
    lookupUser: (token) => lookupSupabaseUser(config, token),
    issuer: config.issuer,
    audience: config.audience,
    algorithms: config.algorithms,
  });
}
```

- [ ] **Step 5: Run the test and make sure it passes**

Run: `pnpm vitest run tests/direct/auth.test.ts`
Expected: PASS.

- [ ] **Step 6: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add package.json pnpm-lock.yaml src/direct/auth.ts tests/direct/auth.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): verify Supabase access tokens with jose and getUser (spec 1 section 4)"
```

---

### Task 3: Socket attachments and the strict direct frames

**Files:**
- Create: `src/direct/attachment.ts`, `src/direct/frames.ts`
- Test: `tests/direct/attachment.test.ts`, `tests/direct/frames.test.ts`

**Interfaces:**
- Consumes: `DirectPrincipal` (Task 2), `isUuid` (Task 1), `ServerFrame` from `src/wire/frames.ts`.
- Produces:
  - `interface LegacyAttachment { mode: 'legacy'; user_id: string; chat_id: string }`
  - `interface DirectAttachment { v: 2; mode: 'direct'; protocol: 1; connection_id; user_id; session_id; chat_id: string; expires_at: number; resume_pending: boolean; resume_deadline_at: number; frame_window_started_at: number; frame_count: number }`
  - `type SocketAttachment = LegacyAttachment | DirectAttachment`
  - `RESUME_DEADLINE_MS = 15_000`, `FRAME_WINDOW_MS = 60_000`, `MAX_FRAMES_PER_WINDOW = 60`
  - `legacyAttachmentRecord(user_id, chat_id): { v: 1; mode: 'legacy'; user_id; chat_id }`
  - `newDirectAttachment(principal: DirectPrincipal, chat_id: string, connection_id: string, now: number): DirectAttachment`
  - `readAttachment(raw: unknown): SocketAttachment | null`
  - `countFrame(att: DirectAttachment, now: number): DirectAttachment`
  - Close codes: `CLOSE_AUTH_EXPIRED = 4401`, `CLOSE_NOT_OWNER = 4403`, `CLOSE_RESUME_TIMEOUT = 4408`, `CLOSE_INVALID_FRAME = 1008`, `CLOSE_TOO_MUCH = 1009`
  - `MAX_DIRECT_FRAME_BYTES = 65536`, `DIRECT_PROTOCOL = 1`
  - `type DirectUserBlock = { type: 'text'; text: string } | { type: 'mentions'; v: 1; items: Array<{ id: string; type: 'product' | 'category'; label: string }> }`
  - `type DirectClientFrame = { type: 'resume'; last_seq: number; turn_id?: string } | { type: 'user_msg'; turn_id: string; content: DirectUserBlock[] } | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: unknown[] }`
  - `type DirectParseResult = { ok: true; frame: DirectClientFrame } | { ok: false; close: 1008 | 1009; message: string }`
  - `parseDirectClientFrame(raw: string | ArrayBuffer): DirectParseResult`
  - `type DirectTurnStatus = 'not_found' | 'pending' | 'running' | 'waiting_input' | 'completed' | 'failed'`
  - `type DirectErrorCode = 'invalid_frame' | 'invalid_cursor' | 'turn_conflict' | 'resume_pending' | 'tool_pending' | 'rate_limited' | 'unknown_chat' | 'internal_error'`
  - `type DirectServerFrame` (session_ready, resume_begin, resume_complete, direct turn_end with `resume_seq`, user-row `block_end`, error) and `type OutboundFrame = ServerFrame | DirectServerFrame`
  - `sessionReadyFrame(att: DirectAttachment): DirectServerFrame`, `directError(code: DirectErrorCode, message: string, turnId?: string): DirectServerFrame`

- [ ] **Step 1: Write the failing tests**

Create `tests/direct/attachment.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import {
  RESUME_DEADLINE_MS,
  countFrame,
  legacyAttachmentRecord,
  newDirectAttachment,
  readAttachment,
} from '../../src/direct/attachment';

const principal = { user_id: 'u-1', session_id: 's-1', expires_at: 1_800_003_600 };
const NOW = 1_800_000_000_000;

describe('readAttachment', () => {
  it('reads an old legacy attachment and the new legacy record as legacy', () => {
    expect(readAttachment({ user_id: 'u-1', chat_id: 'c-1' })).toEqual({ mode: 'legacy', user_id: 'u-1', chat_id: 'c-1' });
    expect(readAttachment(legacyAttachmentRecord('u-1', 'c-1'))).toEqual({ mode: 'legacy', user_id: 'u-1', chat_id: 'c-1' });
  });

  it('reads a direct attachment back unchanged', () => {
    const att = newDirectAttachment(principal, 'c-1', 'conn-1', NOW);
    expect(readAttachment(JSON.parse(JSON.stringify(att)))).toEqual(att);
    expect(att.resume_pending).toBe(true);
    expect(att.resume_deadline_at).toBe(NOW + RESUME_DEADLINE_MS);
  });

  it.each([
    ['null', null],
    ['a string', 'u-1'],
    ['an unknown version', { v: 3, mode: 'direct' }],
    ['a direct mode with no expiry', { ...newDirectAttachment(principal, 'c-1', 'conn-1', NOW), expires_at: 'soon' }],
    ['a legacy record with an empty user', { user_id: '', chat_id: 'c-1' }],
    ['a mode with no version', { mode: 'direct', user_id: 'u-1', chat_id: 'c-1' }],
  ])('fails closed on %s', (_name, raw) => {
    expect(readAttachment(raw)).toBeNull();
  });
});

describe('countFrame', () => {
  it('counts frames in a 60 second window and starts a new window after it', () => {
    let att = newDirectAttachment(principal, 'c-1', 'conn-1', NOW);
    att = countFrame(att, NOW + 1_000);
    att = countFrame(att, NOW + 2_000);
    expect(att.frame_count).toBe(2);
    att = countFrame(att, NOW + 61_000);
    expect({ count: att.frame_count, start: att.frame_window_started_at }).toEqual({ count: 1, start: NOW + 61_000 });
  });
});
```

Create `tests/direct/frames.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { parseDirectClientFrame } from '../../src/direct/frames';

const TURN = '55555555-5555-4555-8555-555555555555';

function userMsg(content: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'user_msg', turn_id: TURN, content, ...extra });
}

function closeOf(raw: string | ArrayBuffer): number | 'ok' {
  const result = parseDirectClientFrame(raw);
  return result.ok ? 'ok' : result.close;
}

describe('parseDirectClientFrame', () => {
  it('accepts the user_msg that the app sends, and keeps one mention per type and id', () => {
    const whey = { id: 'p1', type: 'product', label: 'Whey' };
    const result = parseDirectClientFrame(userMsg([
      { type: 'text', text: 'Is @Whey good?' },
      { type: 'mentions', v: 1, items: [whey, whey] },
    ]));
    expect(result).toEqual({
      ok: true,
      frame: {
        type: 'user_msg',
        turn_id: TURN,
        content: [{ type: 'text', text: 'Is @Whey good?' }, { type: 'mentions', v: 1, items: [whey] }],
      },
    });
  });

  it('accepts the answer frame of a question card', () => {
    const answer = {
      type: 'tool_result',
      turn_id: TURN,
      tool_use_id: 'mcq-1',
      content: [{ type: 'tool_result', tool_use_id: 'mcq-1', content: [{ type: 'json', json: { answers: [] } }] }],
    };
    expect(closeOf(JSON.stringify(answer))).toBe('ok');
  });

  it('accepts a resume with and without a turn id', () => {
    expect(parseDirectClientFrame(JSON.stringify({ type: 'resume', last_seq: 4 }))).toEqual({ ok: true, frame: { type: 'resume', last_seq: 4 } });
    expect(parseDirectClientFrame(JSON.stringify({ type: 'resume', last_seq: 4, turn_id: TURN })))
      .toEqual({ ok: true, frame: { type: 'resume', last_seq: 4, turn_id: TURN } });
  });

  it('accepts 8,000 characters and refuses 8,001', () => {
    expect(closeOf(userMsg([{ type: 'text', text: 'a'.repeat(8000) }]))).toBe('ok');
    expect(closeOf(userMsg([{ type: 'text', text: 'a'.repeat(8001) }]))).toBe(1008);
  });

  it('closes with 1009 for a frame over 64 KiB, before it parses JSON', () => {
    expect(closeOf(`{"type":"user_msg","pad":"${'x'.repeat(65_536)}"}`)).toBe(1009);
  });

  it.each([
    ['a binary frame', new ArrayBuffer(4)],
    ['text that is not JSON', '{nope'],
    ['an unknown type', JSON.stringify({ type: 'hello' })],
    ['a render_ack', JSON.stringify({ type: 'render_ack', tool_use_id: 't1' })],
    ['an injected tool_use block', userMsg([{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't', name: 'search_products', input: {} }])],
    ['a thinking block', userMsg([{ type: 'thinking', thinking: 'x' }])],
    ['an extra key', userMsg([{ type: 'text', text: 'hi' }], { role: 'assistant' })],
    ['an extra key in a text block', userMsg([{ type: 'text', text: 'hi', role: 'system' }])],
    ['no text block', userMsg([{ type: 'mentions', v: 1, items: [] }])],
    ['white space only', userMsg([{ type: 'text', text: '  \n' }])],
    ['17 text blocks', userMsg(Array.from({ length: 17 }, () => ({ type: 'text', text: 'x' })))],
    ['two mentions blocks', userMsg([{ type: 'text', text: 'x' }, { type: 'mentions', v: 1, items: [] }, { type: 'mentions', v: 1, items: [] }])],
    ['11 mentions', userMsg([{ type: 'text', text: 'x' }, { type: 'mentions', v: 1, items: Array.from({ length: 11 }, (_, i) => ({ id: `p${i}`, type: 'product', label: 'P' })) }])],
    ['a 301 character label', userMsg([{ type: 'text', text: 'x' }, { type: 'mentions', v: 1, items: [{ id: 'p', type: 'product', label: 'L'.repeat(301) }] }])],
    ['a 257 character id', userMsg([{ type: 'text', text: 'x' }, { type: 'mentions', v: 1, items: [{ id: 'i'.repeat(257), type: 'product', label: 'L' }] }])],
    ['a brand mention', userMsg([{ type: 'text', text: 'x' }, { type: 'mentions', v: 1, items: [{ id: 'b', type: 'brand', label: 'B' }] }])],
    ['a turn id that is not a uuid', JSON.stringify({ type: 'user_msg', turn_id: 'turn-1', content: [{ type: 'text', text: 'x' }] })],
    ['a negative cursor', JSON.stringify({ type: 'resume', last_seq: -1 })],
    ['a fractional cursor', JSON.stringify({ type: 'resume', last_seq: 1.5 })],
    ['a long tool_use_id', JSON.stringify({ type: 'tool_result', turn_id: TURN, tool_use_id: 't'.repeat(129), content: [] })],
  ])('closes with 1008 for %s', (_name, raw) => {
    expect(closeOf(raw)).toBe(1008);
  });
});
```

- [ ] **Step 2: Run the tests and make sure they fail**

Run: `pnpm vitest run tests/direct/attachment.test.ts tests/direct/frames.test.ts`
Expected: FAIL, because the modules do not exist.

- [ ] **Step 3: Write the attachment module**

Create `src/direct/attachment.ts`:

```typescript
// Spec 1 sections 6 and 7. Each socket keeps its context in its attachment, so it survives hibernation.
import type { DirectPrincipal } from './auth';

export interface LegacyAttachment {
  mode: 'legacy';
  user_id: string;
  chat_id: string;
}

export interface DirectAttachment {
  v: 2;
  mode: 'direct';
  protocol: 1;
  connection_id: string;
  user_id: string;
  session_id: string;
  chat_id: string;
  /** Unix seconds, from the verified token. */
  expires_at: number;
  resume_pending: boolean;
  /** Unix ms. The socket closes with 4408 if its first resume does not finish by then. */
  resume_deadline_at: number;
  frame_window_started_at: number;
  frame_count: number;
}

export type SocketAttachment = LegacyAttachment | DirectAttachment;

export const RESUME_DEADLINE_MS = 15_000;
export const FRAME_WINDOW_MS = 60_000;
export const MAX_FRAMES_PER_WINDOW = 60;

/** The legacy route writes this. Sockets from before this change carry { user_id, chat_id } with no v. */
export function legacyAttachmentRecord(
  user_id: string,
  chat_id: string,
): { v: 1; mode: 'legacy'; user_id: string; chat_id: string } {
  return { v: 1, mode: 'legacy', user_id, chat_id };
}

export function newDirectAttachment(
  principal: DirectPrincipal,
  chat_id: string,
  connection_id: string,
  now: number,
): DirectAttachment {
  return {
    v: 2,
    mode: 'direct',
    protocol: 1,
    connection_id,
    user_id: principal.user_id,
    session_id: principal.session_id,
    chat_id,
    expires_at: principal.expires_at,
    resume_pending: true,
    resume_deadline_at: now + RESUME_DEADLINE_MS,
    frame_window_started_at: now,
    frame_count: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Spec 1 section 7: an unknown or broken attachment fails closed (null). */
export function readAttachment(raw: unknown): SocketAttachment | null {
  if (!isRecord(raw)) return null;
  const version = raw['v'];
  if (version === undefined || version === 1) {
    if (version === undefined && raw['mode'] !== undefined) return null;
    if (version === 1 && raw['mode'] !== 'legacy') return null;
    const userId = raw['user_id'];
    const chatId = raw['chat_id'];
    return isText(userId) && isText(chatId) ? { mode: 'legacy', user_id: userId, chat_id: chatId } : null;
  }
  if (version !== 2 || raw['mode'] !== 'direct' || raw['protocol'] !== 1) return null;
  const connectionId = raw['connection_id'];
  const userId = raw['user_id'];
  const sessionId = raw['session_id'];
  const chatId = raw['chat_id'];
  const expiresAt = raw['expires_at'];
  const resumePending = raw['resume_pending'];
  const resumeDeadlineAt = raw['resume_deadline_at'];
  const windowStartedAt = raw['frame_window_started_at'];
  const frameCount = raw['frame_count'];
  if (!isText(connectionId) || !isText(userId) || !isText(sessionId) || !isText(chatId)) return null;
  if (!isWhole(expiresAt) || typeof resumePending !== 'boolean' || !isWhole(resumeDeadlineAt)) return null;
  if (!isWhole(windowStartedAt) || !isWhole(frameCount)) return null;
  return {
    v: 2,
    mode: 'direct',
    protocol: 1,
    connection_id: connectionId,
    user_id: userId,
    session_id: sessionId,
    chat_id: chatId,
    expires_at: expiresAt,
    resume_pending: resumePending,
    resume_deadline_at: resumeDeadlineAt,
    frame_window_started_at: windowStartedAt,
    frame_count: frameCount,
  };
}

/** Spec 1 section 10: 60 frames in 60 s for each direct socket, invalid frames included. */
export function countFrame(att: DirectAttachment, now: number): DirectAttachment {
  if (now - att.frame_window_started_at >= FRAME_WINDOW_MS) {
    return { ...att, frame_window_started_at: now, frame_count: 1 };
  }
  return { ...att, frame_count: att.frame_count + 1 };
}
```

- [ ] **Step 4: Write the frames module**

Create `src/direct/frames.ts`:

```typescript
// Spec 1 sections 6, 8 and 10: the direct socket protocol, version 1.
import type { ServerFrame } from '../wire/frames';
import type { DirectAttachment } from './attachment';
import { isUuid } from './request';

export const DIRECT_PROTOCOL = 1;
export const MAX_DIRECT_FRAME_BYTES = 64 * 1024;

export const CLOSE_AUTH_EXPIRED = 4401;
export const CLOSE_NOT_OWNER = 4403;
export const CLOSE_RESUME_TIMEOUT = 4408;
export const CLOSE_INVALID_FRAME = 1008;
export const CLOSE_TOO_MUCH = 1009;

const MAX_TEXT_UNITS = 8000;
const MAX_TEXT_BLOCKS = 16;
const MAX_MENTIONS = 10;
const MAX_MENTION_ID = 256;
const MAX_MENTION_LABEL = 300;
const MAX_TOOL_USE_ID = 128;

export interface DirectTextBlock {
  type: 'text';
  text: string;
}

export interface DirectMentionItem {
  id: string;
  type: 'product' | 'category';
  label: string;
}

export interface DirectMentionsBlock {
  type: 'mentions';
  v: 1;
  items: DirectMentionItem[];
}

export type DirectUserBlock = DirectTextBlock | DirectMentionsBlock;

export type DirectClientFrame =
  | { type: 'resume'; last_seq: number; turn_id?: string }
  | { type: 'user_msg'; turn_id: string; content: DirectUserBlock[] }
  | { type: 'tool_result'; turn_id: string; tool_use_id: string; content: unknown[] };

export type DirectParseResult =
  | { ok: true; frame: DirectClientFrame }
  | { ok: false; close: typeof CLOSE_INVALID_FRAME | typeof CLOSE_TOO_MUCH; message: string };

export type DirectTurnStatus = 'not_found' | 'pending' | 'running' | 'waiting_input' | 'completed' | 'failed';

export type DirectErrorCode =
  | 'invalid_frame'
  | 'invalid_cursor'
  | 'turn_conflict'
  | 'resume_pending'
  | 'tool_pending'
  | 'rate_limited'
  | 'unknown_chat'
  | 'internal_error';

export type DirectServerFrame =
  | { type: 'session_ready'; protocol: 1; connection_id: string; expires_at: number }
  | { type: 'resume_begin'; after_seq: number }
  | {
      type: 'resume_complete';
      replayed_through: number;
      resume_seq: number;
      turn: { turn_id: string; status: DirectTurnStatus } | null;
    }
  | { type: 'turn_end'; turn_id: string; seq: number; resume_seq: number }
  | { type: 'block_end'; seq: number; block: DirectUserBlock }
  | { type: 'error'; code: DirectErrorCode; message: string; turn_id?: string };

export type OutboundFrame = ServerFrame | DirectServerFrame;

export function sessionReadyFrame(att: DirectAttachment): DirectServerFrame {
  return { type: 'session_ready', protocol: DIRECT_PROTOCOL, connection_id: att.connection_id, expires_at: att.expires_at };
}

export function directError(code: DirectErrorCode, message: string, turnId?: string): DirectServerFrame {
  return turnId === undefined ? { type: 'error', code, message } : { type: 'error', code, message, turn_id: turnId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[] = allowed): boolean {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => keys.includes(key));
}

function invalid(message: string): DirectParseResult {
  return { ok: false, close: CLOSE_INVALID_FRAME, message };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function parseResume(frame: Record<string, unknown>): DirectParseResult {
  if (!hasOnlyKeys(frame, ['type', 'last_seq', 'turn_id'], ['type', 'last_seq'])) return invalid('resume has unknown fields');
  const lastSeq = frame['last_seq'];
  if (typeof lastSeq !== 'number' || !Number.isSafeInteger(lastSeq) || lastSeq < 0) {
    return invalid('resume.last_seq must be a whole number of 0 or more');
  }
  const turnId = frame['turn_id'];
  if (turnId === undefined) return { ok: true, frame: { type: 'resume', last_seq: lastSeq } };
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('resume.turn_id must be a uuid');
  return { ok: true, frame: { type: 'resume', last_seq: lastSeq, turn_id: turnId } };
}

function parseMentions(block: Record<string, unknown>): DirectMentionsBlock | string {
  if (!hasOnlyKeys(block, ['type', 'v', 'items']) || block['v'] !== 1) return 'mentions block has the wrong shape';
  const items = block['items'];
  if (!Array.isArray(items) || items.length > MAX_MENTIONS) return 'a message can have 10 mentions at most';
  const seen = new Set<string>();
  const kept: DirectMentionItem[] = [];
  for (const item of items) {
    if (!isRecord(item) || !hasOnlyKeys(item, ['id', 'type', 'label'])) return 'a mention has the wrong shape';
    const { id, type, label } = item;
    if (type !== 'product' && type !== 'category') return 'a mention type must be product or category';
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_MENTION_ID) return 'a mention id is not valid';
    if (typeof label !== 'string' || label.length === 0 || label.length > MAX_MENTION_LABEL) return 'a mention label is not valid';
    const key = `${type}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ id, type, label });
  }
  return { type: 'mentions', v: 1, items: kept };
}

function parseUserMsg(frame: Record<string, unknown>): DirectParseResult {
  if (!hasOnlyKeys(frame, ['type', 'turn_id', 'content'])) return invalid('user_msg has unknown fields');
  const turnId = frame['turn_id'];
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('user_msg.turn_id must be a uuid');
  const content = frame['content'];
  if (!Array.isArray(content)) return invalid('user_msg.content must be an array');
  const blocks: DirectUserBlock[] = [];
  let textBlocks = 0;
  let units = 0;
  let hasWords = false;
  let mentionBlocks = 0;
  for (const block of content) {
    if (!isRecord(block)) return invalid('a content block is not an object');
    if (block['type'] === 'text') {
      const text = block['text'];
      if (!hasOnlyKeys(block, ['type', 'text']) || typeof text !== 'string') return invalid('a text block has the wrong shape');
      textBlocks += 1;
      units += text.length;
      if (text.trim().length > 0) hasWords = true;
      blocks.push({ type: 'text', text });
      continue;
    }
    if (block['type'] === 'mentions') {
      mentionBlocks += 1;
      if (mentionBlocks > 1) return invalid('a message can have one mentions block');
      const mentions = parseMentions(block);
      if (typeof mentions === 'string') return invalid(mentions);
      blocks.push(mentions);
      continue;
    }
    // Spec 1 section 10: a user message carries text and mentions only.
    return invalid('a user message accepts text and mentions blocks only');
  }
  if (textBlocks === 0 || !hasWords) return invalid('a user message needs text');
  if (textBlocks > MAX_TEXT_BLOCKS) return invalid('a user message can have 16 text blocks at most');
  if (units > MAX_TEXT_UNITS) return invalid('a user message can have 8,000 characters at most');
  return { ok: true, frame: { type: 'user_msg', turn_id: turnId, content: blocks } };
}

function parseToolResult(frame: Record<string, unknown>): DirectParseResult {
  if (!hasOnlyKeys(frame, ['type', 'turn_id', 'tool_use_id', 'content'])) return invalid('tool_result has unknown fields');
  const turnId = frame['turn_id'];
  const toolUseId = frame['tool_use_id'];
  const content = frame['content'];
  if (typeof turnId !== 'string' || !isUuid(turnId)) return invalid('tool_result.turn_id must be a uuid');
  if (typeof toolUseId !== 'string' || toolUseId.length === 0 || toolUseId.length > MAX_TOOL_USE_ID) {
    return invalid('tool_result.tool_use_id is not valid');
  }
  if (!Array.isArray(content)) return invalid('tool_result.content must be an array');
  return { ok: true, frame: { type: 'tool_result', turn_id: turnId, tool_use_id: toolUseId, content } };
}

/** Spec 1 section 10. The caller closes the socket with the close code of a failure. */
export function parseDirectClientFrame(raw: string | ArrayBuffer): DirectParseResult {
  if (typeof raw !== 'string') return invalid('the direct route accepts text frames only');
  // A UTF-16 unit takes at least one UTF-8 byte, so a long string fails before the encode.
  if (raw.length > MAX_DIRECT_FRAME_BYTES || byteLength(raw) > MAX_DIRECT_FRAME_BYTES) {
    return { ok: false, close: CLOSE_TOO_MUCH, message: 'the frame is larger than 64 KiB' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid('the frame is not JSON');
  }
  if (!isRecord(parsed)) return invalid('the frame is not an object');
  switch (parsed['type']) {
    case 'resume':
      return parseResume(parsed);
    case 'user_msg':
      return parseUserMsg(parsed);
    case 'tool_result':
      return parseToolResult(parsed);
    default:
      return invalid('this frame type is not accepted on the direct route');
  }
}
```

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/attachment.test.ts tests/direct/frames.test.ts`
Expected: PASS.

- [ ] **Step 6: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/attachment.ts src/direct/frames.ts tests/direct/attachment.test.ts tests/direct/frames.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): socket attachments and strict direct frames (spec 1 sections 6, 10)"
```

---

### Task 4: One quota charge per turn, and the first unfinished trigger seq

**Files:**
- Modify: `src/database/schemas/user.ts`, `src/database/user-store.ts`, `src/database/migrations-list.ts`, `src/database/chat-store.ts`, `src/durable-objects/user.ts`
- Create: `src/database/migrations/0004_turn_charges.sql`, `src/database/migrations/meta/0004_snapshot.json` (generated), `src/database/migrations/meta/_journal.json` (generated)
- Test: `tests/user-do.test.ts` (add a `describe`), `tests/direct/chat-store.test.ts` (create)

**Interfaces:**
- Produces:
  - Table `turn_charges(key TEXT PRIMARY KEY, charged_at INTEGER NOT NULL)` with an index on `charged_at`.
  - `UserStore.hasTurnCharge(key: string): boolean`, `insertTurnCharge(key: string, charged_at: number): void`, `pruneTurnChargesBefore(cutoff: number): void`
  - `type TurnCharge = { ok: true; charged: boolean } | { ok: false; reason: 'rate_limited' }`
  - `UserDO.chargeTurnOnce(key: string): Promise<TurnCharge>`. The key is `<chat_id>:<turn_id>`.
  - `ChatStore.firstUnfinishedTriggerSeq(): number | undefined`: the lowest seq of a trigger row whose `turn_runs` row is `pending`, `running` or `waiting_frontend_tool`.

- [ ] **Step 1: Write the failing tests**

Add to the end of `tests/user-do.test.ts`:

```typescript
describe('UserDO.chargeTurnOnce (spec 1 section 10)', () => {
  async function throttleCount(stub: DurableObjectStub<import('../src/durable-objects/user').UserDO>): Promise<number> {
    return runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM throttle_events').one()['c']),
    );
  }

  it('charges a new turn once, and a retry of the same turn is free', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('charge-1'));
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: true, charged: true });
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: true, charged: false });
    expect(await stub.chargeTurnOnce('chat-1:turn-2')).toEqual({ ok: true, charged: true });
    expect(await throttleCount(stub)).toBe(2);
  });

  it('shares the 100 in 10 minutes budget with the legacy throttle and stores no charge when blocked', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('charge-2'));
    for (let i = 0; i < 100; i++) await stub.checkThrottle();
    expect(await stub.chargeTurnOnce('chat-1:turn-1')).toEqual({ ok: false, reason: 'rate_limited' });
    const stored = await runInDurableObject(stub, async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_charges').one()['c']),
    );
    expect(stored).toBe(0);
  });
});
```

Create `tests/direct/chat-store.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';

async function inChat<T>(name: string, run: (store: ChatStore, ctx: DurableObjectState) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage), ctx));
}

function seed(store: ChatStore, rows: Array<{ seq: number; role: 'user' | 'assistant'; turn_id?: string }>): void {
  for (const row of rows) {
    store.insertMessage({ seq: row.seq, role: row.role, content_json: '[{"type":"text","text":"x"}]', created_at: 1, turn_id: row.turn_id ?? null });
  }
}

describe('ChatStore.firstUnfinishedTriggerSeq', () => {
  it('is undefined when every turn is finished', async () => {
    const result = await inChat('first-unfinished-1', (store) => {
      seed(store, [{ seq: 1, role: 'user', turn_id: 't1' }, { seq: 2, role: 'assistant' }]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      store.completeTurnRun('t1', 2);
      return store.firstUnfinishedTriggerSeq();
    });
    expect(result).toBeUndefined();
  });

  it('gives the lowest trigger seq of a pending, running or waiting turn', async () => {
    const result = await inChat('first-unfinished-2', (store) => {
      seed(store, [
        { seq: 1, role: 'user', turn_id: 't1' },
        { seq: 2, role: 'assistant' },
        { seq: 3, role: 'user', turn_id: 't2' },
        { seq: 4, role: 'assistant' },
        { seq: 5, role: 'user', turn_id: 't3' },
      ]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      store.completeTurnRun('t1', 2);
      store.createPendingTurnRun({ turn_id: 't2', user_id: 'u', chat_id: 'c', now: 3 });
      store.markTurnRunWaitingForFrontendTool('t2', 'mcq-1', 4);
      store.createPendingTurnRun({ turn_id: 't3', user_id: 'u', chat_id: 'c', now: 5 });
      return store.firstUnfinishedTriggerSeq();
    });
    expect(result).toBe(3);
  });
});
```

- [ ] **Step 2: Run the tests and make sure they fail**

Run: `pnpm vitest run tests/user-do.test.ts tests/direct/chat-store.test.ts`
Expected: FAIL: `chargeTurnOnce` and `firstUnfinishedTriggerSeq` do not exist, and there is no `turn_charges` table.

- [ ] **Step 3: Add the table to the schema and generate the migration**

In `src/database/schemas/user.ts`, add before the type exports:

```typescript
// Spec 1 section 10: one quota charge for each direct turn. The key is `<chat_id>:<turn_id>`.
// A retry of the same turn finds its key and pays nothing. The daily alarm prunes keys older than 24h.
export const turnCharges = sqliteTable('turn_charges', {
  key: text('key').primaryKey(),
  charged_at: integer('charged_at').notNull(),
}, (t) => [
  index('turn_charges_charged_at_idx').on(t.charged_at),
]);
```

Run: `pnpm db:generate`
Expected: a new `src/database/migrations/0004_<random>.sql`, `meta/0004_snapshot.json`, and a new `_journal.json` entry.

Rename the SQL file to `src/database/migrations/0004_turn_charges.sql`. In `meta/_journal.json`, set the tag of the new entry to `0004_turn_charges`. The SQL file must hold exactly:

```text
CREATE TABLE `turn_charges` (
	`key` text PRIMARY KEY NOT NULL,
	`charged_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `turn_charges_charged_at_idx` ON `turn_charges` (`charged_at`);
```

In `src/database/migrations-list.ts`, add above `export const migrations`:

```typescript
const M0004_TURN_CHARGES = `CREATE TABLE \`turn_charges\` (
	\`key\` text PRIMARY KEY NOT NULL,
	\`charged_at\` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX \`turn_charges_charged_at_idx\` ON \`turn_charges\` (\`charged_at\`);`;
```

and add `{ id: 5, name: '0004_turn_charges', sql: M0004_TURN_CHARGES },` as the last entry of `migrations`.

- [ ] **Step 4: Add the store methods**

In `src/database/user-store.ts`, import `turnCharges` from `./schemas/user` and add to `UserStore`:

```typescript
  hasTurnCharge(key: string): boolean {
    return this.db
      .select({ key: turnCharges.key })
      .from(turnCharges)
      .where(eq(turnCharges.key, key))
      .limit(1)
      .all().length > 0;
  }

  insertTurnCharge(key: string, charged_at: number): void {
    this.db.insert(turnCharges).values({ key, charged_at }).run();
  }

  pruneTurnChargesBefore(cutoff: number): void {
    this.db.delete(turnCharges).where(lt(turnCharges.charged_at, cutoff)).run();
  }
```

In `src/database/chat-store.ts`, add to `ChatStore` after `getTriggerRow`:

```typescript
  /**
   * Spec 1 section 8: the trigger row of the oldest unfinished turn. A turn that waits for a tool
   * also counts, because its rows can still change. The stable resume_seq is this seq minus one.
   */
  firstUnfinishedTriggerSeq(): number | undefined {
    const row = this.storage.sql.exec<{ seq: number | null }>(
      `SELECT MIN(m.seq) AS seq
       FROM turn_runs r
       JOIN messages m ON m.turn_id = r.turn_id
       WHERE r.status IN ('pending', 'running', 'waiting_frontend_tool')`,
    ).toArray()[0];
    return row === undefined || row.seq === null ? undefined : Number(row.seq);
  }
```

- [ ] **Step 5: Add the charge to `UserDO`**

In `src/durable-objects/user.ts`, add after `GetProfileResult`:

```typescript
export type TurnCharge = { ok: true; charged: boolean } | { ok: false; reason: 'rate_limited' };
```

In `alarm()`, after `pruneThrottleEventsBefore(...)`, add:

```typescript
    new UserStore(this.ctx.storage).pruneTurnChargesBefore(Date.now() - 86_400_000);
```

Add after `checkThrottle()`:

```typescript
  /**
   * Spec 1 section 10: the direct route charges each (chat_id, turn_id) once, in the same
   * 100 in 10 minutes and 1,000 in a day budget as checkThrottle. A retry of the same turn is free.
   */
  async chargeTurnOnce(key: string): Promise<TurnCharge> {
    const store = new UserStore(this.ctx.storage);
    return this.ctx.storage.transactionSync((): TurnCharge => {
      if (store.hasTurnCharge(key)) return { ok: true, charged: false };
      const now = Date.now();
      if (store.countThrottleEventsSince(now - 600_000) >= 100) return { ok: false, reason: 'rate_limited' };
      if (store.countThrottleEventsSince(now - 86_400_000) >= 1000) return { ok: false, reason: 'rate_limited' };
      store.insertThrottleEvent(now);
      store.insertTurnCharge(key, now);
      return { ok: true, charged: true };
    });
  }
```

- [ ] **Step 6: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/user-do.test.ts tests/direct/chat-store.test.ts tests/migrate.test.ts tests/do-init.test.ts`
Expected: PASS. The migration tests still pass with five migrations.

- [ ] **Step 7: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/database tests/user-do.test.ts tests/direct/chat-store.test.ts src/durable-objects/user.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): one quota charge per turn and the first unfinished trigger seq (spec 1 sections 8, 10)"
```

---

### Task 5: Stable `resume_seq`, turn status and replay frames

**Files:**
- Create: `src/direct/resume.ts`
- Test: `tests/direct/resume.test.ts`

**Interfaces:**
- Consumes: `ChatStore.firstUnfinishedTriggerSeq()` (Task 4), `DirectTurnStatus` (Task 3), `projectPublicMessages` from `src/wire/public-content.ts`, `isHumanInputTool` from `src/llm/tool_specs.ts`.
- Produces:
  - `stableResumeSeq(store: ChatStore): number`: first unfinished trigger seq minus one, else the max replayable seq.
  - `directTurnStatus(store: ChatStore, turnId: string): DirectTurnStatus`
  - `interface Replay { frames: ServerFrame[]; replayedThrough: number }`
  - `replayFrames(store: ChatStore, afterSeq: number): Replay`: the public projection of rows above `afterSeq`, in the same frame shapes as the legacy replay.

- [ ] **Step 1: Write the failing test**

Create `tests/direct/resume.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { directTurnStatus, replayFrames, stableResumeSeq } from '../../src/direct/resume';
import {
  DISPLAY_EFFECT_TOOL_NAMES,
  HUMAN_INPUT_TOOL_NAMES,
  INTERNAL_TOOL_NAMES,
  PROXY_DATA_TOOL_NAMES,
} from '../../src/llm/tool_specs';

function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

const HUMAN = first(HUMAN_INPUT_TOOL_NAMES);
const DATA = first(PROXY_DATA_TOOL_NAMES);
const INTERNAL = first(INTERNAL_TOOL_NAMES);
const DISPLAY = first(DISPLAY_EFFECT_TOOL_NAMES);

async function inChat<T>(name: string, run: (store: ChatStore) => T): Promise<T> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
  return runInDurableObject(stub, async (_, ctx) => run(new ChatStore(ctx.storage)));
}

function row(store: ChatStore, seq: number, role: 'user' | 'assistant', content: unknown[], turnId?: string): void {
  store.insertMessage({ seq, role, content_json: JSON.stringify(content), created_at: seq, turn_id: turnId ?? null });
}

const text = (value: string) => ({ type: 'text', text: value });

describe('stableResumeSeq', () => {
  it('is 0 for an empty chat and the max replayable seq when every turn is finished', async () => {
    expect(await inChat('stable-1', (store) => stableResumeSeq(store))).toBe(0);
    const settled = await inChat('stable-2', (store) => {
      row(store, 1, 'user', [text('q')], 't1');
      row(store, 2, 'assistant', [text('a')]);
      store.createPendingTurnRun({ turn_id: 't1', user_id: 'u', chat_id: 'c', now: 1 });
      store.completeTurnRun('t1', 2);
      return stableResumeSeq(store);
    });
    expect(settled).toBe(2);
  });

  it('stays before the trigger of an unfinished turn, even when rows above it exist', async () => {
    const result = await inChat('stable-3', (store) => {
      row(store, 1, 'user', [text('q1')], 't1');
      row(store, 2, 'assistant', [text('a1')]);
      row(store, 3, 'user', [text('q2')], 't2');
      row(store, 4, 'assistant', [text('partial')]);
      store.createPendingTurnRun({ turn_id: 't2', user_id: 'u', chat_id: 'c', now: 3 });
      return stableResumeSeq(store);
    });
    expect(result).toBe(2);
  });
});

describe('directTurnStatus', () => {
  it('maps every stored state of a turn', async () => {
    const statuses = await inChat('status-1', (store) => {
      row(store, 1, 'user', [text('a')], 't-pending');
      row(store, 2, 'user', [text('b')], 't-running');
      row(store, 3, 'user', [text('c')], 't-done');
      row(store, 4, 'user', [text('d')], 't-failed');
      row(store, 5, 'user', [text('e')], 't-legacy');
      row(store, 6, 'user', [text('f')], 't-human');
      row(store, 7, 'assistant', [{ type: 'tool_use', id: 'mcq-1', name: HUMAN, input: {} }]);
      row(store, 8, 'user', [text('g')], 't-data');
      row(store, 9, 'assistant', [{ type: 'tool_use', id: 'data-1', name: DATA, input: {} }]);
      // Claim t-running while it is the only pending run. The claim order is created_at, then turn_id.
      store.createPendingTurnRun({ turn_id: 't-running', user_id: 'u', chat_id: 'c', now: 1 });
      store.claimNextPendingTurnRun(2);
      for (const id of ['t-pending', 't-done', 't-failed', 't-human', 't-data']) {
        store.createPendingTurnRun({ turn_id: id, user_id: 'u', chat_id: 'c', now: 3 });
      }
      store.completeTurnRun('t-done', 4);
      store.failTurnRun('t-failed', new Error('model error'), 4);
      store.markTurnRunWaitingForFrontendTool('t-human', 'mcq-1', 4);
      store.markTurnRunWaitingForFrontendTool('t-data', 'data-1', 4);
      return ['t-unknown', 't-pending', 't-running', 't-done', 't-failed', 't-legacy', 't-human', 't-data']
        .map((id) => directTurnStatus(store, id));
    });
    expect(statuses).toEqual(['not_found', 'pending', 'running', 'completed', 'failed', 'completed', 'waiting_input', 'running']);
  });
});

describe('replayFrames', () => {
  it('replays the public projection above the cursor in the legacy frame shapes', async () => {
    const replay = await inChat('replay-1', (store) => {
      row(store, 1, 'user', [text('q')], 't1');
      row(store, 2, 'assistant', [
        text('Here are options.'),
        { type: 'tool_use', id: 'show-1', name: DISPLAY, input: { a: 1 } },
        { type: 'tool_use', id: 'internal-1', name: INTERNAL, input: {} },
        { type: 'agent_activity', tool_use_id: 'internal-1', name: INTERNAL, label: 'Working', status: 'complete' },
      ]);
      row(store, 3, 'user', [{ type: 'tool_result', tool_use_id: 'internal-1', content: [text('secret')] }]);
      return replayFrames(store, 1);
    });
    expect(replay).toEqual({
      replayedThrough: 2,
      frames: [
        { type: 'block_end', seq: 2, block: text('Here are options.') },
        { type: 'tool_use', seq: 2, block: { type: 'tool_use', id: 'show-1', name: DISPLAY, input: { a: 1 } } },
        { type: 'agent_activity', seq: 2, block: { type: 'agent_activity', tool_use_id: 'internal-1', name: INTERNAL, label: 'Working', status: 'complete' } },
      ],
    });
  });

  it('replays nothing and keeps the cursor when no row is above it', async () => {
    const replay = await inChat('replay-2', (store) => {
      row(store, 1, 'user', [text('q')], 't1');
      return replayFrames(store, 1);
    });
    expect(replay).toEqual({ frames: [], replayedThrough: 1 });
  });
});
```

- [ ] **Step 2: Run the test and make sure it fails**

Run: `pnpm vitest run tests/direct/resume.test.ts`
Expected: FAIL, because `src/direct/resume.ts` does not exist.

- [ ] **Step 3: Write the module**

Create `src/direct/resume.ts`:

```typescript
// Spec 1 section 8: the stable cursor, the turn status and the replay of the direct resume exchange.
import type { ChatStore } from '../database/chat-store';
import { isHumanInputTool } from '../llm/tool_specs';
import type { ServerFrame } from '../wire/frames';
import { projectPublicMessages } from '../wire/public-content';
import type { DirectTurnStatus } from './frames';

/**
 * All public content at or below this seq is settled. An unfinished turn can still add
 * blocks to its rows, so the cursor stays before its trigger row. Conservative replay is
 * acceptable. Skipped content is not.
 */
export function stableResumeSeq(store: ChatStore): number {
  const firstUnfinished = store.firstUnfinishedTriggerSeq();
  return firstUnfinished === undefined ? store.maxReplayableSeq() : firstUnfinished - 1;
}

export function directTurnStatus(store: ChatStore, turnId: string): DirectTurnStatus {
  if (store.getTriggerRow(turnId) === undefined) return 'not_found';
  const run = store.getTurnRun(turnId);
  // A trigger row with no run row comes from before turn_runs existed. It is finished.
  if (run === undefined) return 'completed';
  switch (run.status) {
    case 'pending':
      return 'pending';
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'waiting_frontend_tool': {
      const toolName = run.pending_tool_use_id === null ? undefined : store.findToolUseName(run.pending_tool_use_id);
      // A data-tool wait is server work. It never asks the client for an answer.
      return toolName !== undefined && isHumanInputTool(toolName) ? 'waiting_input' : 'running';
    }
  }
}

export interface Replay {
  frames: ServerFrame[];
  replayedThrough: number;
}

/** The public projection above the cursor, in the frame shapes of the legacy replay. */
export function replayFrames(store: ChatStore, afterSeq: number): Replay {
  const frames: ServerFrame[] = [];
  let replayedThrough = afterSeq;
  for (const message of projectPublicMessages(store.listMessages())) {
    if (message.seq <= afterSeq) continue;
    for (const block of message.content) {
      if (block.type === 'tool_use') frames.push({ type: 'tool_use', seq: message.seq, block });
      else if (block.type === 'agent_activity') frames.push({ type: 'agent_activity', seq: message.seq, block });
      else frames.push({ type: 'block_end', seq: message.seq, block });
    }
    replayedThrough = Math.max(replayedThrough, message.seq);
  }
  return { frames, replayedThrough };
}
```

- [ ] **Step 4: Run the test and make sure it passes**

Run: `pnpm vitest run tests/direct/resume.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/resume.ts tests/direct/resume.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): stable resume_seq, turn status and replay frames (spec 1 section 8)"
```

---

### Task 6: The per-recipient send rule and the checked broadcast

**Files:**
- Create: `src/direct/broadcast.ts`
- Modify: `src/llm/stream.ts` (the sink), `src/durable-objects/chat.ts` (legacy attachment record, attachment reads, the echo broadcast)
- Test: `tests/direct/broadcast.test.ts` (create), `tests/llm/stream.test.ts` (the first sink test gives its sockets a legacy attachment)

**Interfaces:**
- Consumes: `readAttachment`, `legacyAttachmentRecord`, `SocketAttachment`, `DirectAttachment` (Task 3), `OutboundFrame`, close codes (Task 3), `ChatStore.getMeta()`.
- Produces:
  - `type SendKind = 'control' | 'replay' | 'live'`
  - `type SendDecision = 'send' | 'skip' | 'close_expired' | 'close_not_owner'`
  - `sendDecision(att: SocketAttachment, frame: OutboundFrame, kind: SendKind, ownerUserId: string | undefined, nowMs: number): SendDecision`
  - `safeClose(ws: WebSocket, code: number, reason: string): void`
  - `sendTo(ws: WebSocket, att: SocketAttachment, frame: OutboundFrame, kind: SendKind, ownerUserId: string | undefined, nowMs: number): boolean`
  - `broadcastFrame(ctx: DurableObjectState, frame: OutboundFrame, kind?: SendKind, only?: 'direct'): void`
- The rule (spec 1 section 7):
  - Legacy socket: every frame as before, except that a `live` frame skips a socket of a user who does not own the claimed chat.
  - Direct socket: an expired socket closes with `4401` on any send. A `control` frame always goes. Any other frame needs a claimed chat with this user as the owner: another owner closes the socket with `4403`. A `live` frame skips a socket whose resume is still pending, and skips the legacy `turn_end` (the one with no `resume_seq`).

- [ ] **Step 1: Write the failing test**

Create `tests/direct/broadcast.test.ts`:

```typescript
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { newDirectAttachment, type DirectAttachment, type LegacyAttachment } from '../../src/direct/attachment';
import { broadcastFrame, sendDecision } from '../../src/direct/broadcast';
import type { OutboundFrame } from '../../src/direct/frames';

const NOW = 1_800_000_000_000;
const OWNER = 'owner-1';
const delta: OutboundFrame = { type: 'delta', seq: 3, block: { type: 'text', text: 'x' } };
const legacyEnd: OutboundFrame = { type: 'turn_end', turn_id: 't1', seq: 3 };
const directEnd: OutboundFrame = { type: 'turn_end', turn_id: 't1', seq: 3, resume_seq: 3 };

function direct(userId: string, nowMs: number, change: Partial<DirectAttachment> = {}): DirectAttachment {
  const att = newDirectAttachment({ user_id: userId, session_id: 's-1', expires_at: Math.floor(nowMs / 1000) + 3600 }, 'c-1', 'conn-1', nowMs);
  return { ...att, resume_pending: false, ...change };
}

const legacy = (userId: string): LegacyAttachment => ({ mode: 'legacy', user_id: userId, chat_id: 'c-1' });

describe('sendDecision', () => {
  it.each([
    ['owner, live', direct(OWNER, NOW), delta, 'live', OWNER, 'send'],
    ['owner, replay while the resume is pending', direct(OWNER, NOW, { resume_pending: true }), delta, 'replay', OWNER, 'send'],
    ['owner, live while the resume is pending', direct(OWNER, NOW, { resume_pending: true }), delta, 'live', OWNER, 'skip'],
    ['expired, control', direct(OWNER, NOW, { expires_at: NOW / 1000 }), delta, 'control', OWNER, 'close_expired'],
    ['another user, live', direct('intruder', NOW), delta, 'live', OWNER, 'close_not_owner'],
    ['another user, control', direct('intruder', NOW), delta, 'control', OWNER, 'send'],
    ['unclaimed chat, live', direct(OWNER, NOW), delta, 'live', undefined, 'skip'],
    ['the legacy turn_end', direct(OWNER, NOW), legacyEnd, 'live', OWNER, 'skip'],
    ['the direct turn_end', direct(OWNER, NOW), directEnd, 'live', OWNER, 'send'],
    ['legacy owner, live', legacy(OWNER), delta, 'live', OWNER, 'send'],
    ['legacy other user, live', legacy('intruder'), delta, 'live', OWNER, 'skip'],
    ['legacy, unclaimed chat', legacy('intruder'), delta, 'live', undefined, 'send'],
    ['legacy, its turn_end', legacy(OWNER), legacyEnd, 'live', OWNER, 'send'],
  ] as const)('%s', (_name, att, frame, kind, owner, expected) => {
    expect(sendDecision(att, frame, kind, owner, NOW)).toBe(expected);
  });
});

describe('broadcastFrame', () => {
  it('sends to the owner, skips a pending socket, and closes expired and foreign direct sockets', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('broadcast-1'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, 'broadcast-1', ?, 1, 1)`,
        OWNER,
      );
      const now = Date.now();
      const watch = (attachment: object) => {
        const { 1: server } = new WebSocketPair();
        ctx.acceptWebSocket(server);
        server.serializeAttachment(attachment);
        const sent: string[] = [];
        const closed: number[] = [];
        const send = server.send.bind(server);
        server.send = ((message: string | ArrayBuffer | ArrayBufferView) => { sent.push(String(message)); return send(message); }) as typeof server.send;
        const close = server.close.bind(server);
        server.close = ((code?: number, reason?: string) => { closed.push(code ?? 0); return close(code, reason); }) as typeof server.close;
        return { sent, closed };
      };
      const owner = watch(direct(OWNER, now));
      const pending = watch(direct(OWNER, now, { resume_pending: true }));
      const expired = watch(direct(OWNER, now, { expires_at: Math.floor(now / 1000) - 1 }));
      const foreign = watch(direct('intruder', now));
      const legacyOwner = watch({ user_id: OWNER, chat_id: 'broadcast-1' });
      const legacyForeign = watch({ user_id: 'intruder', chat_id: 'broadcast-1' });
      const broken = watch({ v: 9 });
      broadcastFrame(ctx, delta);
      return { owner, pending, expired, foreign, legacyOwner, legacyForeign, broken };
    });
    expect(result.owner.sent).toHaveLength(1);
    expect(result.pending.sent).toHaveLength(0);
    expect(result.expired).toEqual({ sent: [], closed: [4401] });
    expect(result.foreign).toEqual({ sent: [], closed: [4403] });
    expect(result.legacyOwner.sent).toHaveLength(1);
    expect(result.legacyForeign.sent).toHaveLength(0);
    expect(result.broken.sent).toHaveLength(0);
  });

  it('sends a direct-only frame to direct sockets only', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('broadcast-2'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, 'broadcast-2', ?, 1, 1)`,
        OWNER,
      );
      const counts = { direct: 0, legacy: 0 };
      for (const [kind, attachment] of [['direct', direct(OWNER, Date.now())], ['legacy', { user_id: OWNER, chat_id: 'broadcast-2' }]] as const) {
        const { 1: server } = new WebSocketPair();
        ctx.acceptWebSocket(server);
        server.serializeAttachment(attachment);
        const send = server.send.bind(server);
        server.send = ((message: string | ArrayBuffer | ArrayBufferView) => { counts[kind] += 1; return send(message); }) as typeof server.send;
      }
      broadcastFrame(ctx, directEnd, 'live', 'direct');
      return counts;
    });
    expect(result).toEqual({ direct: 1, legacy: 0 });
  });
});
```

In `tests/llm/stream.test.ts`, in the test `emits to all attached open WebSockets`, add after `ctx.acceptWebSocket(server2);`:

```typescript
      // Spec 1 section 7: a socket with no attachment fails closed, so give each one a legacy attachment.
      server1.serializeAttachment({ user_id: 'u-sink', chat_id: 'sink-1' });
      server2.serializeAttachment({ user_id: 'u-sink', chat_id: 'sink-1' });
```

- [ ] **Step 2: Run the tests and make sure they fail**

Run: `pnpm vitest run tests/direct/broadcast.test.ts tests/llm/stream.test.ts`
Expected: FAIL in `broadcast.test.ts`, because `src/direct/broadcast.ts` does not exist. `stream.test.ts` passes.

- [ ] **Step 3: Write the module**

Create `src/direct/broadcast.ts`:

```typescript
// Spec 1 section 7: one send path, checked for each recipient of each frame.
import { ChatStore } from '../database/chat-store';
import { readAttachment, type SocketAttachment } from './attachment';
import { CLOSE_AUTH_EXPIRED, CLOSE_NOT_OWNER, type OutboundFrame } from './frames';

export type SendKind = 'control' | 'replay' | 'live';
export type SendDecision = 'send' | 'skip' | 'close_expired' | 'close_not_owner';

const OPEN = 1;

export function sendDecision(
  att: SocketAttachment,
  frame: OutboundFrame,
  kind: SendKind,
  ownerUserId: string | undefined,
  nowMs: number,
): SendDecision {
  if (att.mode === 'legacy') {
    // The legacy route keeps its frames. A live frame skips a user who does not own the chat.
    if (kind === 'live' && ownerUserId !== undefined && ownerUserId !== att.user_id) return 'skip';
    return 'send';
  }
  if (nowMs >= att.expires_at * 1000) return 'close_expired';
  if (kind === 'control') return 'send';
  // An unclaimed chat has no content to send.
  if (ownerUserId === undefined) return 'skip';
  if (ownerUserId !== att.user_id) return 'close_not_owner';
  if (kind === 'live') {
    // Live frames wait for the resume barrier.
    if (att.resume_pending) return 'skip';
    // The turn_end with no resume_seq is the legacy terminal. A direct socket gets its own after the outcome is stored.
    if (frame.type === 'turn_end' && !('resume_seq' in frame)) return 'skip';
  }
  return 'send';
}

export function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // The socket is already closing.
  }
}

export function sendTo(
  ws: WebSocket,
  att: SocketAttachment,
  frame: OutboundFrame,
  kind: SendKind,
  ownerUserId: string | undefined,
  nowMs: number,
): boolean {
  if (ws.readyState !== OPEN) return false;
  const decision = sendDecision(att, frame, kind, ownerUserId, nowMs);
  if (decision === 'close_expired') {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return false;
  }
  if (decision === 'close_not_owner') {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return false;
  }
  if (decision === 'skip') return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    // A dead socket. Persistence and replay cover the client.
    return false;
  }
}

/** Sends one frame to every socket of this chat. A socket with a broken attachment gets nothing. */
export function broadcastFrame(
  ctx: DurableObjectState,
  frame: OutboundFrame,
  kind: SendKind = 'live',
  only?: 'direct',
): void {
  const ownerUserId = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const nowMs = Date.now();
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) continue;
    if (only === 'direct' && att.mode !== 'direct') continue;
    sendTo(ws, att, frame, kind, ownerUserId, nowMs);
  }
}
```

- [ ] **Step 4: Use the checked broadcast in the sink and in `ChatDO`**

In `src/llm/stream.ts`, change the import of `buildServerFrame` to `import type { ServerFrame } from '../wire/frames';`, add `import { broadcastFrame } from '../direct/broadcast';`, and change `emit` in `createSink` to:

```typescript
    emit(frame: ServerFrame): void {
      // Spec 1 section 7: the checked broadcast decides for each recipient.
      broadcastFrame(ctx, frame, 'live');
    },
```

In `src/durable-objects/chat.ts`:

1. Remove `interface WsAttachment`. Add imports:

```typescript
import { legacyAttachmentRecord, readAttachment } from '../direct/attachment';
import { broadcastFrame, safeClose } from '../direct/broadcast';
import { CLOSE_INVALID_FRAME } from '../direct/frames';
```

2. In `fetch`, replace the `serializeAttachment({ user_id: userId, chat_id: chatId } satisfies WsAttachment)` call with `server.serializeAttachment(legacyAttachmentRecord(userId, chatId));`.
3. At the start of `webSocketMessage`, before `parseClientFrame`, add:

```typescript
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) {
      // Spec 1 section 7: an unknown attachment fails closed.
      safeClose(ws, CLOSE_INVALID_FRAME, 'invalid_attachment');
      return;
    }
    if (att.mode !== 'legacy') {
      safeClose(ws, CLOSE_INVALID_FRAME, 'unsupported_mode');
      return;
    }
```

   and replace `const { user_id, chat_id } = ws.deserializeAttachment() as WsAttachment;` with `const { user_id, chat_id } = att;`.
4. In `handleToolResult`, replace `const att = ws.deserializeAttachment() as WsAttachment;` with:

```typescript
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null) return;
```

5. In `handleUserMsg`, replace the two nested loops of the echo broadcast with:

```typescript
    // Echo the user row to every socket, checked for each recipient (spec 1 section 7).
    for (const block of frame.content) {
      broadcastFrame(this.ctx, { type: 'block_end', seq, block });
    }
```

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/broadcast.test.ts tests/llm/stream.test.ts tests/chat-ws.test.ts`
Expected: PASS. The legacy socket tests in `chat-ws.test.ts` still pass.

- [ ] **Step 6: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/broadcast.ts src/llm/stream.ts src/durable-objects/chat.ts tests/direct/broadcast.test.ts tests/llm/stream.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): check every recipient of every chat frame (spec 1 section 7)"
```

---

### Task 7: One alarm scheduler, a failed outcome, and the direct terminal `turn_end`

**Files:**
- Create: `src/direct/scheduler.ts`
- Modify: `src/durable-objects/chat.ts` (`alarm`), `src/llm/tool_loop.ts` (`RunTurnOutcome`)
- Test: `tests/direct/scheduler.test.ts`

**Interfaces:**
- Consumes: `readAttachment` (Task 3), `safeClose`, `broadcastFrame` (Task 6), `stableResumeSeq` (Task 5), close codes (Task 3).
- Produces:
  - `nextAlarmAt(input: { now: number; runnable: boolean; deadlines: readonly number[] }): number | null`
  - `directDeadlines(ctx: DurableObjectState): number[]`: token expiry of each open direct socket, plus the resume deadline while its resume is pending.
  - `scheduleNextAlarm(ctx: DurableObjectState): Promise<void>`: sets the alarm only when the new time is earlier than the current alarm.
  - `closeLapsedDirectSockets(ctx: DurableObjectState, now: number): void`: `4401` for an expired token, `4408` for a resume past its deadline.
  - `RunTurnOutcome` gains `{ status: 'failed'; error_code: string }`. `runTurn` returns it for a caught model error and for the iteration cap.
  - `ChatDO.alarm()`: close lapsed sockets, run one turn, store its outcome, send the direct terminal `{ type: 'turn_end', turn_id, seq, resume_seq }` to direct sockets, and always call `scheduleNextAlarm` at the end.

- [ ] **Step 1: Write the failing test**

Create `tests/direct/scheduler.test.ts`:

```typescript
import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { ChatStore } from '../../src/database/chat-store';
import { newDirectAttachment, type DirectAttachment } from '../../src/direct/attachment';
import { directTurnStatus } from '../../src/direct/resume';
import { closeLapsedDirectSockets, nextAlarmAt, scheduleNextAlarm } from '../../src/direct/scheduler';
import { runTurn } from '../../src/llm/tool_loop';

const OWNER = 'u-sched';

function direct(nowMs: number, change: Partial<DirectAttachment> = {}): DirectAttachment {
  const att = newDirectAttachment({ user_id: OWNER, session_id: 's-1', expires_at: Math.floor(nowMs / 1000) + 3600 }, 'c', 'conn-1', nowMs);
  return { ...att, resume_pending: false, ...change };
}

interface Watched { sent: string[]; closed: number[] }

function watch(ctx: DurableObjectState, attachment: object, onSend?: (message: string) => void): Watched {
  const { 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  server.serializeAttachment(attachment);
  const watched: Watched = { sent: [], closed: [] };
  const send = server.send.bind(server);
  server.send = ((message: string | ArrayBuffer | ArrayBufferView) => {
    watched.sent.push(String(message));
    onSend?.(String(message));
    return send(message);
  }) as typeof server.send;
  const close = server.close.bind(server);
  server.close = ((code?: number, reason?: string) => {
    watched.closed.push(code ?? 0);
    return close(code, reason);
  }) as typeof server.close;
  return watched;
}

function seedTurn(ctx: DurableObjectState, chatId: string): void {
  const now = Date.now();
  ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, ?, ?, ?)`,
    chatId, OWNER, now, now,
  );
  ctx.storage.sql.exec(
    `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (1, 'user', ?, ?, 't1')`,
    JSON.stringify([{ type: 'text', text: 'best omega-3?' }]), now,
  );
  new ChatStore(ctx.storage).createPendingTurnRun({ turn_id: 't1', user_id: OWNER, chat_id: chatId, now });
}

function mockAIText(text: string) {
  const enc = new TextEncoder();
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({
        choices: [{ delta: { role: 'assistant', content: text }, finish_reason: 'stop', index: 0 }],
      })}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }) as unknown as Awaited<ReturnType<typeof env.AI.run>>);
}

describe('nextAlarmAt', () => {
  it('takes the earliest of runnable work and the deadlines', () => {
    expect(nextAlarmAt({ now: 100, runnable: true, deadlines: [500] })).toBe(100);
    expect(nextAlarmAt({ now: 100, runnable: true, deadlines: [500, 50] })).toBe(50);
    expect(nextAlarmAt({ now: 100, runnable: false, deadlines: [300, 200] })).toBe(200);
    expect(nextAlarmAt({ now: 100, runnable: false, deadlines: [] })).toBeNull();
  });
});

describe('scheduleNextAlarm', () => {
  it('never moves the alarm later', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-later'));
    const alarm = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      await ctx.storage.setAlarm(now + 1_000);
      watch(ctx, direct(now));
      await scheduleNextAlarm(ctx);
      return { set: now + 1_000, now: await ctx.storage.getAlarm() };
    });
    expect(alarm.now).toBe(alarm.set);
  });

  it('an expiry deadline does not push a runnable turn later', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-runnable'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      watch(ctx, direct(now));
      seedTurn(ctx, 'sched-runnable');
      await scheduleNextAlarm(ctx);
      return { now, alarm: await ctx.storage.getAlarm() };
    });
    expect(result.alarm).not.toBeNull();
    expect(result.alarm ?? Infinity).toBeLessThanOrEqual(result.now + 1_000);
  });
});

describe('closeLapsedDirectSockets', () => {
  it('closes an expired socket with 4401 and a late resume with 4408, and leaves the rest open', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('sched-lapse'));
    const result = await runInDurableObject(stub, async (_, ctx) => {
      const now = Date.now();
      const expired = watch(ctx, direct(now, { expires_at: Math.floor(now / 1000) - 1 }));
      const late = watch(ctx, direct(now, { resume_pending: true, resume_deadline_at: now - 1 }));
      const healthy = watch(ctx, direct(now));
      const legacy = watch(ctx, { user_id: OWNER, chat_id: 'sched-lapse' });
      closeLapsedDirectSockets(ctx, now);
      return { expired: expired.closed, late: late.closed, healthy: healthy.closed, legacy: legacy.closed };
    });
    expect(result).toEqual({ expired: [4401], late: [4408], healthy: [], legacy: [] });
  });
});

describe('turns and direct sockets', () => {
  it('closes an expired socket on the next live frame and keeps the turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('lapse-turn'));
    const ai = mockAIText('Fish oil with EPA.');
    const result = await runInDurableObject(stub, async (_, ctx) => {
      seedTurn(ctx, 'lapse-turn');
      const expired = watch(ctx, direct(Date.now(), { expires_at: Math.floor(Date.now() / 1000) - 1 }));
      const outcome = await runTurn(ctx, env, 't1', OWNER, 'lapse-turn');
      const stored = ctx.storage.sql
        .exec("SELECT content_json FROM messages WHERE role = 'assistant'")
        .toArray()
        .map((row) => String(row['content_json']));
      return { outcome, sent: expired.sent, closed: expired.closed, stored };
    });
    ai.mockRestore();
    expect(result.outcome).toEqual({ status: 'completed' });
    expect(result.sent).toEqual([]);
    expect(result.closed).toEqual([4401]);
    expect(result.stored.some((json) => json.includes('Fish oil with EPA.'))).toBe(true);
  });

  it('sends the direct terminal turn_end only after the outcome is stored', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('terminal-order'));
    const ai = mockAIText('Magnesium glycinate.');
    const result = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'terminal-order');
      let statusAtSend: string | undefined;
      const socket = watch(ctx, direct(Date.now()), (message) => {
        const frame = JSON.parse(message) as { type?: string; resume_seq?: number };
        if (frame.type === 'turn_end' && frame.resume_seq !== undefined) {
          statusAtSend = String(ctx.storage.sql.exec("SELECT status FROM turn_runs WHERE turn_id = 't1'").one()['status']);
        }
      });
      await instance.alarm();
      const frames = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      return { statusAtSend, terminal: frames.filter((frame) => frame['type'] === 'turn_end') };
    });
    ai.mockRestore();
    expect(result.statusAtSend).toBe('completed');
    expect(result.terminal).toHaveLength(1);
    expect(result.terminal[0]).toMatchObject({ turn_id: 't1', resume_seq: expect.any(Number) });
  });

  it('stores a caught model error as a failed turn', async () => {
    const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName('failed-outcome'));
    const ai = vi.spyOn(env.AI, 'run').mockImplementation(async () => {
      throw new Error('synthetic test AI unavailable');
    });
    const status = await runInDurableObject(stub, async (instance, ctx) => {
      seedTurn(ctx, 'failed-outcome');
      await instance.alarm();
      return directTurnStatus(new ChatStore(ctx.storage), 't1');
    });
    ai.mockRestore();
    expect(status).toBe('failed');
  });
});
```

- [ ] **Step 2: Run the test and make sure it fails**

Run: `pnpm vitest run tests/direct/scheduler.test.ts`
Expected: FAIL, because `src/direct/scheduler.ts` does not exist.

- [ ] **Step 3: Write the scheduler**

Create `src/direct/scheduler.ts`:

```typescript
// Spec 1 section 7: ChatDO has one alarm. Turn work and direct socket deadlines share it.
import { ChatStore } from '../database/chat-store';
import { readAttachment } from './attachment';
import { safeClose } from './broadcast';
import { CLOSE_AUTH_EXPIRED, CLOSE_RESUME_TIMEOUT } from './frames';

const OPEN = 1;

export function nextAlarmAt(input: { now: number; runnable: boolean; deadlines: readonly number[] }): number | null {
  let next: number | null = input.runnable ? input.now : null;
  for (const deadline of input.deadlines) {
    if (next === null || deadline < next) next = deadline;
  }
  return next;
}

export function directDeadlines(ctx: DurableObjectState): number[] {
  const deadlines: number[] = [];
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct') continue;
    deadlines.push(att.expires_at * 1000);
    if (att.resume_pending) deadlines.push(att.resume_deadline_at);
  }
  return deadlines;
}

/**
 * Sets the alarm only when the new time is earlier than the current alarm. A later deadline
 * therefore never hides runnable turn work. Each alarm run calls this again at its end.
 */
export async function scheduleNextAlarm(ctx: DurableObjectState): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  const next = nextAlarmAt({
    now,
    runnable: store.hasPendingTurnRuns() && !store.hasWaitingFrontendToolRun(),
    deadlines: directDeadlines(ctx),
  });
  if (next === null) return;
  const current = await ctx.storage.getAlarm();
  if (current === null || next < current) await ctx.storage.setAlarm(next);
}

/** Closes each direct socket whose token expired, or whose first resume did not finish in time. */
export function closeLapsedDirectSockets(ctx: DurableObjectState, now: number): void {
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct') continue;
    if (now >= att.expires_at * 1000) safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    else if (att.resume_pending && now >= att.resume_deadline_at) safeClose(ws, CLOSE_RESUME_TIMEOUT, 'resume_timeout');
  }
}
```

- [ ] **Step 4: Report a failed turn from the tool loop**

In `src/llm/tool_loop.ts`:

1. Change `RunTurnOutcome` to:

```typescript
export type RunTurnOutcome =
    | { status: 'completed' }
    | { status: 'failed'; error_code: string }
    | { status: 'waiting_tool_result'; tool_use_id: string };
```

2. In the `catch` of `runTurn`, replace `return { status: 'completed' };` with `return { status: 'failed', error_code: code };`.
3. In `runIterationLoop`, in the `iteration === ITERATION_CAP` branch, replace `return { status: 'completed' };` with `return { status: 'failed', error_code: 'iteration_cap_reached' };`.

- [ ] **Step 5: Rework the alarm of `ChatDO`**

In `src/durable-objects/chat.ts`, add the imports:

```typescript
import { stableResumeSeq } from '../direct/resume';
import { closeLapsedDirectSockets, scheduleNextAlarm } from '../direct/scheduler';
```

Replace the whole `alarm()` method with:

```typescript
  async alarm(): Promise<void> {
    try {
      closeLapsedDirectSockets(this.ctx, Date.now());
      await this.runNextTurn();
    } finally {
      // Spec 1 section 7: every exit path sets the next alarm, also the path with no runnable turn.
      await scheduleNextAlarm(this.ctx);
    }
  }

  private async runNextTurn(): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const now = Date.now();
    store.recoverStaleRunningTurnRuns(now);

    const run = store.claimNextPendingTurnRun(now);
    if (run === undefined) return;

    try {
      const outcome = await runTurn(this.ctx, this.env, run.turn_id, run.user_id, run.chat_id);
      const finishedAt = Date.now();
      if (outcome.status === 'waiting_tool_result') {
        store.markTurnRunWaitingForFrontendTool(run.turn_id, outcome.tool_use_id, finishedAt);
      } else if (outcome.status === 'failed') {
        store.failTurnRun(run.turn_id, outcome.error_code, finishedAt);
      } else {
        store.completeTurnRun(run.turn_id, finishedAt);
      }
    } catch (err) {
      store.failTurnRun(run.turn_id, err, Date.now());
    }
    // Spec 1 section 8: the direct terminal turn_end goes out after the outcome is stored.
    broadcastFrame(this.ctx, {
      type: 'turn_end',
      turn_id: run.turn_id,
      seq: store.maxReplayableSeq(),
      resume_seq: stableResumeSeq(store),
    }, 'live', 'direct');
  }
```

- [ ] **Step 6: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/scheduler.test.ts tests/chat-ws.test.ts tests/llm/tool_loop.test.ts tests/llm/integration_chat_do.test.ts`
Expected: PASS. The legacy turn tests still pass with the reworked alarm.

- [ ] **Step 7: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/scheduler.ts src/durable-objects/chat.ts src/llm/tool_loop.ts tests/direct/scheduler.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): one alarm scheduler, failed outcomes, and the direct terminal turn_end (spec 1 sections 7, 8)"
```

---

### Task 8: Direct accept and direct frame handling in `ChatDO`

**Files:**
- Create: `src/direct/http.ts`, `src/durable-objects/chat-direct.ts`
- Modify: `src/durable-objects/chat.ts` (`fetch` entry point, `webSocketMessage` dispatch)
- Test: `tests/direct/chat-direct.test.ts`

**Interfaces:**
- Consumes: Tasks 3 to 7, `UserDO.chargeTurnOnce` (Task 4), `UserDO.addChat`, `titleFromContentBlocks`, `isHumanInputTool`.
- Produces:
  - `directErrorResponse(status: number, code: string, message: string, retryable: boolean, headers?: Record<string, string>, requestId?: string): Response`. The body is `{"error":{"code","message","retryable"},"request_id"}` with `Cache-Control: no-store`.
  - `DIRECT_INTERNAL_PATH = '/__direct/ws'`, `DIRECT_PRINCIPAL_HEADER`, `DIRECT_ANNOUNCE_HEADER`, `MAX_DIRECT_SOCKETS_PER_OWNER = 3`
  - `interface DirectAnnounce { title: string | null }`
  - `buildDirectInternalRequest(chatId: string, principal: DirectPrincipal, announce: DirectAnnounce | null, upgrade: Request): Request`
  - `acceptDirectSocket(ctx: DurableObjectState, request: Request): Response`
  - `onDirectMessage(ctx: DurableObjectState, env: Env, ws: WebSocket, att: DirectAttachment, raw: string | ArrayBuffer): Promise<void>`
- Behavior:
  - Accept: the token must still be valid (`401`), the chat must be unclaimed or owned by the user (`404 chat_not_found`), and the user may hold at most 3 open direct sockets on this chat (`429 connection_limit`). Then `session_ready`, then `chat_meta` for a fork.
  - Every frame: expiry first (`4401`), then the resume deadline (`4408`), then the frame count (`1009` after 60 in 60 s), then the strict parser (`1008` with an `invalid_frame` error, or `1009`).
  - `resume`: once per socket, in one synchronous segment: `resume_begin`, replay, `resume_complete`. `invalid_cursor` for a cursor past the last allocated seq.
  - `user_msg` and `tool_result` before the resume barrier: error `resume_pending`.
  - `user_msg`: same id and same content: no second run or charge, and a terminal `turn_end` when the turn ended. Same id and other content: `turn_conflict`. Open question: `tool_pending`. Then one charge, a recheck after the await, and one transaction for the claim, the row and the run. A claim closes the direct sockets of other users with `4403`.
  - `tool_result`: only for the open human-input question. A data-tool result closes the socket with `1008`.

- [ ] **Step 1: Write the failing test**

Create `tests/direct/chat-direct.test.ts`:

```typescript
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { DirectPrincipal } from '../../src/direct/auth';
import { buildDirectInternalRequest, type DirectAnnounce } from '../../src/durable-objects/chat-direct';
import { HUMAN_INPUT_TOOL_NAMES, PROXY_DATA_TOOL_NAMES } from '../../src/llm/tool_specs';

const T1 = '66666666-6666-4666-8666-666666666661';
const T2 = '66666666-6666-4666-8666-666666666662';
const A = '77777777-7777-4777-8777-77777777777a';
const B = '77777777-7777-4777-8777-77777777777b';

function chatId(n: number): string {
  return `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
}

function principal(userId: string, secondsLeft = 3600): DirectPrincipal {
  return { user_id: userId, session_id: '99999999-9999-4999-8999-999999999999', expires_at: Math.floor(Date.now() / 1000) + secondsLeft };
}

function first(names: ReadonlySet<string>): string {
  const name = [...names][0];
  if (name === undefined) throw new Error('empty tool set');
  return name;
}

class Client {
  readonly frames: Array<Record<string, unknown>> = [];
  closeCode: number | null = null;

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
    });
    ws.addEventListener('close', (event) => {
      this.closeCode = event.code;
    });
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  types(): unknown[] {
    return this.frames.map((frame) => frame['type']);
  }

  async waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; frames: ${JSON.stringify(this.frames)}; close: ${this.closeCode}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async resume(lastSeq = 0, turnId?: string): Promise<void> {
    await this.waitFor(() => this.types().includes('session_ready'));
    this.send(turnId === undefined ? { type: 'resume', last_seq: lastSeq } : { type: 'resume', last_seq: lastSeq, turn_id: turnId });
    await this.waitFor(() => this.types().includes('resume_complete'));
  }
}

async function connect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<{ status: number; client: Client | null }> {
  const stub = env.CHAT_DO.get(env.CHAT_DO.idFromName(id));
  const upgrade = new Request('https://chat.test/v1/chat/ws', { headers: { Upgrade: 'websocket' } });
  const response = await stub.fetch(buildDirectInternalRequest(id, who, announce, upgrade));
  return { status: response.status, client: response.webSocket ? new Client(response.webSocket) : null };
}

async function mustConnect(id: string, who: DirectPrincipal, announce: DirectAnnounce | null = null): Promise<Client> {
  const { status, client } = await connect(id, who, announce);
  if (client === null) throw new Error(`expected 101, got ${status}`);
  return client;
}

async function sql<T>(id: string, run: (ctx: DurableObjectState) => T): Promise<T> {
  return runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => run(ctx));
}

async function seedOwned(id: string, owner: string, rows: Array<{ seq: number; role: 'user' | 'assistant'; content: unknown[]; turn_id?: string }>): Promise<void> {
  await sql(id, (ctx) => {
    const now = Date.now();
    ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, ?, ?, ?)`,
      id, owner, now, now,
    );
    for (const row of rows) {
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (?, ?, ?, ?, ?)`,
        row.seq, row.role, JSON.stringify(row.content), now, row.turn_id ?? null,
      );
    }
  });
}

async function settleTurns(id: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    const active = await sql(id, (ctx) => Number(ctx.storage.sql.exec(
      "SELECT COUNT(*) AS c FROM turn_runs WHERE status IN ('pending', 'running')",
    ).one()['c']));
    if (active === 0) return;
    if (Date.now() - start > 4000) throw new Error('turn did not settle');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function aiOff() {
  return vi.spyOn(env.AI, 'run').mockImplementation(async () => {
    throw new Error('synthetic test AI unavailable');
  });
}

const text = (value: string) => ({ type: 'text', text: value });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('direct accept', () => {
  it('sends session_ready first, and nothing else before the resume', async () => {
    const client = await mustConnect(chatId(1), principal(A));
    await client.waitFor(() => client.frames.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.types()).toEqual(['session_ready']);
    expect(client.frames[0]).toMatchObject({ protocol: 1, connection_id: expect.any(String), expires_at: expect.any(Number) });
  });

  it('refuses another user on a claimed chat with 404, and an expired token with 401', async () => {
    await seedOwned(chatId(2), A, []);
    expect((await connect(chatId(2), principal(B))).status).toBe(404);
    expect((await connect(chatId(2), principal(A, -1))).status).toBe(401);
  });

  it('refuses a fourth open socket of the same owner with 429', async () => {
    for (let i = 0; i < 3; i++) await mustConnect(chatId(3), principal(A));
    expect((await connect(chatId(3), principal(A))).status).toBe(429);
  });

  it('sends chat_meta of a fork right after session_ready', async () => {
    await seedOwned(chatId(4), A, [{ seq: 1, role: 'user', content: [text('q')], turn_id: T1 }]);
    const client = await mustConnect(chatId(4), principal(A), { title: 'Sleep' });
    await client.waitFor(() => client.frames.length >= 2);
    expect(client.types()).toEqual(['session_ready', 'chat_meta']);
    expect(client.frames[1]).toMatchObject({ chat_id: chatId(4), title: 'Sleep', version: 1 });
  });
});

describe('direct resume', () => {
  it('gives an empty replay and not_found for an unclaimed chat', async () => {
    const client = await mustConnect(chatId(10), principal(A));
    await client.resume(0, T1);
    expect(client.frames.slice(1)).toEqual([
      { type: 'resume_begin', after_seq: 0 },
      { type: 'resume_complete', replayed_through: 0, resume_seq: 0, turn: { turn_id: T1, status: 'not_found' } },
    ]);
  });

  it('clamps the cursor to the stable boundary and replays the unfinished turn', async () => {
    await seedOwned(chatId(11), A, [
      { seq: 1, role: 'user', content: [text('q1')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [text('a1')] },
      { seq: 3, role: 'user', content: [text('q2')], turn_id: T2 },
      { seq: 4, role: 'assistant', content: [text('partial')] },
    ]);
    await sql(chatId(11), (ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, 'completed', 'none', 1, 1, 1), (?, ?, ?, 'running', 'none', 1, ?, ?)`,
        T1, A, chatId(11), T2, A, chatId(11), Date.now(), Date.now(),
      );
    });
    const client = await mustConnect(chatId(11), principal(A));
    await client.resume(4, T2);
    expect(client.frames.slice(1)).toEqual([
      { type: 'resume_begin', after_seq: 2 },
      { type: 'block_end', seq: 3, block: text('q2') },
      { type: 'block_end', seq: 4, block: text('partial') },
      { type: 'resume_complete', replayed_through: 4, resume_seq: 2, turn: { turn_id: T2, status: 'running' } },
    ]);
  });

  it('sends invalid_cursor for a cursor past the end of the chat', async () => {
    await seedOwned(chatId(12), A, [{ seq: 1, role: 'user', content: [text('q')], turn_id: T1 }]);
    const client = await mustConnect(chatId(12), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'resume', last_seq: 99 });
    await client.waitFor(() => client.types().includes('error'));
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'invalid_cursor' });
  });

  it('refuses a message before the resume', async () => {
    const client = await mustConnect(chatId(13), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => client.types().includes('error'));
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'resume_pending', turn_id: T1 });
  });
});

describe('direct user_msg', () => {
  it('claims an unclaimed chat, echoes the row, and makes one run and one charge', async () => {
    aiOff();
    const id = chatId(20);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    client.send({ type: 'user_msg', turn_id: T1, content: [text('best omega-3?')] });
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'block_end'));
    await settleTurns(id);
    const stored = await sql(id, (ctx) => ({
      owner: String(ctx.storage.sql.exec('SELECT owner_user_id FROM chat_meta').one()['owner_user_id']),
      runs: Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']),
    }));
    expect(stored).toEqual({ owner: A, runs: 1 });
    expect(client.frames.find((frame) => frame['type'] === 'block_end')).toEqual({ type: 'block_end', seq: 1, block: text('best omega-3?') });
    const chats = await env.USER_DO.get(env.USER_DO.idFromName(A)).listChats();
    expect(chats.map((chat) => chat.chat_id)).toContain(id);
  });

  it('evicts the sockets of other users when a message claims the chat', async () => {
    aiOff();
    const id = chatId(21);
    const owner = await mustConnect(id, principal(A));
    const other = await mustConnect(id, principal(B));
    await owner.resume();
    await other.resume();
    owner.send({ type: 'user_msg', turn_id: T1, content: [text('mine')] });
    await other.waitFor(() => other.closeCode !== null);
    await owner.waitFor(() => owner.frames.some((frame) => frame['type'] === 'block_end'));
    await settleTurns(id);
    expect(other.closeCode).toBe(4403);
    expect(other.frames.some((frame) => frame['type'] === 'block_end')).toBe(false);
  });

  it('an exact retry makes no second run or charge', async () => {
    aiOff();
    const id = chatId(22);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    const terminals = () => client.frames.filter((frame) => frame['type'] === 'turn_end' && frame['resume_seq'] !== undefined).length;
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => terminals() === 1);
    await settleTurns(id);
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => terminals() === 2);
    const runs = await sql(id, (ctx) => Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_runs').one()['c']));
    const charges = await runInDurableObject(env.USER_DO.get(env.USER_DO.idFromName(A)), async (_, ctx) =>
      Number(ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM turn_charges').one()['c']));
    expect({ runs, charges }).toEqual({ runs: 1, charges: 1 });
  });

  it('the same turn id with other content is a conflict', async () => {
    aiOff();
    const id = chatId(23);
    const client = await mustConnect(id, principal(A));
    await client.resume();
    client.send({ type: 'user_msg', turn_id: T1, content: [text('hi')] });
    await client.waitFor(() => client.frames.some((frame) => frame['type'] === 'block_end'));
    client.send({ type: 'user_msg', turn_id: T1, content: [text('bye')] });
    await client.waitFor(() => client.frames.some((frame) => frame['code'] === 'turn_conflict'));
    await settleTurns(id);
  });
});

describe('direct frame limits', () => {
  it('answers a malformed frame with invalid_frame and closes with 1008', async () => {
    const client = await mustConnect(chatId(30), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send({ type: 'user_msg', turn_id: T1, content: [{ type: 'tool_use', id: 'x', name: 'search_products', input: {} }] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
    expect(client.frames.at(-1)).toMatchObject({ type: 'error', code: 'invalid_frame' });
  });

  it('closes with 1009 for a frame over 64 KiB', async () => {
    const client = await mustConnect(chatId(31), principal(A));
    await client.waitFor(() => client.types().includes('session_ready'));
    client.send('x'.repeat(65_537));
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1009);
  });

  it('closes with 1009 after 60 frames in a minute', async () => {
    const client = await mustConnect(chatId(32), principal(A));
    await client.resume();
    // The resume counts as frame 1. A tool_result on an unclaimed chat gets an error and keeps the socket open.
    for (let i = 0; i < 60; i++) client.send({ type: 'tool_result', turn_id: T1, tool_use_id: 'x', content: [] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1009);
  });
});

describe('direct tool_result', () => {
  it('closes with 1008 when a native client sends the result of a data tool', async () => {
    const id = chatId(40);
    const data = first(PROXY_DATA_TOOL_NAMES);
    await seedOwned(id, A, [
      { seq: 1, role: 'user', content: [text('find whey')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'data-1', name: data, input: {} }] },
    ]);
    await sql(id, (ctx) => ctx.storage.sql.exec(
      `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'waiting_frontend_tool', 'none', 'data-1', 1, 1, 1)`,
      T1, A, id,
    ));
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send({ type: 'tool_result', turn_id: T2, tool_use_id: 'data-1', content: [{ type: 'tool_result', tool_use_id: 'data-1', content: [] }] });
    await client.waitFor(() => client.closeCode !== null);
    expect(client.closeCode).toBe(1008);
  });

  it('accepts the answer to the open question as a new turn', async () => {
    aiOff();
    const id = chatId(41);
    const human = first(HUMAN_INPUT_TOOL_NAMES);
    await seedOwned(id, A, [
      { seq: 1, role: 'user', content: [text('help me pick')], turn_id: T1 },
      { seq: 2, role: 'assistant', content: [{ type: 'tool_use', id: 'mcq-1', name: human, input: {} }] },
    ]);
    await sql(id, (ctx) => ctx.storage.sql.exec(
      `INSERT INTO turn_runs (turn_id, user_id, chat_id, status, thinking_strategy, pending_tool_use_id, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'waiting_frontend_tool', 'none', 'mcq-1', 1, 1, 1)`,
      T1, A, id,
    ));
    const client = await mustConnect(id, principal(A));
    await client.resume(2);
    client.send({
      type: 'tool_result',
      turn_id: T2,
      tool_use_id: 'mcq-1',
      content: [{ type: 'tool_result', tool_use_id: 'mcq-1', content: [{ type: 'json', json: { answers: [] } }] }],
    });
    await settleTurns(id);
    const runs = await sql(id, (ctx) => ctx.storage.sql.exec('SELECT turn_id, status FROM turn_runs ORDER BY created_at').toArray());
    expect(runs.map((run) => run['turn_id'])).toEqual([T1, T2]);
    expect(runs[0]?.['status']).toBe('completed');
  });
});
```

- [ ] **Step 2: Run the test and make sure it fails**

Run: `pnpm vitest run tests/direct/chat-direct.test.ts`
Expected: FAIL, because `src/durable-objects/chat-direct.ts` does not exist.

- [ ] **Step 3: Write the error response helper**

Create `src/direct/http.ts`:

```typescript
// Spec 1 section 5: structured errors for the direct route. No body ever holds a token.
export function directErrorResponse(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  headers: Record<string, string> = {},
  requestId: string = crypto.randomUUID(),
): Response {
  return new Response(JSON.stringify({ error: { code, message, retryable }, request_id: requestId }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}
```

- [ ] **Step 4: Write the direct handlers**

Create `src/durable-objects/chat-direct.ts`:

```typescript
// Spec 1 sections 6 to 10: the direct socket inside ChatDO.
import { ChatStore } from '../database/chat-store';
import {
  MAX_FRAMES_PER_WINDOW,
  countFrame,
  newDirectAttachment,
  readAttachment,
  type DirectAttachment,
} from '../direct/attachment';
import type { DirectPrincipal } from '../direct/auth';
import { broadcastFrame, safeClose, sendTo } from '../direct/broadcast';
import {
  CLOSE_AUTH_EXPIRED,
  CLOSE_INVALID_FRAME,
  CLOSE_NOT_OWNER,
  CLOSE_RESUME_TIMEOUT,
  CLOSE_TOO_MUCH,
  directError,
  parseDirectClientFrame,
  sessionReadyFrame,
  type DirectClientFrame,
} from '../direct/frames';
import { directErrorResponse } from '../direct/http';
import { isDirectChatId } from '../direct/request';
import { directTurnStatus, replayFrames, stableResumeSeq } from '../direct/resume';
import { scheduleNextAlarm } from '../direct/scheduler';
import { isHumanInputTool } from '../llm/tool_specs';
import { titleFromContentBlocks } from '../wire/chat-title';

/** Only the Worker sends to this path, through the DO binding. The internet cannot reach it. */
export const DIRECT_INTERNAL_PATH = '/__direct/ws';
export const DIRECT_PRINCIPAL_HEADER = 'x-kyaloon-direct-principal';
export const DIRECT_ANNOUNCE_HEADER = 'x-kyaloon-direct-announce';
export const MAX_DIRECT_SOCKETS_PER_OWNER = 3;

const OPEN = 1;

export interface DirectAnnounce {
  title: string | null;
}

type ResumeFrame = Extract<DirectClientFrame, { type: 'resume' }>;
type UserMsgFrame = Extract<DirectClientFrame, { type: 'user_msg' }>;
type ToolResultFrame = Extract<DirectClientFrame, { type: 'tool_result' }>;

/**
 * Spec 1 section 5: a new internal request. The Worker sets the verified principal itself,
 * so no field of the public request can choose an identity.
 */
export function buildDirectInternalRequest(
  chatId: string,
  principal: DirectPrincipal,
  announce: DirectAnnounce | null,
  upgrade: Request,
): Request {
  const headers = new Headers({ Upgrade: 'websocket', [DIRECT_PRINCIPAL_HEADER]: JSON.stringify(principal) });
  if (announce !== null) headers.set(DIRECT_ANNOUNCE_HEADER, JSON.stringify(announce));
  for (const name of ['Sec-WebSocket-Key', 'Sec-WebSocket-Version']) {
    const value = upgrade.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Request(`https://chat-do.internal${DIRECT_INTERNAL_PATH}?chat_id=${encodeURIComponent(chatId)}`, { headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function readPrincipal(raw: string | null): DirectPrincipal | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;
  const { user_id: userId, session_id: sessionId, expires_at: expiresAt } = value;
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  if (typeof expiresAt !== 'number' || !Number.isInteger(expiresAt)) return null;
  return { user_id: userId, session_id: sessionId, expires_at: expiresAt };
}

function readAnnounce(raw: string | null): DirectAnnounce | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;
  const title = value['title'];
  return typeof title === 'string' || title === null ? { title } : null;
}

/** Closes the expired direct sockets of this user, then counts the open ones that remain. */
function openDirectSockets(ctx: DurableObjectState, userId: string, now: number): number {
  let open = 0;
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct' || att.user_id !== userId) continue;
    if (now >= att.expires_at * 1000) {
      safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
      continue;
    }
    open += 1;
  }
  return open;
}

export function acceptDirectSocket(ctx: DurableObjectState, request: Request): Response {
  const chatId = new URL(request.url).searchParams.get('chat_id') ?? '';
  const principal = readPrincipal(request.headers.get(DIRECT_PRINCIPAL_HEADER));
  if (!isDirectChatId(chatId) || principal === null) {
    return directErrorResponse(400, 'invalid_request', 'the internal request is not valid', false);
  }
  if (request.headers.get('Upgrade') !== 'websocket') {
    return directErrorResponse(426, 'upgrade_required', 'this route takes a websocket upgrade only', false);
  }
  const now = Date.now();
  if (now >= principal.expires_at * 1000) return directErrorResponse(401, 'auth_expired', 'the token expired', true);
  const store = new ChatStore(ctx.storage);
  const owner = store.getMeta()?.owner_user_id;
  // ChatDO is the final owner check. The Worker forks a shared chat before it gets here.
  if (owner !== undefined && owner !== principal.user_id) {
    return directErrorResponse(404, 'chat_not_found', 'chat not found', false);
  }
  if (openDirectSockets(ctx, principal.user_id, now) >= MAX_DIRECT_SOCKETS_PER_OWNER) {
    return directErrorResponse(429, 'connection_limit', 'too many open chat connections', true, { 'Retry-After': '10' });
  }
  const { 0: client, 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server);
  const att = newDirectAttachment(principal, chatId, crypto.randomUUID(), now);
  server.serializeAttachment(att);
  sendTo(server, att, sessionReadyFrame(att), 'control', owner, now);
  const announce = readAnnounce(request.headers.get(DIRECT_ANNOUNCE_HEADER));
  if (announce !== null) {
    sendTo(server, att, { type: 'chat_meta', chat_id: chatId, version: store.maxReplayableSeq(), title: announce.title }, 'control', owner, now);
  }
  console.log(JSON.stringify({ event: 'direct_ws_accept', chat_id: chatId, user_id: principal.user_id, connection_id: att.connection_id }));
  return new Response(null, { status: 101, webSocket: client });
}

export async function onDirectMessage(
  ctx: DurableObjectState,
  env: Env,
  ws: WebSocket,
  stored: DirectAttachment,
  raw: string | ArrayBuffer,
): Promise<void> {
  const now = Date.now();
  // Spec 1 section 7: check the token expiry before the frame is parsed.
  if (now >= stored.expires_at * 1000) {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return;
  }
  if (stored.resume_pending && now >= stored.resume_deadline_at) {
    safeClose(ws, CLOSE_RESUME_TIMEOUT, 'resume_timeout');
    return;
  }
  const att = countFrame(stored, now);
  ws.serializeAttachment(att);
  if (att.frame_count > MAX_FRAMES_PER_WINDOW) {
    safeClose(ws, CLOSE_TOO_MUCH, 'too_many_frames');
    return;
  }
  const parsed = parseDirectClientFrame(raw);
  if (!parsed.ok) {
    if (parsed.close === CLOSE_INVALID_FRAME) sendTo(ws, att, directError('invalid_frame', parsed.message), 'control', undefined, now);
    safeClose(ws, parsed.close, parsed.close === CLOSE_TOO_MUCH ? 'frame_too_large' : 'invalid_frame');
    return;
  }
  const frame = parsed.frame;
  if (frame.type === 'resume') {
    handleDirectResume(ctx, ws, att, frame);
    return;
  }
  if (att.resume_pending) {
    // Spec 1 section 6: no mutation before the resume barrier.
    sendTo(ws, att, directError('resume_pending', 'send resume before this frame', frame.turn_id), 'control', undefined, now);
    return;
  }
  if (frame.type === 'user_msg') {
    await handleDirectUserMsg(ctx, env, ws, att, frame);
    return;
  }
  await handleDirectToolResult(ctx, ws, att, frame);
}

/**
 * Spec 1 section 8. One synchronous segment from the snapshot to the barrier, with no await,
 * so no live frame can pass the replay.
 */
function handleDirectResume(ctx: DurableObjectState, ws: WebSocket, att: DirectAttachment, frame: ResumeFrame): void {
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  const owner = store.getMeta()?.owner_user_id;
  if (owner !== undefined && owner !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  if (!att.resume_pending) {
    sendTo(ws, att, directError('invalid_frame', 'a socket resumes once'), 'control', owner, now);
    safeClose(ws, CLOSE_INVALID_FRAME, 'invalid_frame');
    return;
  }
  if (frame.last_seq > store.maxAllocatedSeq()) {
    sendTo(ws, att, directError('invalid_cursor', 'last_seq is past the end of this chat'), 'control', owner, now);
    return;
  }
  const resumeSeq = stableResumeSeq(store);
  const afterSeq = Math.min(frame.last_seq, resumeSeq);
  const replay = replayFrames(store, afterSeq);
  sendTo(ws, att, { type: 'resume_begin', after_seq: afterSeq }, 'control', owner, now);
  for (const replayed of replay.frames) sendTo(ws, att, replayed, 'replay', owner, now);
  const turn = frame.turn_id === undefined ? null : { turn_id: frame.turn_id, status: directTurnStatus(store, frame.turn_id) };
  sendTo(ws, att, { type: 'resume_complete', replayed_through: replay.replayedThrough, resume_seq: resumeSeq, turn }, 'control', owner, now);
  ws.serializeAttachment({ ...att, resume_pending: false });
  console.log(JSON.stringify({
    event: 'direct_ws_resume',
    chat_id: att.chat_id,
    connection_id: att.connection_id,
    after_seq: afterSeq,
    resume_seq: resumeSeq,
    frames: replay.frames.length,
    turn_status: turn?.status ?? null,
  }));
}

/** Spec 1 section 8: an exact retry makes no second run or charge. Other content under the same id is a conflict. */
function answerRepeatedTurn(
  ws: WebSocket,
  att: DirectAttachment,
  store: ChatStore,
  turnId: string,
  prior: { role: 'user' | 'assistant'; content_json: string },
  contentJson: string,
): void {
  const owner = store.getMeta()?.owner_user_id;
  const now = Date.now();
  if (prior.role !== 'user' || prior.content_json !== contentJson) {
    sendTo(ws, att, directError('turn_conflict', 'this turn id holds other content', turnId), 'control', owner, now);
    return;
  }
  const status = directTurnStatus(store, turnId);
  if (status === 'completed' || status === 'failed' || status === 'waiting_input') {
    sendTo(ws, att, { type: 'turn_end', turn_id: turnId, seq: store.maxReplayableSeq(), resume_seq: stableResumeSeq(store) }, 'live', owner, now);
  }
}

/** Spec 1 section 7: after a claim, the direct sockets of other users close. */
function evictOtherUsers(ctx: DurableObjectState, ownerUserId: string): void {
  for (const ws of ctx.getWebSockets()) {
    if (ws.readyState !== OPEN) continue;
    const att = readAttachment(ws.deserializeAttachment());
    if (att !== null && att.mode === 'direct' && att.user_id !== ownerUserId) safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
  }
}

type UserMsgWrite = { kind: 'owner_lost' } | { kind: 'repeated' } | { kind: 'accepted'; seq: number; claimed: boolean };

async function handleDirectUserMsg(
  ctx: DurableObjectState,
  env: Env,
  ws: WebSocket,
  att: DirectAttachment,
  frame: UserMsgFrame,
): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const contentJson = JSON.stringify(frame.content);
  const owner = store.getMeta()?.owner_user_id;
  if (owner !== undefined && owner !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  const prior = store.getTriggerRow(frame.turn_id);
  if (prior !== undefined) {
    answerRepeatedTurn(ws, att, store, frame.turn_id, prior, contentJson);
    return;
  }
  const waitingRun = store.getWaitingFrontendToolRun();
  const waitingTool = waitingRun?.pending_tool_use_id == null ? undefined : store.findToolUseName(waitingRun.pending_tool_use_id);
  if (waitingRun !== undefined && (waitingTool === undefined || isHumanInputTool(waitingTool))) {
    sendTo(ws, att, directError('tool_pending', 'answer the open question first', frame.turn_id), 'control', owner, Date.now());
    return;
  }
  // Spec 1 section 10: one charge for each (chat_id, turn_id). The charge is not part of the chat transaction.
  const charge = await env.USER_DO.get(env.USER_DO.idFromName(att.user_id)).chargeTurnOnce(`${att.chat_id}:${frame.turn_id}`);
  if (!charge.ok) {
    sendTo(ws, att, directError('rate_limited', 'too many messages', frame.turn_id), 'control', owner, Date.now());
    return;
  }
  // The charge awaited. Check the socket and its token again before the write (spec 1 section 7).
  const now = Date.now();
  if (ws.readyState !== OPEN) return;
  if (now >= att.expires_at * 1000) {
    safeClose(ws, CLOSE_AUTH_EXPIRED, 'auth_expired');
    return;
  }
  const write = ctx.storage.transactionSync((): UserMsgWrite => {
    const meta = store.getMeta();
    if (meta !== undefined && meta.owner_user_id !== att.user_id) return { kind: 'owner_lost' };
    if (store.getTriggerRow(frame.turn_id) !== undefined) return { kind: 'repeated' };
    if (meta === undefined) store.initChatMeta(att.chat_id, att.user_id, now);
    const seq = store.insertUserMessage({ turn_id: frame.turn_id, content_json: contentJson, created_at: now })[0]?.seq;
    if (seq === undefined) throw new Error('the user message insert returned no row');
    store.createPendingTurnRun({ turn_id: frame.turn_id, user_id: att.user_id, chat_id: att.chat_id, now });
    store.updateLastMessageAt(now);
    return { kind: 'accepted', seq, claimed: meta === undefined };
  });
  if (write.kind === 'owner_lost') {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  if (write.kind === 'repeated') {
    const again = store.getTriggerRow(frame.turn_id);
    if (again !== undefined) answerRepeatedTurn(ws, att, store, frame.turn_id, again, contentJson);
    return;
  }
  if (write.claimed) evictOtherUsers(ctx, att.user_id);
  const title = titleFromContentBlocks(frame.content);
  await env.USER_DO.get(env.USER_DO.idFromName(att.user_id)).addChat(att.chat_id, {
    last_msg_at: now,
    ...(title !== undefined ? { title } : {}),
  });
  for (const block of frame.content) broadcastFrame(ctx, { type: 'block_end', seq: write.seq, block });
  await scheduleNextAlarm(ctx);
}

async function handleDirectToolResult(
  ctx: DurableObjectState,
  ws: WebSocket,
  att: DirectAttachment,
  frame: ToolResultFrame,
): Promise<void> {
  const store = new ChatStore(ctx.storage);
  const now = Date.now();
  const meta = store.getMeta();
  if (meta === undefined) {
    sendTo(ws, att, directError('unknown_chat', 'chat not found', frame.turn_id), 'control', undefined, now);
    return;
  }
  if (meta.owner_user_id !== att.user_id) {
    safeClose(ws, CLOSE_NOT_OWNER, 'not_owner');
    return;
  }
  const contentJson = JSON.stringify(frame.content);
  const prior = store.getTriggerRow(frame.turn_id);
  if (prior !== undefined) {
    answerRepeatedTurn(ws, att, store, frame.turn_id, prior, contentJson);
    return;
  }
  const waiting = store.getWaitingFrontendToolRun();
  if (waiting?.pending_tool_use_id !== frame.tool_use_id) {
    sendTo(ws, att, directError('tool_pending', 'no open question has this id', frame.turn_id), 'control', meta.owner_user_id, now);
    return;
  }
  const toolName = store.findToolUseName(frame.tool_use_id);
  if (toolName === undefined || !isHumanInputTool(toolName)) {
    // Spec 1 section 10: a native client never sends the result of a data tool.
    sendTo(ws, att, directError('invalid_frame', 'this tool takes no client answer', frame.turn_id), 'control', meta.owner_user_id, now);
    safeClose(ws, CLOSE_INVALID_FRAME, 'invalid_frame');
    return;
  }
  const accepted = ctx.storage.transactionSync((): boolean => {
    if (store.getTriggerRow(frame.turn_id) !== undefined) return false;
    if (store.insertToolResultMessage({ turn_id: frame.turn_id, content_json: contentJson, created_at: now }).length === 0) return false;
    store.completeWaitingFrontendToolRun(frame.tool_use_id, now);
    store.createPendingTurnRun({ turn_id: frame.turn_id, user_id: att.user_id, chat_id: att.chat_id, now });
    return true;
  });
  if (accepted) await scheduleNextAlarm(ctx);
}
```

- [ ] **Step 5: Wire the handlers into `ChatDO`**

In `src/durable-objects/chat.ts`:

1. Add the import:

```typescript
import { acceptDirectSocket, DIRECT_INTERNAL_PATH, onDirectMessage } from './chat-direct';
```

2. Add at the start of `fetch`, before the `Upgrade` check:

```typescript
    // Spec 1 section 5: the Worker sends verified direct upgrades to this internal path.
    if (new URL(request.url).pathname === DIRECT_INTERNAL_PATH) {
      const response = acceptDirectSocket(this.ctx, request);
      if (response.status === 101) await scheduleNextAlarm(this.ctx);
      return response;
    }
```

3. In `webSocketMessage`, replace the Task 6 block `if (att.mode !== 'legacy') { ... }` with:

```typescript
    if (att.mode === 'direct') {
      await onDirectMessage(this.ctx, this.env, ws, att, raw);
      return;
    }
```

- [ ] **Step 6: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/chat-direct.test.ts tests/chat-ws.test.ts`
Expected: PASS.

- [ ] **Step 7: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/http.ts src/durable-objects/chat-direct.ts src/durable-objects/chat.ts tests/direct/chat-direct.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): accept direct sockets and handle direct frames in ChatDO (spec 1 sections 6 to 10)"
```

---

### Task 9: The `/v1/chat/ws` route and gate separation

**Files:**
- Create: `src/direct/route.ts`
- Modify: `src/index.ts`
- Test: `tests/direct/route.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2 and 8 (`readDirectConfig`, `parseDirectUpgrade`, `supabaseTokenVerifier`, `directErrorResponse`, `buildDirectInternalRequest`), `ChatAccessResult` and `CloneIntoResult` from `src/durable-objects/chat.ts`.
- Produces:
  - `interface DirectRouteEnv extends DirectEnv { CHAT_DO: Env['CHAT_DO']; DIRECT_IP_LIMITER: RateLimit; DIRECT_USER_LIMITER: RateLimit }`
  - `interface DirectRouteDeps { verify?: TokenVerifier }`
  - `handleDirectChatWs(request: Request, env: DirectRouteEnv, deps?: DirectRouteDeps): Promise<Response>`
  - Route `GET /v1/chat/ws` in `src/index.ts`, outside the `/chat/*` secret gate.
- Admission order (spec 1 section 10): cheap checks, IP limit, the gate, the token, the user limit, chat access (private: `404`, shared temp: fork), then `ChatDO`.

- [ ] **Step 1: Write the failing test**

Create `tests/direct/route.test.ts`:

```typescript
import { describe, expect, it, vi } from 'vitest';
import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { PROXY_SECRET_HEADER } from '../../src/auth';
import type { VerifyResult } from '../../src/direct/auth';
import { handleDirectChatWs, type DirectRouteEnv } from '../../src/direct/route';

const USER = '22222222-2222-4222-8222-2222222222aa';
const SESSION = '33333333-3333-4333-8333-3333333333aa';

function chatId(n: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
}

function limiter(success: boolean) {
  return { limit: vi.fn(async () => ({ success })) };
}

function routeEnv(change: Partial<DirectRouteEnv> = {}): DirectRouteEnv {
  return {
    DIRECT_CHAT_ENABLED: 'true',
    DIRECT_CHAT_HOSTS: 'chat.test',
    DIRECT_CHAT_ORIGINS: 'https://chat.test',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
    CHAT_DO: env.CHAT_DO,
    DIRECT_IP_LIMITER: limiter(true),
    DIRECT_USER_LIMITER: limiter(true),
    ...change,
  };
}

function verifyWith(result: VerifyResult) {
  return vi.fn(async () => result);
}

const accepted: VerifyResult = {
  ok: true,
  principal: { user_id: USER, session_id: SESSION, expires_at: Math.floor(Date.now() / 1000) + 3600 },
};

function upgrade(id: string, host = 'chat.test', headers: Record<string, string> = {}): Request {
  return new Request(`https://${host}/v1/chat/ws?chat_id=${id}`, {
    headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc', ...headers },
  });
}

async function codeOf(response: Response): Promise<string> {
  const body = await response.json() as { error?: { code?: string } };
  return body.error?.code ?? '';
}

async function firstFrames(response: Response, count: number): Promise<Array<Record<string, unknown>>> {
  const socket = response.webSocket;
  if (socket === null) throw new Error(`expected a socket, got ${response.status}`);
  socket.accept();
  const frames: Array<Record<string, unknown>> = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(String(event.data)) as Record<string, unknown>));
  const start = Date.now();
  while (frames.length < count) {
    if (Date.now() - start > 3000) throw new Error(`timed out: ${JSON.stringify(frames)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return frames;
}

describe('handleDirectChatWs', () => {
  it('accepts a verified upgrade and opens a direct socket that starts with session_ready', async () => {
    const response = await handleDirectChatWs(upgrade(chatId(1)), routeEnv(), { verify: verifyWith(accepted) });
    expect(response.status).toBe(101);
    expect((await firstFrames(response, 1))[0]).toMatchObject({ type: 'session_ready', protocol: 1 });
  });

  it('refuses a bad request before the IP limit and the token check', async () => {
    const ip = limiter(true);
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(2), 'evil.test'), routeEnv({ DIRECT_IP_LIMITER: ip }), { verify });
    expect(response.status).toBe(404);
    expect(ip.limit).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('applies the IP limit before the gate and the token check', async () => {
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(3)), routeEnv({ DIRECT_IP_LIMITER: limiter(false) }), { verify });
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(verify).not.toHaveBeenCalled();
  });

  it('refuses every upgrade while the gate is off, before the token check', async () => {
    const verify = verifyWith(accepted);
    const response = await handleDirectChatWs(upgrade(chatId(4)), routeEnv({ DIRECT_CHAT_ENABLED: 'false' }), { verify });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'direct_disabled' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(verify).not.toHaveBeenCalled();
  });

  it('reports a missing publishable key as a config error, not as a sign-in problem', async () => {
    const response = await handleDirectChatWs(upgrade(chatId(5)), routeEnv({ SUPABASE_PUBLISHABLE_KEY: '' }), { verify: verifyWith(accepted) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'config_error' });
  });

  it.each([
    [{ ok: false, kind: 'invalid', reason: 'x' } as const, 401, 'auth_invalid'],
    [{ ok: false, kind: 'expired', reason: 'x' } as const, 401, 'auth_expired'],
    [{ ok: false, kind: 'unavailable', reason: 'x' } as const, 503, 'auth_unavailable'],
  ])('maps a failed token check to %j', async (result, status, code) => {
    const userLimit = limiter(true);
    const response = await handleDirectChatWs(upgrade(chatId(6)), routeEnv({ DIRECT_USER_LIMITER: userLimit }), { verify: verifyWith(result) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status, code });
    expect(userLimit.limit).not.toHaveBeenCalled();
  });

  it('applies the user limit after the token check, keyed by the verified user', async () => {
    const userLimit = limiter(false);
    const response = await handleDirectChatWs(upgrade(chatId(7)), routeEnv({ DIRECT_USER_LIMITER: userLimit }), { verify: verifyWith(accepted) });
    expect(response.status).toBe(429);
    expect(userLimit.limit).toHaveBeenCalledWith({ key: `user:${USER}` });
  });

  it('refuses the private chat of another user with 404', async () => {
    const id = chatId(8);
    await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, 'someone-else', 1, 1)`,
        id,
      );
    });
    const response = await handleDirectChatWs(upgrade(id), routeEnv(), { verify: verifyWith(accepted) });
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 404, code: 'chat_not_found' });
  });

  it('forks a shared temp chat to the verified user and announces the fork', async () => {
    const id = chatId(9);
    await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(id)), async (_, ctx) => {
      ctx.storage.sql.exec(
        `INSERT INTO chat_meta (id, chat_id, owner_user_id, created_at, last_msg_at) VALUES (1, ?, 'temp-guest-1', 1, 1)`,
        id,
      );
      ctx.storage.sql.exec(
        `INSERT INTO messages (seq, role, content_json, created_at, turn_id) VALUES (1, 'user', ?, 1, 't-guest')`,
        JSON.stringify([{ type: 'text', text: 'Is whey safe?' }]),
      );
    });
    const response = await handleDirectChatWs(upgrade(id), routeEnv(), { verify: verifyWith(accepted) });
    const frames = await firstFrames(response, 2);
    expect(frames[0]).toMatchObject({ type: 'session_ready' });
    expect(frames[1]).toMatchObject({ type: 'chat_meta', chat_id: expect.stringMatching(/^fork_[0-9a-f]{64}$/), version: 1 });
  });
});

describe('gate separation (spec 1 section 5)', () => {
  it('the direct route refuses the proxy secret', async () => {
    const response = await SELF.fetch(`https://chat.test/v1/chat/ws?chat_id=${chatId(20)}`, {
      headers: { Upgrade: 'websocket', [PROXY_SECRET_HEADER]: env.PROXY_SHARED_SECRET },
    });
    expect(response.status).toBe(400);
  });

  it('the direct route does not sit behind the legacy secret gate', async () => {
    const response = await SELF.fetch(`https://chat.test/v1/chat/ws?chat_id=${chatId(21)}`, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc' },
    });
    // The test bindings keep the gate off, so the direct handler answers, not the 401 of the secret gate.
    expect({ status: response.status, code: await codeOf(response) }).toEqual({ status: 503, code: 'direct_disabled' });
  });

  it('the legacy route still needs the secret, and a user token does not replace it', async () => {
    const response = await SELF.fetch('http://x/chat?user_id=u-legacy&chat_id=c-legacy', {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer aaa.bbb.ccc' },
    });
    expect(response.status).toBe(401);
  });
});
```

- [ ] **Step 2: Run the test and make sure it fails**

Run: `pnpm vitest run tests/direct/route.test.ts`
Expected: FAIL, because `src/direct/route.ts` does not exist.

- [ ] **Step 3: Write the route**

Create `src/direct/route.ts`:

```typescript
// Spec 1 sections 5 and 10: admission for GET /v1/chat/ws, in the order of section 10.
import type { ChatAccessResult, CloneIntoResult } from '../durable-objects/chat';
import { buildDirectInternalRequest, type DirectAnnounce } from '../durable-objects/chat-direct';
import { supabaseTokenVerifier, type TokenVerifier } from './auth';
import { readDirectConfig, type DirectEnv } from './config';
import { directErrorResponse } from './http';
import { parseDirectUpgrade } from './request';

export interface DirectRouteEnv extends DirectEnv {
  CHAT_DO: Env['CHAT_DO'];
  DIRECT_IP_LIMITER: RateLimit;
  DIRECT_USER_LIMITER: RateLimit;
}

export interface DirectRouteDeps {
  verify?: TokenVerifier;
}

// Same RPC view of ChatDO as src/index.ts uses.
interface ChatAccessReader {
  getAccess(viewer_user_id: string): Promise<ChatAccessResult>;
  cloneInto(viewer_user_id: string): Promise<CloneIntoResult>;
}

export async function handleDirectChatWs(
  request: Request,
  env: DirectRouteEnv,
  deps: DirectRouteDeps = {},
): Promise<Response> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const config = readDirectConfig(env);
  let chatId: string | null = null;
  let userId: string | null = null;

  // Spec 1 section 16: structured events only. No token, header or body.
  const finish = (response: Response, code: string): Response => {
    console.log(JSON.stringify({
      event: 'direct_ws_admission',
      request_id: requestId,
      status: response.status,
      code,
      chat_id: chatId,
      user_id: userId,
      duration_ms: Date.now() - started,
    }));
    return response;
  };
  const refuse = (status: number, code: string, message: string, retryable: boolean, headers: Record<string, string> = {}) =>
    finish(directErrorResponse(status, code, message, retryable, headers, requestId), code);

  // 1. Cheap checks.
  const shape = parseDirectUpgrade(request, config);
  if (!shape.ok) return refuse(shape.status, shape.code, shape.message, false);
  chatId = shape.chatId;

  // 2. The IP abuse limit, before any Supabase call. The key comes from Cloudflare, never from X-Forwarded-For.
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!(await env.DIRECT_IP_LIMITER.limit({ key: `ip:${ip}` })).success) {
    return refuse(429, 'rate_limited', 'too many connection attempts', true, { 'Retry-After': '60' });
  }

  // 3. The rollout gate.
  if (!config.enabled) return refuse(503, 'direct_disabled', 'direct chat is off', true);
  if (!config.supabase.ok) {
    console.error(JSON.stringify({ event: 'direct_ws_config_error', reason: config.supabase.reason }));
    return refuse(503, 'config_error', 'direct chat is not set up', true);
  }

  // 4. The token and the auth server.
  const verify = deps.verify ?? supabaseTokenVerifier(config.supabase.value);
  const verified = await verify(shape.token);
  if (!verified.ok) {
    if (verified.kind === 'unavailable') return refuse(503, 'auth_unavailable', 'the auth server is not available', true);
    if (verified.kind === 'expired') return refuse(401, 'auth_expired', 'refresh the session', true);
    return refuse(401, 'auth_invalid', 'sign in again', false);
  }
  const principal = verified.principal;
  userId = principal.user_id;

  // 5. The user limit, keyed by the verified user. It is not the turn quota.
  if (!(await env.DIRECT_USER_LIMITER.limit({ key: `user:${principal.user_id}` })).success) {
    return refuse(429, 'rate_limited', 'too many connection attempts', true, { 'Retry-After': '60' });
  }

  // 6. Chat access. A private chat of another user and an unknown chat give the same 404.
  const source = env.CHAT_DO.get(env.CHAT_DO.idFromName(shape.chatId)) as unknown as ChatAccessReader;
  const access = await source.getAccess(principal.user_id);
  if (access.kind === 'private') return refuse(404, 'chat_not_found', 'chat not found', false);
  let targetChatId = shape.chatId;
  let announce: DirectAnnounce | null = null;
  if (access.kind === 'shared_temp') {
    // The verified user owns the fork. The old proxy fork-and-swap does not come back.
    const cloned = await source.cloneInto(principal.user_id);
    if (!cloned.ok) return refuse(404, 'chat_not_found', 'chat not found', false);
    targetChatId = cloned.chat_id;
    announce = { title: cloned.title };
  }
  chatId = targetChatId;
  const target = env.CHAT_DO.get(env.CHAT_DO.idFromName(targetChatId));
  const response = await target.fetch(buildDirectInternalRequest(targetChatId, principal, announce, request));
  return finish(response, response.status === 101 ? 'accepted' : 'refused_by_chat');
}
```

- [ ] **Step 4: Register the route**

In `src/index.ts`, add the imports:

```typescript
import { DIRECT_WS_PATH } from './direct/request';
import { handleDirectChatWs } from './direct/route';
```

Add after `app.get('/', ...)`:

```typescript
// Spec 1: the native direct chat socket. It checks the Supabase token itself and never takes the proxy secret.
// Its path is outside /chat/*, so the shared-secret gate below does not apply to it.
app.get(DIRECT_WS_PATH, (c) => handleDirectChatWs(c.req.raw, c.env));
```

- [ ] **Step 5: Run the tests and make sure they pass**

Run: `pnpm vitest run tests/direct/route.test.ts tests/routing.test.ts tests/auth.test.ts`
Expected: PASS. The legacy routing and auth tests still pass.

- [ ] **Step 6: Typecheck, test, commit**

Run: `pnpm typecheck && pnpm test`

```bash
git -C .worktrees/abhay/direct-chat-ws add src/direct/route.ts src/index.ts tests/direct/route.test.ts
git -C .worktrees/abhay/direct-chat-ws commit -m "feat(direct): GET /v1/chat/ws with Supabase auth, limits and the rollout gate (spec 1 sections 5, 10)"
```

---

### Task 10: Docs: the trust model now has two routes

**Files:**
- Modify: `CLAUDE.md`, `AGENTS.md`

- [ ] **Step 1: Change invariant 7 in both files**

In `CLAUDE.md`, replace invariant 7 with:

```text
7. **Two auth models, never mixed.** The legacy `/chat*` routes are trust-proxy: the Worker reads `user_id` from the query and checks `x-kyaloon-proxy-secret` = `PROXY_SHARED_SECRET`. `/rag/*` needs `Bearer RAG_ADMIN_TOKEN`. The direct native route `GET /v1/chat/ws` (spec 1) verifies the Supabase access token itself, takes identity only from it, and refuses `user_id` and the proxy secret. Never let one credential stand in for the other. Never add a non-public route outside these gates (spec §6.1).
```

In `AGENTS.md`, replace invariant 7 with the same text.

- [ ] **Step 2: Add a routing row**

In the routing table of `CLAUDE.md` and of `AGENTS.md`, add:

```text
| Direct native chat socket (`/v1/chat/ws`, Supabase token, resume controls, alarm scheduler) | `docs/superpowers/specs/2026-10-03-direct-mobile-chat-connection-design.md` + `docs/superpowers/plans/2026-10-04-direct-chat-ws-phase-1.md` |
```

- [ ] **Step 3: Commit**

```bash
git -C .worktrees/abhay/direct-chat-ws add CLAUDE.md AGENTS.md
git -C .worktrees/abhay/direct-chat-ws commit -m "docs: two auth models, the legacy proxy routes and the direct native route (spec 1)"
```

---

### Task 11: kyaloon-app phase 1: socket direct, chat HTTP on Railway

Repository: `/Users/abhaygodara/Documents/Projects/kyaloon-app`, branch `abhay/direct-mobile-chat` (PR #11).

**Files:**
- Modify: `docs/superpowers/plans/2026-10-03-direct-mobile-chat-transport.md` (a phase 1 note, committed first)
- Modify: `src/lib/chat/transport-config.ts` (+ test), `src/lib/chat-api.ts`, `src/lib/chat/stream/DirectChatSession.ts`
- Test: `src/lib/chat/stream/DirectChatSession.recovery.test.ts` (add one test)
- Modify: `README.md`, `CLAUDE.md`

**Interfaces:**
- Changes: `ChatTransportConfig` direct kind becomes `{ kind: 'direct'; origin: string; apiBase: string }`.
- Changes: `DirectChatSessionDeps.checkAccess` becomes optional. Without it, an opaque upgrade failure takes the normal retry.
- Behavior: with `EXPO_PUBLIC_CHAT_API_URL` set, only the socket goes to the Worker. `chatApi.get` and `chatApi.history` call the RealDose API in both modes. `fetchResumeSeq` uses the RealDose get: `resume_seq` when present, else `version`. The Worker clamps that cursor to its stable boundary.

- [ ] **Step 1: Record the phase 1 decision in the app plan, and commit it**

Add this section at the end of `docs/superpowers/plans/2026-10-03-direct-mobile-chat-transport.md` and commit it before any code change:

```text
## Phase 1 split (owner decision, 2026-10-04)

- Phase 1 moves only the chat socket to the Worker (`/v1/chat/ws`). Chat HTTP (`/chat/get`, `/chat/history`) stays on the RealDose API.
- The Worker has no `/v1/chat/access` route in phase 1, so the app does not run the access check. An opaque upgrade failure takes the normal 1, 2, 5 second retry.
- `direct-http.ts` stays in the code for phase 2. Nothing calls it in phase 1.
- Worker plan: kyaloonAI `docs/superpowers/plans/2026-10-04-direct-chat-ws-phase-1.md`.
```

```bash
git -C /Users/abhaygodara/Documents/Projects/kyaloon-app add docs/superpowers/plans/2026-10-03-direct-mobile-chat-transport.md
git -C /Users/abhaygodara/Documents/Projects/kyaloon-app commit -m "Record the phase 1 split: socket direct, chat HTTP on the RealDose API."
```

- [ ] **Step 2: Write the failing tests**

In `src/lib/chat/transport-config.test.ts`, change the two direct expectations to include the API base:

```typescript
    expect(resolve('https://chat.kyaloon.in')).toEqual({ kind: 'direct', origin: 'https://chat.kyaloon.in', apiBase: API })
    expect(resolve('https://chat.kyaloon.in/')).toEqual({ kind: 'direct', origin: 'https://chat.kyaloon.in', apiBase: API })
```

and

```typescript
    expect(resolve('http://localhost:8787', true)).toEqual({ kind: 'direct', origin: 'http://localhost:8787', apiBase: API })
```

Add to `src/lib/chat/stream/DirectChatSession.recovery.test.ts`, inside `describe('opaque upgrade failure', ...)`:

```typescript
  it('retries after 1 second when the session has no access check (phase 1)', async () => {
    const { session } = makeSession({ checkAccess: undefined })
    startTurn(session, 'hi', 7)
    await settle()
    latest().serverClose(1006)
    await vi.advanceTimersByTimeAsync(999)
    expect(FakeSocket.all).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(FakeSocket.all).toHaveLength(2)
  })
```

Run: `npx vitest run src/lib/chat/transport-config.test.ts src/lib/chat/stream/DirectChatSession.recovery.test.ts`
Expected: FAIL. The config has no `apiBase` on the direct kind, and the session calls a missing access check.

- [ ] **Step 3: Change the code**

In `src/lib/chat/transport-config.ts`, change the direct member of `ChatTransportConfig` to `{ kind: 'direct'; origin: string; apiBase: string }`, and the last return to `return { kind: 'direct', origin: url.origin, apiBase: input.apiBase }`. Change the file comment "One value selects one transport for all three: the socket, the list and the get." to "One value selects the socket transport. In phase 1 the chat HTTP calls stay on the RealDose API in both modes."

In `src/lib/chat/stream/DirectChatSession.ts`:

1. Make the dep optional: `checkAccess?: (chatId: string, token: string) => Promise<AccessCheck>` and change its comment to "GET /v1/chat/access with the token of the failed upgrade. Phase 2 only."
2. In `lose()`, change the transient branch condition to `if (!opened && !this.cycle.diagnosed && token && this.deps.checkAccess)`.
3. In `diagnose()`, read the dep into a const first and return when it is missing:

```typescript
  private async diagnose(token: string): Promise<void> {
    const checkAccess = this.deps.checkAccess
    if (checkAccess === undefined) {
      this.scheduleRetry(null)
      return
    }
    this.cycle.diagnosed = true
    const turn = this.turn
    let check: AccessCheck
    try {
      check = await checkAccess(this.chatId, token)
    } catch {
      check = { kind: 'retry' }
    }
```

   Keep the rest of `diagnose()` as it is.

In `src/lib/chat-api.ts`:

1. Remove the `directHttp` constant and the `createDirectChatHttp` import.
2. In `makeSession`, in the direct branch, remove `checkAccess`, and change `fetchResumeSeq` to:

```typescript
      // Phase 1: the RealDose get. Its version is a safe start, because the Worker clamps it to the stable boundary.
      fetchResumeSeq: async id => {
        const token = await chatAuth.token(userId)
        if (token.kind !== 'token') throw new Error('no session for the cursor reload')
        const envelope = await chatPost<ChatHistoryResponse>('/chat/get', { chat_id: id, user_id: userId }, token.token)
        return envelope.resume_seq ?? envelope.version
      },
```

3. Replace the bodies of `chatApi.get` and `chatApi.history` with:

```typescript
  /** POST /chat/get on the RealDose API. Phase 1 keeps chat HTTP there in both modes. */
  get: async (chat_id: string, user_id: string, _version?: number, token?: string | null): Promise<ChatHistoryResponse> => {
    if (chatTransport.kind === 'invalid') throw misconfigured()
    return chatPost<ChatHistoryResponse>('/chat/get', { chat_id, user_id }, token || undefined)
  },

  history: async (_userId: string, token: string): Promise<HistoryResponse> => {
    if (chatTransport.kind === 'invalid') throw misconfigured()
    return chatGet<HistoryResponse>('/chat/history', token)
  },
```

In `README.md`, change step 5 of "How chat works" to say that the app opens only the socket on the Worker, and that the chat history calls stay on the RealDose API in phase 1. In the env table row of `EXPO_PUBLIC_CHAT_API_URL`, change the use text to "Direct chat socket: HTTPS origin of the kyaloonAI Worker, with no path. Chat HTTP stays on the RealDose API in phase 1." In `CLAUDE.md`, change the direct chat line in the same way.

- [ ] **Step 4: Run the tests and make sure they pass**

Run: `npm run typecheck && npm test`
Expected: both pass.

- [ ] **Step 5: Commit**

```bash
git -C /Users/abhaygodara/Documents/Projects/kyaloon-app add src/lib/chat/transport-config.ts src/lib/chat/transport-config.test.ts src/lib/chat-api.ts src/lib/chat/stream/DirectChatSession.ts src/lib/chat/stream/DirectChatSession.recovery.test.ts README.md CLAUDE.md
git -C /Users/abhaygodara/Documents/Projects/kyaloon-app commit -m "Phase 1: open only the chat socket on the Worker, keep chat HTTP on the RealDose API."
```

---

### Task 12: Final checks

- [ ] **Step 1: Run every Worker check**

Run in the worktree: `pnpm typecheck && pnpm test && pnpm wrangler deploy --dry-run --env staging --outdir /tmp/kyaloon-ai-dry-run`
Expected: all pass. The dry run bundles the Worker with `jose` and checks `wrangler.jsonc`. It uploads nothing.

- [ ] **Step 2: Run every app check**

Run in kyaloon-app: `npm run typecheck && npm test`, then `EXPO_PUBLIC_CHAT_API_URL=https://chat.example.invalid npx expo export --platform ios --output-dir <scratch dir>`
Expected: all pass.

- [ ] **Step 3: Scan both diffs for secrets**

Run: `git -C .worktrees/abhay/direct-chat-ws diff origin/staging...HEAD | grep -nE "sb_secret_[A-Za-z0-9]|sb_publishable_[A-Za-z0-9]{8}|eyJ[A-Za-z0-9_-]{10,}|service_role|BEGIN [A-Z ]*PRIVATE KEY"` and the same for kyaloon-app against `main`.
Expected: no hit, except test values such as `sb_publishable_test`.

- [ ] **Step 4: Review both branches**

Ask one fresh reviewer to read spec 1, this plan, and both diffs. Fix each confirmed finding with a failing test first.

- [ ] **Step 5: Push and open the PRs**

Push `abhay/direct-chat-ws` and open the PR with `--base staging`. Push `abhay/direct-mobile-chat` (PR #11 gets the new commits) and update the PR #11 text for phase 1.

## Not covered by this plan

- Custom domains, DNS, `workers_dev: false`, preview URL controls, and the real host and Origin lists. The owner sets these at release time (spec 1 section 11).
- Proof of the fresh-token algorithm, issuer and lifetime in each environment (spec 1 section 4.1). The default allowlist is ES256.
- Real iOS runs against a deployed Worker (spec 1 section 14).
- Spec 2: tools in the Worker (Rohan's PR #31) and the public UI frame contract. `DIRECT_CHAT_ENABLED` stays `false` until both land.
- The direct HTTP routes (`/v1/chat/history`, `/v1/chat/get`, `/v1/chat/access`). Phase 2.
