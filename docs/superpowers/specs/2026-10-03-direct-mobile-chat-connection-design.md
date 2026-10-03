# Spec 1 — Direct mobile chat connection to Cloudflare

**Status:** Draft for review; no application changes or deployments made.

**Date:** 2026-10-03

**Investigation context:** [Evidence, decisions and remaining checks](2026-10-03-direct-mobile-chat-connection-context.md)

**Scope:** Native iOS and Android in `kyaloon-app`, the `kyaloonAI` Worker, and the temporary compatibility boundary with the RealDose Railway API. Web stays on its existing route until a later cutover.

## 1. Outcome and the two-spec boundary

The mobile app will open its chat socket and fetch chat history directly from the Cloudflare Worker. Supabase remains the login provider. The Worker verifies the signed-in user and enforces chat ownership itself.

The Worker already runs on Cloudflare's Workers runtime with **Hono** for HTTP routing. It is not a Fastify server. Each chat is handled by a **ChatDO**: a Durable Object with its own SQLite storage and hibernating WebSockets. **UserDO** holds the user's chat index, profile state and request counters. This design keeps those components.

There are two specifications in this migration:

| Spec | Owns |
| --- | --- |
| **1 — this document** | Direct HTTP/WS entry points, Supabase authentication, ownership, token expiry, reconnect/replay, admission limits, domain configuration, mobile routing, compatibility and release gates. |
| **2 — to be written next** | Moving `tool_rpc` execution and its database/provider logic into Workers; direct Supabase access for those tools; the public UI frame contract, including the decision about `agent_activity` and `tool_use`; live/history/replay projection. |

**Spec 1 can be implemented and tested before spec 2. Production mobile traffic cannot switch until both are ready.** The current proxy executes tools and hides their raw invocation frames. Removing it before that work moves would both stall some turns and render inappropriate cards.

Completion of both specs must give mobile chat a path with **no Railway calls**, including tool execution. Keeping tools behind a private Railway HTTP endpoint does not meet that outcome. Web retains its Railway compatibility route during this stage. Unrelated mobile catalogue, account and other existing API calls are outside this chat migration.

## 2. What the inspected code does today

The following are observations of source code, not confirmation of deployed settings.

| Responsibility | Current implementation | Spec 1 treatment |
| --- | --- | --- |
| Authenticate the user | Railway calls Supabase `getUser`. The Worker checks a shared proxy secret and trusts a supplied `user_id`. | Direct routes verify the Supabase token and derive identity from it. Legacy routes retain their separate proxy gate. |
| WebSocket credentials | Mobile sends `['kyaloon-auth', accessToken]` as offered protocols. Its native socket helper also supports headers. | Direct native connections use an `Authorization` header. |
| Ownership and sharing | Worker routes check access; ChatDO checks ownership at connection and mutation. Shared temporary chats fork on socket connect. | Preserve sharing semantics; enforce ownership again for replay, writes and every recipient of a broadcast. |
| History/list HTTP | Railway normalizes Worker data into the mobile app's envelopes. | Worker exposes these envelopes directly. |
| Reconnect | App sends `resume {last_seq}`. Worker replays persisted rows and sends a `turn_end` without `turn_id` as a replay terminator. | Add direct transport controls that distinguish replay completion from turn completion. |
| Expiry | Accepted sockets have no token expiry stored or enforced. | Persist expiry in socket attachments and enforce it during the socket lifetime. |
| Throttling | Worker HTTP/upgrades and `user_msg` consume the same UserDO counter: 100/10 minutes and 1,000/day. | Direct transport admission has its own limit; reconnects do not consume the turn budget. |
| Tools/UI | Railway has handlers for six data tools, emits `tool_progress`, flattens activity frames, and handles acknowledgements. The enabled Worker catalog must be reconciled with the newer staging revert noted below. | Spec 2 moves/adapts this work. It is a release dependency. |
| Public domain | Checked-in Wrangler configuration enables `workers.dev` because Railway uses that upstream. | Move the existing upstream to a custom domain before disabling that hostname. |

Three implementation details affect the transport design:

1. Opening an unused chat is deliberately side-effect-free: ownership and the history entry are created on the first accepted message. A second user may already have a socket attached to that unclaimed object. Once it is claimed, that socket must receive neither replay nor broadcasts.
2. A message row can contain several blocks, and activity can be appended to an existing row. Seeing one `tool_use` or `block_end` does not prove the entire row is finished. Advancing a resume cursor at that point can skip later content.
3. `runTurn` currently emits `turn_end` before ChatDO records the execution outcome. Some caught model errors return a scheduler outcome of `completed`. Recovering a disconnected turn therefore needs a persisted public outcome as well as the existing scheduler status.

## 3. Target architecture

```mermaid
flowchart LR
    M[Native mobile app] -->|Sign in and refresh| A[Supabase Auth]
    M -->|Bearer token: HTTPS and WSS| W[Cloudflare Worker / Hono]
    W -->|Public signing keys and getUser| A
    W -->|Verified user and chat access| C[ChatDO / SQLite / WebSockets]
    W -->|Chat list and admission| U[UserDO]
    C -->|Profile and turn quota| U
    C -->|Spec 2: execute tools| T[Worker tool implementations]
    T --> S[Supabase data and external providers]
    B[Existing web client] --> R[Railway compatibility proxy]
    R -->|Shared-secret legacy route| W
```

The same Supabase session can authenticate requests to both backends. Each backend verifies the token independently and uses the same `sub` value as the user ID. There is no Railway-to-Cloudflare login handoff, shared session cookie, or second login. The mobile app alone stores and refreshes the Supabase session.

Use the existing Worker deployment and Durable Object namespaces for each environment. A different public URL must not accidentally create a new chat database. Do not rename DO classes, bindings, Worker identities, or existing object names as part of this migration.

## 4. Authentication decisions

### 4.1 Modern Supabase authentication still uses JWT access tokens

Supabase continues to issue short-lived JWT access tokens. The older mechanisms being replaced are shared signing secrets and legacy JWT-shaped API keys. A publishable API key identifies the application; the user's access token identifies the person. JWKS is the list of public keys a backend can use to check those signed tokens. [Supabase JWT guide](https://supabase.com/docs/guides/auth/jwts), [API keys](https://supabase.com/docs/guides/getting-started/api-keys).

The inspected local app/API configuration points to the same Supabase project and uses modern publishable/secret API-key formats. A read-only request on 2026-10-03 to that project's public JWKS endpoint returned **one ES256 public signing key**. No credentials or private key material were requested or printed. A published key can be a standby key, so this does **not** establish which algorithm newly issued user tokens currently use.

**Release prerequisite:** inspect a fresh staging/production test session safely, verify its signature against the corresponding project's JWKS, and record the algorithm, issuer, audience and token lifetime without recording the token. Set the production algorithm allowlist to the verified asymmetric algorithm; ES256 is the expected choice given the observed public key.

### 4.2 Verification on every direct HTTP request and socket handshake

Use one shared authentication module for all direct endpoints:

1. Require exactly one usable `Authorization: Bearer <access_token>` credential. Do not accept tokens from query parameters, cookies, WS frames, or the proxy-secret header on these routes.
2. Verify the signature using a maintained Workers-compatible library, such as `jose`, with an explicit asymmetric algorithm allowlist. Initially configure ES256 after the release check above. Add RS256 only if an intentional key migration requires it.
3. Use the fixed JWKS URL derived from the configured Supabase project URL. Never follow token-provided key URLs or choose an issuer from unverified input.
4. Require and validate the claims below.
5. Call Supabase `auth.getUser(accessToken)` and require its returned user ID to equal the verified `sub`. This preserves the existing Auth-server check at admission. Use a stateless server client with a publishable key, session persistence and auto-refresh disabled; never share mutable user sessions across requests.
6. Build an internal principal from verified values. Only then apply user-specific admission limits or access user/chat data.

| Claim | Required check |
| --- | --- |
| `iss` | Exact configured issuer, normally `<SUPABASE_URL>/auth/v1`. |
| `aud` | Contains the configured audience `authenticated`; unrelated audiences fail. |
| `exp` | Required integer NumericDate in the future. No grace period that permits an expired token. Recheck immediately before accepting the socket. |
| `sub` | Required UUID user ID, matching `getUser`'s user ID. |
| `session_id` | Required UUID for a real signed-in Supabase session. |
| `role` | `authenticated`; reject anon/service-role credentials. |
| `nbf`, `iat` | Validate their types when supplied and reject future timing. Use zero clock tolerance for this release. |
| Anonymous-user state | Reject anonymous Supabase users for this native signed-in route. This does not alter the existing web guest flow. |

`getUser` makes an Auth-server request; it is not just a local token decode. Keeping this check adds admission latency and makes new connections dependent on Supabase Auth availability. That is an intentional preservation of today's behavior. There is no Auth-server request for each token streamed over an accepted socket. [Supabase getUser](https://supabase.com/docs/reference/javascript/auth-getuser).

Use bounded JWKS caching and request timeouts: a maximum ten-minute application cache, refresh on a new key ID subject to a fetch cooldown, and a five-second fetch timeout. Give `getUser` a five-second timeout too. Reject an unknown signing key after successful refresh as invalid authentication; treat a required key fetch or Auth-server outage as `503 auth_unavailable`. Never skip verification because an upstream is unavailable. The library's cache and claim options must be explicit and covered by tests. [jose remote JWKS](https://github.com/panva/jose/blob/main/docs/jwks/remote/functions/createRemoteJWKSet.md), [JWT verification options](https://github.com/panva/jose/blob/main/docs/jwt/verify/interfaces/JWTVerifyOptions.md).

**Do not put the Supabase HS256 signing secret in the Worker.** It would allow its holder to create user tokens. If fresh tokens still use HS256, complete the Supabase signing-key transition before enabling direct access. Existing Railway traffic can continue through its `getUser` path during the overlap. Wait for key caches and outstanding tokens before revocation; inventory old clients' API-key usage first. Public keys allow verification without token creation. [Supabase signing-key migration and caching](https://supabase.com/docs/guides/auth/signing-keys).

### 4.3 Expiry, logout and revocation are separate

The policy for this release is:

- Opening a socket or fetching history requires full admission authentication.
- A socket can authorize actions and receive chat data only until its accepted token's `exp`.
- Local sign-out or account switching closes all chat sockets, cancels refresh/reconnect work, and clears user-scoped session state immediately.
- An accepted server turn may finish and persist after the socket expires or disconnects. The user must reconnect with valid credentials to receive it.
- Remote logout, administrative account changes and signing-key revocation do not constitute an instant push to every open socket. This spec does not promise immediate global invalidation.

Supabase documents that stronger post-logout guarantees need a check that the token's `session_id` still exists in `auth.sessions`. Neither a valid signature nor the mere presence of that claim proves the session still exists. This release retains `getUser` admission checking and bounds open-socket access by expiry; it does not introduce a session registry or privileged session-table query. Record the actual token lifetime during release review so the remaining window is understood. [Supabase session lifetime and sign-out guarantees](https://supabase.com/docs/guides/auth/sessions).

## 5. Public routes and the trust boundary

Introduce a versioned native surface on the chosen custom domain. `CHAT_ORIGIN` below means that domain's HTTPS origin; it is a deployment value, not a proposed DNS record to create without checking the zone.

| Route | Request | Result |
| --- | --- | --- |
| `GET /v1/chat/ws?chat_id=<uuid>` | Bearer header; WS upgrade | Authenticated direct socket. |
| `GET /v1/chat/history` | Bearer header | `{conversations: [...]}` in the current mobile metadata shape. |
| `POST /v1/chat/get` | Bearer header; JSON `{chat_id}` | `{version, resume_seq, messages}`. Existing public message shape is retained; `resume_seq` is described in §8. |
| `GET /v1/chat/access?chat_id=<uuid>` | Bearer header | `{ok:true}` after a read-only check that the user may open this chat. Used to diagnose opaque failed native upgrades. |

Direct requests must not supply `user_id`, `new_user_id`, fork announcement fields or any internal identity override. Reject these fields instead of silently trusting them. Preserve chat ID spelling when looking up existing objects; validate UUID structure without introducing an object-ID normalization migration.

The access endpoint accepts an owned chat, an unclaimed chat ID, or a shared temporary chat that is eligible for a fork. It creates no metadata, profile, history entry or fork and issues no socket ticket. The actual handshake repeats authorization and owns any fork operation; the earlier check is not a grant.

The Worker constructs a fresh internal request/context when calling ChatDO. It strips caller-supplied internal headers and supplies the authenticated principal, final chat ID, protocol version and connection mode itself. The raw public request is never passed through with authority-bearing identity fields intact. DO bindings remain the only way to invoke this internal entry point.

Keep `/chat`, `/chat/get`, `/chat/list`, `/chat/history` and the other existing `/chat/*` routes under their current shared-secret gate for the legacy proxy. Never implement “JWT OR proxy secret” as a common authentication fallback. The direct route does not accept a proxy secret as user identity; the legacy route does not accept an ordinary user JWT in place of its secret. Keep the separate RAG admin gate.

Direct routes expose no guest association, delete placeholder, edit or undo endpoint. In particular, `/chat/associate` must not become publicly callable with arbitrary old/new user IDs.

### HTTP envelopes

Move the current list/history envelope mapping into the Worker boundary. Preserve nullable titles, ISO timestamp formatting, message roles, sequence numbers, and the current list `version` behavior. Do not treat list `version: 0` as a replay cursor. Unknown/private history reads both return `404 chat_not_found`, preserving the current mobile behavior and avoiding an ownership oracle.

Use `Cache-Control: no-store` for authenticated HTTP responses. Return structured errors:

```json
{"error":{"code":"auth_expired","message":"Please refresh your session.","retryable":true},"request_id":"..."}
```

Use `400` for malformed requests, `401` for invalid/missing/expired user credentials, `404` for unavailable chats, `413` for excessive bodies, `426` for a non-upgrade on the WS endpoint, `429` with `Retry-After` for admission limits, and `503` for unavailable dependencies or a disabled direct route. Configuration errors must not be reported as a user needing to sign in.

## 6. Native WebSocket handshake

For the new route, call the existing native socket helper with:

```text
URL:       wss://<CHAT_HOST>/v1/chat/ws?chat_id=<uuid>
Protocols: none
Headers:   Authorization: Bearer <current Supabase access token>
```

The Worker returns a normal `101` upgrade and does not return a `Sec-WebSocket-Protocol` selection when none was offered. The token must not appear in the URL or a selected protocol.

This deliberately uses the header capability already wired in `src/lib/chat/socket.ts`. Keeping `['kyaloon-auth', token]` would require explicit subprotocol negotiation, selecting only `kyaloon-auth`. That is unnecessary for this native route. The existing web/browser client continues using its current proxy handshake; browser migration will need its own supported credential transport.

Allow requests with no Origin, as native clients can omit it. When Origin is present, validate it against an explicit environment allowlist, including the native implementation's observed same-origin value if needed. Development localhost origins are development-only. Origin checks supplement token verification; they do not identify a user. Do not add wildcard CORS or cookie-based authentication.

Accept the server socket with `ctx.acceptWebSocket`, and serialize a versioned attachment:

```typescript
type DirectSocketAttachment = {
  v: 2;
  mode: 'direct';
  protocol: 1;
  connection_id: string;
  user_id: string;
  session_id: string;
  chat_id: string;
  expires_at: number; // Unix seconds from the verified token
  resume_pending: boolean;
  resume_deadline_at: number; // Unix milliseconds; relevant while resume_pending
  frame_window_started_at: number;
  frame_count: number;
};
```

Store no access token, refresh token, publishable key or secret in this attachment. Hibernating sockets recover their attachments on wake; altered counters must be serialized again. [Cloudflare WebSocket attachment lifecycle](https://developers.cloudflare.com/durable-objects/best-practices/websockets/).

Send this control frame before other direct content, including a fork's `chat_meta`:

```json
{"type":"session_ready","protocol":1,"connection_id":"...","expires_at":1791000000}
```

`expires_at` is in Unix seconds. It is the server's accepted deadline. `session_ready` means authentication and socket setup succeeded; the client still completes resume before sending a new turn. Set `resume_pending` on acceptance and withhold live content from that socket until the resume exchange finishes. Reject mutation frames while resume is pending. Transport controls and authorized replay have their own guarded send modes. This prevents a running turn's live frames from being mistaken for replay before the barrier.

## 7. Chat ownership and socket lifetime

### Ownership on every path

- Private existing chats: only their owner can read, resume, mutate or receive broadcasts.
- Unclaimed chats: connection, access checks and resume remain empty and side-effect-free. The first valid, quota-admitted `user_msg` claims ownership.
- Claim metadata, the first user message and its pending turn record in one ChatDO SQLite transaction. After any awaited quota call, recheck token expiry and ownership before committing. The first successful claimant wins.
- At claim time, evict attached sockets belonging to other users before sending chat content. Every send still checks ownership; eviction alone is insufficient protection against a race.
- Shared temporary chats: retain the existing read/fork policy. Direct socket setup uses the server's verified user as the fork owner, attaches to the resulting DO, and sends `chat_meta` so the mobile session adopts that ID. Do not reintroduce the proxy's old fork-and-swap behavior.
- ChatDO remains the final ownership authority. A KV share index or earlier router check cannot override its current metadata.

### Expiry on input and output

Create one guarded send path used by live streaming, errors, user-message echoes, replay, fork metadata, and direct transport controls. For every direct recipient, validate the attachment, current ownership and `now < expires_at`. Never authorize a whole broadcast using only the initiating socket's identity or expiry.

Before parsing an incoming direct frame, verify attachment validity and expiry. Recheck immediately before a mutation following awaited work. At expiry, close with `4401 auth_expired`; send no further chat content. Small expiry/error controls may be best-effort, but correctness cannot depend on their delivery. Bytes already sent before expiry cannot be recalled from the network.

Use the DO alarm to close idle expired sockets. **ChatDO already uses its one alarm to run persisted turns.** Introduce one scheduler that selects the earliest eligible turn/recovery deadline, direct-socket expiry or initial-resume deadline. Each alarm invocation closes expired/timed-out sockets, performs eligible turn work, and recomputes the next alarm in all exit paths, including “no runnable turn” and exceptions. Connecting, closing, accepting a turn and changing a turn outcome all update that same scheduler. No independent expiry `setAlarm` call may overwrite runnable work. [Cloudflare's single-alarm scheduling model](https://developers.cloudflare.com/durable-objects/api/alarms/).

An alarm may be delayed while work is executing. Input and output guards enforce expiry even then. An expiry-only wake must not start another model run while execution is already active or while the chat is blocked on required human input. Keep persisted claiming and recovery idempotent under alarm retries. Keep hibernation support; do not add per-socket intervals or depend on in-memory timers surviving a wake. Expiring a socket does not delete or cancel its accepted turn.

For rolling deployment, read existing `{user_id, chat_id}` attachments as the explicitly supported legacy schema. Newly accepted legacy connections receive an explicit legacy mode. Only the secret-gated legacy router can create this mode. Unknown or malformed attachment versions fail closed. Direct controls are sent only to direct sockets, so the old browser protocol remains compatible.

## 8. Resume and turn recovery

This section owns transport reliability. It does not decide which tools become cards or whether activity and tool-use events should be merged; spec 2 owns those choices.

### Separate the stable resume cursor from the visible version

Keep `version` as the current persisted history version. Add a `resume_seq` meaning: **all public content at or below this sequence is settled and will not acquire additional blocks from an unfinished turn**.

Compute the stable boundary from durable turn records and their trigger sequence. It must remain before the earliest unfinished turn's trigger while that turn can still change earlier output rows. Pending/running turns and legacy tool continuations count as unfinished. A human-input pause can settle its presentation only when the tool contract guarantees that later answers create a new turn and do not append to older rows. If that cannot be proved, keep the boundary earlier.

Do not advance this cursor from a delta, an individual `block_end`, an individual `tool_use`, a chat list version, or `chat_meta.version`. Existing history `version` is not sufficient because the tool loop can update an already visible row. Direct history adds `resume_seq`; direct terminal controls carry the stable value too. Conservative replay is acceptable; skipped content is not.

### Direct resume exchange

```json
{"type":"resume","last_seq":42,"turn_id":"<optional current client turn UUID>"}
```

After `session_ready`, the client sends this frame, even for preconnect. The server authorizes replay, takes a consistent snapshot of persisted rows and turn state, emits the public replay above `last_seq`, then responds:

```json
{
  "type":"resume_complete",
  "replayed_through":48,
  "resume_seq":42,
  "turn":{"turn_id":"...","status":"running"}
}
```

`turn` is null if none was requested. Otherwise its status is one of:

| Status | Mobile behavior |
| --- | --- |
| `not_found` | The server has no accepted trigger for this ID. Resend the original frame with the same ID and payload. |
| `pending` / `running` | Continue observing; do not resend or start a replacement turn. |
| `waiting_input` | Restore a pending human interaction; accept an answer under the spec 2 tool contract. Do not rerun the original turn. A server data-tool wait must never be described as requiring a client answer. |
| `completed` | Finish the local turn after replay, even if the original live `turn_end` was missed. |
| `failed` | Show the persisted, sanitized failure outcome; do not automatically generate a new turn. |

Persist enough public outcome information to distinguish success, failure and waiting for input. Do not expose raw `last_error`. Store the outcome before emitting a direct terminal `turn_end`; include a `resume_seq` in that direct terminal frame. Historical turns lacking new outcome fields may use their existing durable scheduler status and trigger row, with `failed` shown as a generic failure. For pre-migration completed rows, success versus a swallowed model error cannot be reconstructed reliably; do not invent an error detail.

The direct route uses `resume_complete` as its replay barrier. It does not use a missing-`turn_id` `turn_end` to mean both replay completion and turn completion. Legacy sockets retain their existing sentinel contract.

### Replay must not duplicate or omit UI state

Before replay, the client rebuilds the provisional portion above its last stable cursor. Already settled history below that cursor remains. Apply persisted text as a replacement for provisional text, not an additional append. Preserve draft answers while rebuilding. Tool cards and activities must reconcile by their stable identifiers; spec 2 supplies that projection for all live, replay and HTTP paths.

Take the replay snapshot and send its barrier in one ordered DO handler segment without awaited external work. Clear and serialize `resume_pending` in that same segment, so replay frames precede subsequent live frames. The client applies the replay before acting on the barrier and any later live frames. If a row is still streaming and not yet persisted, its final full block replaces provisional text when available; partial deltas are never a durable cursor.

Clamp an otherwise valid requested cursor to the server's stable boundary, considering every unfinished turn in the chat, even when no `turn_id` was requested. Tell the client the actual replay start with a direct `resume_begin {after_seq}` control before replay content; it rebuilds the provisional portion above that value. Reject a cursor beyond the allocated maximum, a non-integer or a negative cursor with `invalid_cursor`; the app reloads history and retries once from a valid stable cursor. This prevents an optimistic client cursor from skipping an unfinished row.

The server remains idempotent on `(chat_id, turn_id)`. An exact retry must neither charge the turn quota twice nor create a second execution. Reusing a turn ID with different validated content is `turn_conflict`. Persist trigger insertion and creation of its `turn_runs` record atomically. Apply the same transport rule to a user-submitted human tool answer; spec 2 owns validation of that answer's content.

## 9. Mobile token refresh and recovery

Keep the current Supabase session and AppState integration. Add one app-level refresh coordinator shared by HTTP and every chat socket, so concurrent retries do not all rotate the same refresh token.

Before every open/reopen, obtain the current session. If the access token expires within 60 seconds, refresh first. While foregrounded, schedule renewal about 60 seconds before `session_ready.expires_at`. Refresh, replace the socket with the new bearer token, then resume using the same chat ID, turn ID and stable cursor. A small randomized early offset can prevent synchronized reconnects. Do not send refresh tokens or an `auth_update` frame to ChatDO.

On backgrounding, suspend reconnect timers. The server may expire the socket while JavaScript is suspended. On foreground, obtain/refresh the session and reconnect as needed. An ordinary Supabase token refresh does not clear chat state. A changed user ID or sign-out closes and invalidates all old sessions and ignores their late callbacks.

Use a socket-generation guard for every callback and scheduled retry. Only the current connection can update UI, advance the cursor or initiate another retry. Keep one socket per cached user/chat session; planned replacements close the previous one. An intentional auth renewal must not be mistaken for a permanent turn failure.

### Failure handling

| Condition | Required client response |
| --- | --- |
| `4401`, or diagnostic HTTP `401` | At most one forced refresh per recovery cycle, then reconnect/resume. A repeated auth rejection after refresh stops that cycle and invokes the existing sign-in flow. A socket replacement does not reset the refresh budget. |
| `4403` / diagnostic `404 chat_not_found` | Stop retrying this chat; show unavailable chat. Do not refresh repeatedly. |
| HTTP `429` / `4429` | Respect `Retry-After` or the equivalent control value. Do not retry immediately or log the user out. |
| HTTP `503`, `1011`, `1012`, unexpected close/network failure | Bounded retry with jitter using the existing 1/2/5-second progression; show a retry action when exhausted. |
| `1008`, `1009`, malformed protocol or `turn_conflict` | Stop the invalid request, report a safe error; do not silently resend different content. |
| User closes chat, signs out, switches user or intentionally aborts local viewing | Cancel retries and refresh callbacks associated with that session. Existing server work follows its existing completion policy. |

Native WebSocket APIs can hide the HTTP status/body of a failed upgrade. After the first opaque upgrade failure in a recovery cycle, call `/v1/chat/access` once using the same current credential and chat ID. Its response guides auth, ownership, throttle or availability handling. A `200` only says retrying is reasonable; it does not prove the prior failure's cause. Network failure during refresh/diagnosis is recoverable and must not be treated as proof of logout. No diagnostic call on successful connections and no preflight loop.

Use a 15-second setup deadline covering `session_ready` and resume, allowing for bounded Auth/JWKS requests. Apply it to preconnect as well as active turns. The server also closes direct sockets that never finish their first resume within 15 seconds; include that deadline in the shared alarm scheduler and enforce it on incoming frames. Keep the existing 180-second inactivity behavior for active generation; auth renewal/replay cannot reset an unlimited overall retry loop. An acknowledged turn that times out remains resumable by its original ID.

## 10. Input limits and admission order

Production direct requests run in this order:

1. Allowed host, route/method and cheap request shape/header/body-size checks.
2. Broad per-IP abuse limit, before token verification or a Supabase network call.
3. Direct-route rollout gate.
4. Full token and Auth-server verification.
5. Per-user transport admission, using the verified `sub`.
6. Chat authorization, then HTTP response or socket acceptance.

Invalid credentials cannot choose a victim's UserDO or consume their turn quota. Reject excessive bodies while reading them; `Content-Length` alone is not a sufficient bound.

Initial explicit limits:

| Input/resource | Limit and enforcement |
| --- | --- |
| Bearer token | At most 16 KiB; larger/multiple conflicting credentials rejected before parsing. |
| Chat/turn IDs | UUID structure, fixed length; no arbitrary DO object-name strings on direct routes. |
| `/get` JSON body | 4 KiB, object with `chat_id` only. |
| WS client message | 64 KiB encoded bytes before JSON parsing. Direct v1 accepts text JSON only; reject binary frames. |
| User text | 1–8,000 UTF-16 code units across text blocks, with at least one non-whitespace character. This matches the current mobile character-count convention. At most 16 text blocks. |
| Mentions | At most one `mentions` block, `v:1`, at most 10 items; `product` or `category`, nonempty ID up to 256 characters and label up to 300. Deduplicate by type+ID. |
| Client content types | `user_msg` accepts text and mentions only. Reject injected `tool_use`, `tool_result`, thinking, activity, roles or internal context in a user message. |
| Human tool response | Fits the 64 KiB envelope, bounded identifier, matching pending interaction owned by this user/chat; spec 2 supplies its exact payload schema. Data-tool results are never accepted from native clients. |
| IP request admission | Initially 300 requests/60 seconds on direct routes, keyed from Cloudflare's trusted client-IP value, never arbitrary `X-Forwarded-For`. |
| Authenticated request admission | Initially 60 HTTP/upgrades per user/60 seconds. Separate from generation quota. |
| Socket frames | 60 frames/60 seconds per direct socket; counters survive hibernation in its attachment. Includes resume and invalid frames. |
| Direct sockets per chat | At most 3 for the same owner, allowing device overlap. Close expired sockets before counting. Refuse excess with a retryable connection-limit response. |
| Turn quota | Keep 100/10 minutes and 1,000/day in UserDO. New valid direct turn attempts use an idempotent `(chat_id, turn_id)` quota charge; reconnect/history/replay never charge this budget. |

Use Cloudflare rate-limit bindings for the IP and authenticated request admission limits, with separate namespaces per environment and purpose. Their counters are permissive and local to a Cloudflare location; they are abuse controls, not a globally exact quota. Keep durable UserDO accounting for turns. A generous IP limit avoids making shared mobile-network IPs the main user quota. [Cloudflare rate-limit accuracy](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

Extend quota accounting additively: retain legacy charges in the existing budget, and retain direct idempotency keys for the full 24-hour quota window. Do not double-charge a retry after a cross-DO interruption. A quota-admitted attempt may consume a slot even if a subsequent claim/connection fails; document this rather than promising a cross-DO transaction. A retry with the same ID can complete without another charge.

Validate, deduplicate and check pending interaction state before creating chat metadata. Rejected initial messages must not create empty history entries. Return frame-level business errors for `tool_pending`, quota rejection and conflicting IDs. Malformed/injected frames send a safe `invalid_frame` error and close with `1008`; excessive frames close with `1009`.

## 11. Domain, configuration and isolation

Use explicit staging and production custom domains with TLS. Add direct-route host allowlisting in the Worker so alternate hostnames cannot bypass intended edge controls. Production accepts only configured production hosts; staging exceptions must not appear in production configuration.

Before setting `workers_dev: false`, point Railway's existing `CLOUDFLARE_CHAT_WORKER_URL` at the custom domain and verify its HTTP and WS requests. Otherwise disabling the current hostname breaks web immediately. Keep `PROXY_SHARED_SECRET` provisioned while that compatibility path exists.

Also configure preview access deliberately. Cloudflare documents that `workers_dev: false` alone does not disable version, preview and deployment URLs. Set the appropriate preview controls, audit reachable alternate URLs, and enforce the host check on protected routes regardless. Administrative preview access, if needed, must not create another public mobile entry point. [Cloudflare routing controls](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), [custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

| Configuration | Purpose |
| --- | --- |
| Mobile `EXPO_PUBLIC_CHAT_API_URL` | HTTPS Worker origin, no `/api` or `/chat` suffix. Required when the direct transport is selected. |
| Existing mobile `EXPO_PUBLIC_API_URL` | Existing non-chat APIs and explicit legacy transport during rollout. |
| Worker `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Fixed Auth project and stateless `getUser` client. Publishable key is not a user credential. |
| Worker issuer/audience/algorithm settings | Exact values checked in §4; never derived from request claims. |
| Worker direct host/Origin settings | Explicit per-environment allowlists. |
| Worker `DIRECT_CHAT_ENABLED` | Defaults false; true only after both specs' release gates. |
| Worker IP/user rate-limit bindings | Per-environment namespaces and limits from §10. |
| Existing proxy and RAG secrets | Legacy proxy and admin routes only. |

The app must choose one coherent transport configuration for WS, history and get. Do not point only the socket at Cloudflare while leaving chat HTTP on Railway. Validate the origin at configuration time; require HTTPS/WSS outside explicit local development. Never silently fall back to Railway after an auth, ownership or Worker failure.

Supabase database access for tools is part of spec 2. Spec 1's auth does not require a Supabase secret/service-role key, raw Postgres credentials, Hyperdrive, or a database connection pool. The later tool spec decides data-client privilege, RLS and provider credentials independently of this public user-auth boundary.

## 12. Required handoff to spec 2

Spec 2 must prove the following before direct mobile traffic is enabled:

- Worker execution replaces every enabled proxy data tool, including its helpers, database reads/writes, cache behavior and provider calls. The inspected Railway handlers cover `search_products`, `recommend_stack`, `qc_deliverable_products`, `get_product_detail`, `compare_products`, and `get_prices`. Reconcile this handler inventory with the Worker catalog: the newer staging base reverted the `get_prices` declaration. Spec 2 must explicitly handle disabled/historical calls and decide any future re-enablement; this transport spec does not re-enable that tool.
- Mobile tool execution makes no HTTP/WS call back to Railway. Turning off or blocking the Railway chat proxy in the test path does not break a mobile conversation.
- The Worker executes each server data tool itself. An untrusted client cannot inject a result for those tools. Human answers remain explicitly authorized and validated.
- A raw server data-tool invocation never becomes a mobile render card, in live streaming, replay or HTTP history. The current mobile adapter turns every live `tool_use` into a render event; simply exposing today's raw Worker stream is insufficient.
- Tool/UI reconciliation works with §8's replay rebuilding. Spec 2 can retain or consolidate activity/tool frame types, but must keep the transport controls separate from rendered content.
- Web compatibility still works against the shared runtime. Migrated tools must not execute once in the Worker and again in Railway. Historical replay and already waiting proxy turns need a deliberate transition, with evidence against duplicate execution.
- Old histories and in-flight turns have a safe rollout policy. A waiting old `tool_rpc` turn cannot be stranded by closing its last proxy socket.

These are acceptance boundaries, not the tool implementation or UI schema. Those designs belong in the second specification.

## 13. Implementation surfaces

This is a map of the work required by the design, not code already changed.

| Repository/surface | Required change |
| --- | --- |
| AI `src/index.ts`, `src/auth.ts` | Separate direct routing/authentication from legacy secret routing; direct HTTP envelopes and read-only access diagnosis; trusted principal handoff. |
| AI `src/durable-objects/chat.ts` | Versioned attachments, owner/expiry enforcement, atomic first write, shared alarm scheduler, direct resume/terminal controls. |
| AI `src/llm/stream.ts` and direct sends | Central per-recipient authorization; stable output/outcome boundary integration with the executor. |
| AI `src/database/chat-store.ts`, schemas/migrations | Additive durable public outcome and stable-cursor support; atomic acceptance and ID/payload conflict handling. |
| AI UserDO/store | Idempotent direct-turn quota charges while retaining the legacy budget. |
| AI `src/wire/frames.ts` | Strict direct input schemas and transport control frames; legacy compatibility retained. |
| AI Wrangler/types/package configuration | Auth configuration, runtime verifier dependency, custom domains, rate-limit bindings and rollout gate; regenerate bindings. |
| Mobile `src/lib/chat-api.ts`, API-base configuration | Independent chat origin; coherent direct HTTP/WS selection and fresh bearer auth for HTTP. |
| Mobile `src/lib/chat/socket.ts`, `stream/ChatSession.ts` | Header handshake; shared refresh, expiry renewal, generation guards, diagnostic recovery, stable resume and turn-state handling. |
| Mobile history/state consumers and `worker-frames.ts` | Consume direct transport controls and `resume_seq`; preserve existing UI behavior until spec 2 supplies its projection. |
| RealDose API configuration | Repoint Worker upstream to the custom domain; retain web proxy routes. Any tool compatibility adjustment is coordinated by spec 2. |

Upon implementation, update the AI architecture index/master-spec references so the current “trust-proxy, no JWT validation” invariant explicitly applies only to legacy routes. This draft proposes that change; it does not claim the new trust model is already deployed.

## 14. Verification and acceptance

The migration requires behavioral tests at the actual boundary, including a deployed staging check on both iOS and Android. Unit tests alone cannot establish native header handling or Cloudflare upgrade behavior.

| Area | Evidence required before release |
| --- | --- |
| Token validation | Valid token succeeds; invalid signature, wrong issuer/audience/role, missing/expired `exp`, invalid subject/session, anonymous user and HS256 fail. Test identity mismatch with `getUser`. |
| Auth failures | JWKS rotation, unknown key, timeout, malformed JWKS and Auth outage fail safely with the intended distinction between 401 and 503. Concurrent users never share auth state. |
| Gate separation | User JWT cannot enter secret-only legacy routes; proxy secret cannot enter direct routes. Fake internal headers/query IDs cannot select another user's principal. RAG stays admin-only. |
| Ownership | Cross-user get/resume/write/broadcast fail. Two users preconnect to an unclaimed ID; only the eventual owner sees its messages. Test a claim racing an awaited quota request. |
| Shared chats | Eligible shared temporary chat forks to the verified user; socket binds to the fork and mobile adopts `chat_meta`; private chat does not fork or leak. |
| Native handshake | Real iOS and Android pass the bearer header, offer no auth subprotocol, receive `session_ready` and complete resume. Existing web handshake still works. |
| Expiry | Idle and streaming sockets expire; no post-expiry input mutation or output send. Test after hibernation, mid-await and with multiple peers holding different token deadlines. |
| Alarm scheduling | Idle expiry does not lose a queued turn; queued work does not erase expiry scheduling. No runnable turn, exceptions, reconnect and close all preserve the next necessary alarm. |
| Replay | Disconnect before send, after acceptance, mid-row, between activity updates, after model completion but before terminal delivery, and during token renewal. No duplicate execution, missing blocks or permanent spinner. |
| Idempotency | Same ID/same payload resumes without double charge; changed payload conflicts. Crash boundaries between quota admission and chat transaction preserve retry safety. |
| Auth lifecycle | Background through expiry, foreground, offline refresh, simultaneous socket refreshes, sign-out and account switch. Late old-user callbacks do not repopulate state. |
| Input/admission | Size and text/mention limits at boundary values; unsupported blocks and binary input; spoofed IP headers; 429 retry behavior; rejected first message leaves no chat metadata/index. |
| HTTP compatibility | List timestamps/titles and get messages match existing mobile expectations; owner/private behavior and stable cursor work for old and new histories. |
| Tools and coexistence | All §12 gates, including live/history/replay UI parity and no duplicate execution with an old web client attached. |
| Deployment | Approved hosts succeed; workers.dev/preview alternatives cannot reach protected routes; legacy proxy reaches the new domain; production and staging use their intended data/auth bindings. |

Use the existing Worker Vitest environment and mobile transport test harnesses. Regenerate Worker types when bindings change; run relevant tests and typechecks in each changed repository. Include one real staged Supabase sign-in/refresh flow and one real socket reconnect; mock-only success is insufficient for rollout.

## 15. Rollout and rollback

1. **Record the baseline.** Capture current connect-to-ready time, first-token latency, reconnect success, tool completion and HTTP-history behavior using the same devices, account and workload as the staged direct path. Record repository revisions and deployment identities.
2. **Verify Auth prerequisites.** Confirm fresh asymmetric user tokens, issuer/audience/lifetime, key rotation overlap and intended Supabase project in each environment. Provision only the auth configuration needed by spec 1.
3. **Establish custom domains.** Test both HTTP and WS. Move Railway's upstream first, verify web, then disable workers.dev and configure preview access/host restrictions.
4. **Implement and deploy spec 1 with direct access disabled.** Additive schemas and legacy parsing must survive rolling deploys. Tests may enable direct mode with controlled tool fixtures; this is not evidence that real tools are migrated.
5. **Implement spec 2 and pass the combined gates.** Demonstrate every migrated tool and every public projection path. Resolve/drain or migrate old pending proxy work using its explicit policy.
6. **Enable staging, then a controlled mobile cohort.** Ship a coherent mobile direct configuration. Keep old app builds and web functional. Begin with internal accounts, then a small release cohort before general availability.
7. **Expand only with evidence.** Zero cross-user/expiry leaks, duplicate tool execution or raw data-tool cards is mandatory. Review setup failures, refresh loops, 429s, reconnect outcomes and latency against the baseline. Numeric performance thresholds should use the measured baseline; this spec promises no unmeasured latency reduction.

Keep a previously validated direct Worker version available for rollback, with compatible additive data schemas. Roll back to that version when possible. Disabling `DIRECT_CHAT_ENABLED` stops new direct HTTP/upgrades; the incident procedure must also close existing direct sockets or replace the deployment so an admission flag is not mistaken for immediate socket revocation. Mobile then shows a recoverable unavailable state.

Reverting mobile to the proxy is an explicit cohort/build rollback only while that path has been proven compatible with the migrated tool runtime. It must never happen automatically after a 401/403 or after sending a turn without preserving its ID. Do not roll back to a pre-migration Worker that cannot interpret stored outcomes or required tool state.

Do not remove the Railway service or its chat secret in this phase: web still uses it, and unrelated APIs remain there. After the later web cutover, the old chat proxy routes and their secret can be retired separately. That temporary compatibility does not permit a Railway dependency in the new mobile chat path.

## 16. Observability and completion criteria

Emit structured events for admission result, handshake/setup duration, auth verification duration, close category, auth renewal, replay duration/count, restored turn status and throttling. Correlate using request/connection IDs and existing chat/turn identifiers under the project's logging policy. Never log Authorization headers, raw tokens, offered auth protocols, refresh tokens, whole request bodies or raw socket payloads. The current local development raw-frame logger needs to respect this rule when transport controls are added.

Report latency from the user's perspective: open-to-resume-ready, send-to-first-delta and reconnect-to-recovered-turn. Removing a network hop does not by itself establish an improvement; Auth calls, DO placement and the model still affect timing.

**Spec 1 implementation is complete when** its auth, HTTP, ownership, lifetime, resume, configuration and compatibility tests pass with direct production access still gated as necessary. **The mobile migration is complete when** both specs pass the combined release gates and direct mobile chat, history and tools work with the Railway chat path unavailable.

Deployment inputs still to record during implementation: actual staging/production chat hostnames; fresh-token signing algorithm and lifetime; intended auth project per environment; mobile cohort/release mechanism; and measured performance baseline. These are operational inputs, not unresolved choices about where authentication or tools run.

## 17. Source map

Inspected on 2026-10-03: `kyaloonAI` HEAD `1a3de9c`; `kyaloon-app` HEAD `ce89954`; RealDose HEAD `30372833`. Existing local changes were present in the mobile session logger and a Railway proxy comment; they were read and left untouched. Deployment state was not inferred from these revisions. During PR preparation, `origin/staging` advanced to `a93e411`, which reverts the Worker `get_prices` declaration through `0ceebbb`. The PR uses that newer base; the source links below preserve the original investigation snapshot. The companion context records this inventory difference.

| Evidence | Files |
| --- | --- |
| Current proxy authentication, handshake and routing | [Railway WS route](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/routes/chat-worker-ws.ts), [auth plugin](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/plugins/auth.ts) |
| Proxy tool execution and frame handling | [workerProxy](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/chat/workerProxy.ts), [tool executors](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/tools/executors.ts) |
| HTTP shapes currently consumed by mobile | [chat-v2 routes](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/routes/chat-v2.ts), [workerHttp mapping](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/chat/workerHttp.ts) |
| Worker routing and trust model | [index.ts](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/index.ts), [auth.ts](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/auth.ts), [Wrangler configuration](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/wrangler.jsonc) |
| Socket, ownership, scheduling and storage | [ChatDO](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/durable-objects/chat.ts), [UserDO](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/durable-objects/user.ts), [chat store](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/database/chat-store.ts) |
| Mutable rows, emissions and public projection | [tool loop](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/llm/tool_loop.ts), [stream sink](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/llm/stream.ts), [wire types](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/wire/frames.ts), [public content](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/wire/public-content.ts) |
| Native connection and refresh lifecycle | [chat API](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat-api.ts), [socket helper](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/socket.ts), [ChatSession](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/stream/ChatSession.ts), [Supabase client](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/supabase.ts) |
| Mobile frame rendering and input limits | [worker frames](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/stream/worker-frames.ts), [history decoding](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/history-decode.ts), [mention rules](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/mentions/rules.ts), [mention items](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/mentions/items.ts) |
| Existing architectural constraints | [Cloudflare migration design](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/docs/superpowers/specs/2026-05-01-cloudflare-migration-design.md), [lazy chat creation](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/docs/superpowers/specs/2026-07-13-lazy-chat-creation-design.md) |

The cited implementation is evidence of current behavior. Earlier architecture documents describing proxy trust are not authorization to retain that trust on the proposed public direct route. This document is the proposed replacement for that boundary; it leaves spec 2's tool and UI decisions for the next step.
