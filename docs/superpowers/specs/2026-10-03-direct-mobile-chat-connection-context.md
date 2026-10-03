# Investigation context — Direct mobile chat connection

**Recorded:** 2026-10-03
**Companion specification:** [Spec 1 — Direct mobile chat connection to Cloudflare](2026-10-03-direct-mobile-chat-connection-design.md)

This file preserves the relevant conversation, investigation evidence, decision rationale and unresolved checks behind spec 1. It is a handoff record for reviewers and future implementation work. The companion specification contains the proposed requirements. Application implementation and spec 2 have not been started in this task.

## 1. User intent and confirmed scope

The investigation began with a question: what does the Fastify Railway proxy in `chat-worker-ws` provide that would be lost if the mobile app connected directly to `kyaloonAI` on Cloudflare? Authentication and `tool_rpc` were the user's initial examples. The user asked for conclusions grounded in both repositories rather than a generic recommendation to remove a proxy.

The user then asked what backend the Worker uses and whether authentication could work across both Railway and Cloudflare. They recalled JWT as an older Supabase mechanism and wanted the distinction explained simply.

The resulting direction, explicitly confirmed in the conversation, is:

1. Create **two substantial specs**, in sequence.
2. Spec 1 covers direct connection migration, authentication and socket mechanics.
3. Spec 2 will cover moving `tool_rpc` and its database/business logic into Workers, plus the UI frame contract. That includes deciding whether `agent_activity` and `tool_use` remain separate.
4. Mobile chat and its tools must ultimately work without Railway. A Worker-to-Railway private tool API was an earlier possibility, but it does not satisfy the user's chosen outcome.
5. The Worker may access Supabase directly for the migrated tool logic. The data access design belongs in spec 2.
6. For this step, **write spec 1 only**. The user clarified that “implement the first spec” meant writing the specification, not changing application code.
7. **Mobile first; web cutover later.** This was a separate explicit clarification after discovering that RealDose web chat uses the same proxy.
8. The follow-up request is to preserve this context in a second file and create a PR containing the spec and this context file. It is not authorization to implement either migration or deploy it.

The user prefers simple explanations. Definitions that matter here:

- **JWT access token:** a short-lived signed credential for a user.
- **JWKS:** the public keys used to check those credentials; they cannot create new credentials.
- **ChatDO:** the Cloudflare Durable Object that owns one chat's state, stored messages, turn execution and sockets.
- **Resume cursor:** a marker telling the server which persisted chat content the client has safely received.
- **Public projection:** choosing and shaping the stored/server events the UI is allowed to receive.

## 2. Evidence and its limits

### Repository snapshots

| Repository | Revision inspected | Role |
| --- | --- | --- |
| [kyaloonAI](https://github.com/Ronitron007/kyaloonAI) | `1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537` | Cloudflare Worker, Hono routes, Durable Objects, SQLite storage, tool loop. |
| [kyaloon-app](https://github.com/Ronitron007/kyaloon-app) | `ce89954e216e8f1d3d979ee77fe8ad341f648a56` | Expo/React Native app, Supabase session, mobile chat transport and UI adapters. |
| [RealDose](https://github.com/Ronitron007/RealDose) | `303728333493cb90958a744bffe015e269292eb9` | Fastify API, Railway chat proxy, tool executors, pricing and other providers, existing web client. |

The AI checkout was on `staging`, initially clean apart from the new spec. The app had an existing development raw-frame logging change in `ChatSession.ts` and unrelated untracked files. RealDose had an existing comment change in `chat-worker-ws.ts` and an untracked Supabase key-replacement plan. Those changes were not part of this work and must not be swept into this PR.

Source inspection establishes checked-in behavior. It does not establish the currently deployed Worker version, Railway environment, Cloudflare hostnames, DNS configuration, or staging/production Supabase settings.

### Change found while preparing this PR

Fetching `origin/staging` for the PR revealed two newer commits: `0ceebbb` reverted the Worker `get_prices` declaration/prompt guidance, and merge `a93e411` landed that revert through PR #30. The change affects tool specs, the system prompt and their tests; it does not implement direct authentication or sockets.

The documentation PR is based on that newer staging state. The original investigation revision remains pinned above and in evidence links. RealDose's inspected proxy/executor still handles `get_prices`, but the latest Worker tool catalog no longer advertises it. The six-handler inventory below therefore is not a claim that six data tools remain enabled in the current Worker. Spec 2 must reconcile enabled tools, existing handlers and historical/in-flight data before deciding the final migration inventory. Publishing these docs must not re-enable a reverted tool.

### Read-only authentication checks

- Local app and API configuration pointed at the same Supabase project.
- The local app used a modern `sb_publishable_…` API key; the API used a modern `sb_secret_…` key. Only key-format metadata was inspected for this conclusion.
- A public JWKS request on 2026-10-03 returned one key with metadata `{alg: "ES256", kty: "EC", use: "sig"}`.
- No access token, refresh token, private signing key or API secret is included in either document.
- The JWKS result proves that an asymmetric public verification key is published. A standby key can be published, so it does **not** prove that fresh access tokens are already signed with ES256.
- No fresh user token was obtained or decoded as part of this task. The actual active signing algorithm, token lifetime, claim shape and per-environment project mapping remain release checks.

An initial public-endpoint attempt failed under restricted networking. The subsequent approved read-only request succeeded and printed only the public key count and algorithm/type metadata. A network-access failure was not interpreted as absence of JWKS support.

## 3. Current request paths

```mermaid
flowchart LR
    M[Mobile app] -->|Supabase sign-in / refresh| A[Supabase Auth]
    M -->|WS + chat HTTP| R[Railway Fastify API]
    B[RealDose web chat] --> R
    R -->|getUser| A
    R -->|Proxy secret + supplied user ID| W[Cloudflare Hono Worker]
    W --> C[ChatDO]
    W --> U[UserDO]
    C -->|Stream / tool requests| R
    R -->|Data-tool execution| S[Supabase / provider APIs]
```

The Worker is a TypeScript Cloudflare Worker with Hono, not another Fastify backend. ChatDO uses SQLite-backed Durable Objects and the WebSocket Hibernation API. The tool loop uses Workers AI and the existing AI/RAG bindings. UserDO owns the user's chat index, a profile record and durable throttle accounting.

The current trust boundary is important: the Worker is intentionally secret-gated and reads user IDs supplied by the proxy. Making that route public without moving authentication would allow identity spoofing. The proposed direct route changes the trust boundary; it cannot be achieved by changing only the mobile URL.

The new spec also migrates mobile history/get HTTP requests. Moving only the WS endpoint would leave ordinary chat operations dependent on Railway.

## 4. What Railway currently contributes

Primary references: [WS route](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/routes/chat-worker-ws.ts), [proxy frame handler](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/chat/workerProxy.ts), [HTTP mapping](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/chat/workerHttp.ts), [chat HTTP routes](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/routes/chat-v2.ts).

### Authentication and connection admission

- The Fastify auth plugin calls Supabase `getUser` for bearer credentials.
- The chat WS route can also extract the access token from the offered `kyaloon-auth` subprotocols and call `getUser`.
- It compares the authenticated user to the query `user_id`.
- It validates UUID shape for `chat_id`, checks an Origin allowlist, and applies the configured WS route rate limit.
- `openWorkerSocket` constructs the upstream URL and sends `x-kyaloon-proxy-secret` plus any forwarded Authorization header. The shared secret is what the current Worker relies on.

### Proxy transport mechanics

- The route maintains two sockets, queues downstream messages while the upstream opens, and forwards frames after setup.
- It has upstream connection/resume timeout behavior, proxy-specific errors, and close/error propagation.
- It tracks the active turn and tool-use IDs.
- Legacy fork-and-swap support is present. The current Worker normally opens the already-forked ChatDO and emits `chat_meta`, so that old swap path is not the normal current flow.

The direct migration eliminates the two-socket relay but must preserve useful client-visible behavior: bounded setup, recognizable errors, correct reconnection, and chat-ID adoption after a fork.

### Tool execution and public frames

- The inspected Railway proxy has handlers for six data tools. Which calls are emitted depends on the Worker tool catalog; see the newer staging change above.
- Their `tool_use` frames are withheld from the client.
- The proxy emits `tool_progress` updates and sends the result back to the Worker as a tool-result payload.
- It flattens `agent_activity` frames for the UI.
- Display-effect tool calls are forwarded and acknowledged; human-input tools are forwarded for the user to answer.

This behavior makes the proxy an execution and UI adaptation layer. Passing the raw Worker socket through to the current app would change behavior materially.

### HTTP shapes

- Mobile `POST /api/chat/get` currently includes `user_id` and `chat_id`; Railway verifies the user match and calls Worker history.
- Private/missing history is normalized to `404 chat_not_found`.
- Mobile `GET /api/chat/history` is mapped to `{conversations: [...]}`, including ISO dates, title normalization and the expected metadata fields.
- Create/respond/edit/undo routes are already unsupported/retired in this Worker-backed path. The Worker delete endpoint is a placeholder. The direct spec does not revive these operations.

## 5. Worker findings that shaped spec 1

Primary references: [router](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/index.ts), [auth helpers](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/auth.ts), [ChatDO](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/durable-objects/chat.ts), [UserDO](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/durable-objects/user.ts), [chat store](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/database/chat-store.ts), [wire protocol](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/wire/frames.ts), [public projection](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/wire/public-content.ts).

### Route separation and identity

- `/chat/*`, including the bare `/chat` WS route, is protected by `PROXY_SHARED_SECRET` before the throttle middleware.
- User identity comes from request parameters/body in existing helpers. Those helpers must not become the direct route's source of authority.
- The old `/chat/associate` operation can associate/clone temporary-user data using supplied IDs under proxy trust. It must not be exposed as a generic public operation after adding JWT auth.
- `/rag/*` has an independent `RAG_ADMIN_TOKEN` gate. User chat authentication should not replace it.
- Shared temporary chats have an existing read/fork policy. The Worker already binds the socket to the clone and supplies `chat_meta`; ownership must use the verified principal in the direct path.

### Lazy creation and ownership

- The current lazy-creation design intentionally does not create chat metadata on preconnect/resume.
- `handleUserMsg` claims an unclaimed chat on first write. In the inspected code this occurs before the turn throttle, which can leave a rejected first message with metadata already created.
- Mutation checks exist, but `resume` bypasses that mutation check.
- Broadcast paths use every attached socket without a common per-recipient owner/expiry guard.
- Two users can have sockets attached to an unclaimed object before the first user claims it. Once ownership exists, the other socket must be excluded from replay and every broadcast.
- Awaiting a UserDO quota call introduces an opportunity for ownership or expiry to change. The direct path needs a final check before its atomic chat transaction.

The spec requires ownership and the first message/turn record to be committed together after validation and quota admission. An early router check is insufficient for all later socket activity.

### Expiry and hibernation

- Current socket attachments contain only `user_id` and `chat_id`.
- No token expiry is rechecked on incoming messages or outgoing streams after connection.
- `ctx.acceptWebSocket` and serialized attachments already support hibernation; preserving those patterns is part of the design.
- A timer held only in an instance field cannot establish correctness across hibernation.
- The live stream sink in [stream.ts](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/llm/stream.ts) broadcasts without token checks. Guarding only `webSocketMessage` would leave expired clients receiving output.

### The existing alarm is already occupied

- ChatDO executes persisted `turn_runs` through its alarm.
- The inspected alarm recovers stale runs, claims pending work, awaits execution, persists its outcome and schedules further eligible work.
- It returns early when no run is available. That path must still reschedule an expiry deadline after migration.
- Separate calls that schedule socket expiry can overwrite the alarm used for turns. One scheduler must calculate the next relevant deadline.
- An expiry wake must not accidentally start a second model run or bypass a wait for human input. Persisted claim/recovery semantics remain necessary.

### Replay and turn outcome

- `replayAfter(last_seq)` reads persisted nonempty rows above the cursor.
- Several content blocks can share one row/sequence.
- The tool loop can append activity blocks to that same row after earlier blocks have been emitted.
- Current replay terminates with `turn_end` without `turn_id`.
- A client that missed the real terminal `turn_end` cannot infer from this sentinel alone whether its accepted turn is pending, running, waiting or completed.
- `runTurn` emits terminal frames before the outer scheduler stores the final state. Some caught model failures return scheduler status `completed`; durable public failure information needs separate treatment.
- User-message deduplication is based on the turn ID. The new direct contract also distinguishes an exact retry from reuse of the same ID with different content.

These findings explain the spec's stable `resume_seq`, durable public outcome and explicit resume controls. They are transport requirements caused by routine expiry/reconnect, while the choice of rendered tool/activity events stays with spec 2.

### Limits and configuration

- Current client-frame parsing is shallow: a `user_msg` content array is accepted without a strict allowlist of block types.
- The mobile app already sends mention blocks, although the Worker's current `ContentBlock` union does not explicitly describe them. A stricter parser must preserve legitimate mentions rather than reject the app's actual payload.
- UserDO currently allows 100 throttle events per ten minutes and 1,000 per day. HTTP/upgrades and messages share this budget, so repeated reconnects can block recovery.
- `workers_dev` is intentionally enabled in checked-in Wrangler configuration because Railway uses that upstream.
- Observability has a top-level disabled setting despite nested log settings. Do not assume the logs needed for rollout are already enabled in production.
- Supabase JS is currently a development dependency in the Worker package; the new runtime Auth client/verifier needs deliberate dependency and build treatment.

## 6. Mobile findings

Primary references: [chat-api.ts](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat-api.ts), [socket.ts](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/socket.ts), [ChatSession.ts](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/stream/ChatSession.ts), [worker-frames.ts](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/chat/stream/worker-frames.ts), [Supabase client](https://github.com/Ronitron007/kyaloon-app/blob/ce89954e216e8f1d3d979ee77fe8ad341f648a56/src/lib/supabase.ts).

- The app has one persisted Supabase session with secure storage, token auto-refresh and AppState start/stop handling.
- Chat is gated on a signed-in user. The native route does not need to invent a new guest authentication scheme.
- ChatProvider closes/reset sessions when the user identity changes. This remains the foundation for sign-out/account-switch isolation.
- The app creates UUID chat/turn IDs, preconnects while the user is preparing a message, caches sessions per user/chat, and rekeys the session after `chat_meta` changes the chat ID.
- Chat currently shares the general `EXPO_PUBLIC_API_URL` base with other APIs. A separate chat origin is needed so this migration does not reroute unrelated requests.
- `createChatSocket` already supports React Native's third constructor argument for headers. Current auth uses offered protocols instead. Native header behavior still needs real iOS and Android staging validation.
- `ChatSession` already has a `getSession` refresh path and a forced `refreshSession` callback, but multiple sessions need a shared coordinator to avoid concurrent refresh attempts.
- Reconnect uses 1/2/5-second delays; resume has an eight-second sentinel watchdog; active turns have a 180-second timeout/inactivity mechanism.
- The existing auth retry recognizes proxy-specific authentication errors. A direct Worker needs its own HTTP/WS error contract, especially when a failed native upgrade hides the HTTP response.
- `resumeCursor` can advance on individual persisted-looking frames. It does not prove that all blocks in a mutable row have arrived.
- The app may resend the same outbound frame if it saw neither an echo nor `turn_begin`. Durable resume status makes that decision reliable after a disconnect.
- A local abort stops viewing/waiting; it does not currently cancel server generation. The migration does not silently turn it into server cancellation.

### UI and input details that must not get lost

- Every live `tool_use` currently becomes a render event. A `tool_use_start` can begin rendering even before the full tool frame.
- History decoding uses a render-tool allowlist, which is different from the broad live behavior.
- The app can already consume both flattened and nested Worker `agent_activity` shapes. This is useful evidence for spec 2, not a decision to retain both indefinitely.
- Proxy `tool_progress` and Worker `agent_activity` currently both contribute agent-step UI state.
- The proxy-tool list in the inspected mobile history adapter does not include `get_prices`. Public projection needs a consistent inventory during spec 2.
- User frames contain text and optionally `{type: "mentions", v: 1, items: [...]}`.
- Current composer limits are 8,000 characters, ten mentions, and 300-character mention labels. The spec aligns with those values rather than inventing an unrelated text limit.
- Multiple-choice answers are sent as `tool_result`, with a new client turn ID and a nested JSON answer payload. They are user input, not permission for the client to supply arbitrary server-tool results.
- A comment in the mobile frame builder refers to the proxy reading the user's profile. The inspected Worker tool loop actually reads its profile from UserDO. Comments must be checked against execution before they become migration requirements.

## 7. Tool context retained for the next specification

Spec 2 has not been drafted. This inventory preserves why moving `tool_rpc` is more than moving one function or changing a frame name.

Primary references: [executors.ts](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/tools/executors.ts), [pricing cache](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/pricing/cache.ts), [quick-commerce tool](https://github.com/Ronitron007/RealDose/blob/303728333493cb90958a744bffe015e269292eb9/api/src/quickcomm/qc-deliverable.ts), [Worker tool loop](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/llm/tool_loop.ts), [tool classification/specs](https://github.com/Ronitron007/kyaloonAI/blob/1a3de9c6144dad7fa7f8fe2a83ebb7b4f7635537/src/llm/tool_specs.ts).

| Current proxy data tool | Relevant mechanics to trace when writing spec 2 |
| --- | --- |
| `search_products` | Supabase product view queries, filters/sorting and the product fields delivered to the model. |
| `get_product_detail` | Product/evaluation data, score presentation, variant identity and links. |
| `compare_products` | The same data/format conventions across multiple products. |
| `recommend_stack` | Shared stack-building logic, personalization and health gating. It is not just a generic database lookup. |
| `get_prices` | Provider calls, database cache reads/writes, deadlines, concurrency controls, circuit breakers and process-local in-flight deduplication. |
| `qc_deliverable_products` | Quick-commerce mapping and live provider availability logic. |

`executors.ts` also has `get_user_profile`, but that does not make it one of the six tools currently handled as proxy data tools by `workerProxy.ts`. The Worker has its own internal profile path. Spec 2 must check which code actually executes rather than copy every case in the API dispatcher.

The pricing module has process-global `INFLIGHT`, `BREAKERS` and a concurrency limiter. Copying these objects into a Worker isolate would not make them global across isolates or Durable Objects. Their required consistency and lifetime need an explicit design in spec 2.

The Worker already classifies internal, proxy-data, display-effect and human-input tools. Internal calls execute in the Worker, with persisted/streamed activity updates. Display effects currently finish without needing the same continuation as a data-tool result; legacy acknowledgement handling still exists. Human input has a distinct waiting/continuation path.

That existing internal dispatch is a plausible integration point for migrated data tools. The specification still needs to decide dispatch boundaries, privilege/RLS, caching, retries, provider failure behavior and UI projection. No choice between one or two UI frame types was settled in this conversation.

Coexistence matters because both clients reach the same runtime/storage: a tool must not execute in the Worker and then execute again in the old Railway proxy. Replay of historical tool-use rows and already-waiting proxy turns must be covered before the mobile cohort moves.

## 8. Decisions made in spec 1 and why

| Proposed decision | Evidence/rationale |
| --- | --- |
| Reuse Supabase login on both backends | Both services can verify a token issued by the same project and use its `sub`. Hosting provider is not the login authority. |
| Asymmetric local verification plus `getUser` at admission | Avoid distributing a token-minting secret, enforce exact claims, and preserve today's Auth-server lookup. The added admission latency/dependency is explicit. |
| No local HS256 secret | A shared signing secret can mint user tokens. If fresh sessions still use HS256, change signing keys before enabling direct traffic. |
| Native Authorization header | Existing socket helper already supports it; native v1 avoids credential-bearing subprotocol negotiation. Web remains on the existing route for now. |
| Separate versioned direct and legacy routes | Public user identity and a trusted proxy identity have different authority. Neither credential may become a fallback for the other route. |
| No client `user_id` authority | Identity comes from verified claims; public fields/headers cannot override the internal principal. |
| Reconnect with a refreshed token | Keeps authentication at the handshake boundary and avoids persisting or processing tokens in ordinary WS frames. |
| Expiry checks on every recipient as well as input | Closing idle sockets alone does not stop a delayed alarm or a live broadcast from using an expired connection. |
| One alarm scheduler | Chat turns already use the DO's alarm. Socket expiry and initial-resume deadlines must coexist with that work. |
| Stable resume cursor and explicit resume status | Rows can change after individual blocks; the old replay sentinel cannot report a completed/disconnected turn. |
| Separate direct transport and turn limits | Auth renewal, replay and history access should not spend the generation budget. Durable idempotency prevents duplicate charges. |
| New routes gated until spec 2 is ready | Current raw frames expose server tool calls and the Worker still needs the proxy to execute those tools. |
| Preserve web compatibility temporarily | The user explicitly selected mobile first. Removing Railway or its secret now would break web and unrelated APIs. |

The hard numbers proposed in spec 1, including admission limits, byte limits, setup deadlines and connection count, are design recommendations. They were not all pre-existing configuration. Existing code supplied the 8,000-character/ten-mention UI limits and the 100-per-ten-minute/1,000-per-day UserDO budget. Measurements can justify tuning the new limits during implementation without weakening ownership or authentication.

## 9. Authentication explanations and caveats

JWT itself is still part of current Supabase authentication. The migration away from legacy API keys is separate from signing-key migration. Finding modern `sb_publishable_…`/`sb_secret_…` keys does not prove that user access tokens use asymmetric signing.

The same signed-in user can call both Railway and Cloudflare using their current Supabase access token, provided both validate the same intended project and authorization rules. This does not imply browser cookies automatically transfer across domains or that Cloudflare Access authenticates the app's users. The mobile app explicitly supplies the token.

`getUser` contacts Supabase Auth. Local JWT verification checks the signed claims. Neither statement should be expanded into a promise of instantaneous logout across existing sockets. The spec bounds socket access by the accepted token's expiry and closes local sockets on sign-out/account switch. Stronger server-wide session invalidation would need additional session/revocation checks, and was not added to this spec.

A socket's expiry does not erase a turn already accepted by the server. Its execution can finish and be stored; a newly authenticated connection can recover the result. This distinction prevents routine token renewal from being treated as model cancellation.

## 10. External references checked during the investigation

These explain platform behavior. Numeric limits and architectural choices in the spec are project recommendations unless explicitly attributed.

| Reference | Used to verify |
| --- | --- |
| [Supabase JWTs](https://supabase.com/docs/guides/auth/jwts) | User access tokens remain JWTs; public verification depends on the signing algorithm. |
| [Supabase signing keys](https://supabase.com/docs/guides/auth/signing-keys) | Asymmetric versus shared-secret signing, standby keys, rotation and JWKS caching. |
| [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys) | Publishable/secret keys identify application components and are distinct from user credentials. |
| [Supabase getUser](https://supabase.com/docs/reference/javascript/auth-getuser) | The method performs an Auth-server request. |
| [Supabase sessions](https://supabase.com/docs/guides/auth/sessions) | Session IDs, refresh behavior and stronger post-logout validation. |
| [jose JWTVerifyOptions](https://github.com/panva/jose/blob/main/docs/jwt/verify/interfaces/JWTVerifyOptions.md) | Explicit algorithm, issuer, audience and required-claim validation options. |
| [jose remote JWKS](https://github.com/panva/jose/blob/main/docs/jwks/remote/functions/createRemoteJWKSet.md) | Remote public-key lookup and caching; use a fixed trusted endpoint. |
| [Cloudflare DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) | Hibernation and serialized per-socket attachments. |
| [Cloudflare DO alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) | One scheduled alarm per object and at-least-once execution. |
| [Cloudflare rate-limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) | Fast, permissive, eventually consistent counters local to a Cloudflare location. |
| [Cloudflare workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) | Disabling workers.dev does not itself disable every alternate/preview URL. |
| [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) | Custom-domain routing configuration. |

## 11. Remaining implementation and release checks

The following were deliberately left as verification gates, not inferred facts:

- Actual deployed revisions and hostnames for staging and production.
- Fresh-token signing algorithm, exact issuer/audience, `session_id`/anonymous-user behavior and token lifetime for each environment.
- Whether the two local repositories' shared Supabase project mapping matches deployed configuration.
- Exact native Origin/header behavior on real iOS and Android builds, including failed-upgrade visibility.
- The need for explicit runtime Supabase/JWT dependencies and generated Worker binding types.
- Auth availability and cold JWKS latency versus the setup deadline.
- Safety of reconnect during multiple blocks on one row, persisted activity updates, tool waits, and the terminal-frame/storage race.
- Additive schema behavior for old histories, old socket attachments and rollback versions.
- Custom-domain/DNS availability, Railway's upstream switch, preview restrictions and effective production observability settings.
- Provider credentials, RLS/privilege, cache/concurrency and retry behavior for the later tool migration.
- Live/replay/history projection parity, human-answer validation, and duplicate execution prevention while web still uses the old proxy.
- How old pending `tool_rpc` turns will be drained or migrated.
- A coherent mobile cohort/release mechanism and a tested explicit rollback path.
- Measured setup, first-token and reconnect performance. No latency benefit was measured during this documentation task.

No infrastructure changes, auth-key rotation, DNS changes, database changes, dependency installation, production tests or application deployments were performed to write these documents. The proposed acceptance tests are not claims that the direct design already passes them.

## 12. Review and continuation guidance

Start with the companion spec, then the source sections relevant to a review question. Recheck deployed settings separately from repository defaults. The previous [Cloudflare migration design](2026-05-01-cloudflare-migration-design.md) and repository index describe proxy trust as the existing model; their wording is not a reason to trust client-supplied user IDs on the new public route. The [lazy-creation design](2026-07-13-lazy-chat-creation-design.md) remains relevant to side-effect-free preconnect.

The spec's direct routes, attachment shape, `session_ready` / `resume_begin` / `resume_complete` controls, stable cursor and limits are proposals for review. This PR records that design and evidence; merging the documents does not itself enable direct traffic.

The next requested design step is spec 2, after review of spec 1. Preserve the separation: spec 1 establishes safe transport; spec 2 supplies Worker-native tools and the public UI contract needed before mobile cutover. The release gate must include both.

The PR should contain exactly these two Markdown files. Keep application code, local diagnostic edits and unrelated plans out of it. Repository checks and their actual results belong in the PR verification notes; future implementation must add the new behavior-specific tests described by the spec.
