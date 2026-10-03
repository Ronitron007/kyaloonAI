# Prod error email alerts — design

Date: 2026-08-05. Status: approved (Rohan, via Q&A in session).

## Problem

Prod errors are invisible. The tool loop catches LLM failures and emits a
`turn_failed` log plus a WS `error` frame, but nobody reads the logs. The chat
was broken for days with no alert.

## Decisions (user-approved)

- Architecture: **Tail Worker** attached to the producer via `tail_consumers`.
  Account is on Workers Paid.
- Email provider: **Resend** REST API (`https://api.resend.com/emails`).
  The account has no Cloudflare zone, so native Email Sending is not available.
- Recipient: `support@kyaloon.com`. Sender: `onboarding@resend.dev` (Resend
  keyless-domain default; only delivers to the Resend account owner address, so
  the Resend account must be created with `support@kyaloon.com`).

## Components

1. **`src/alerts/filter.ts`** — pure functions.
   - `collectAlerts(events: TraceItem[]): AlertItem[]` — one AlertItem per:
     uncaught exception; `console.error` log line; any log line whose message
     contains `"event":"turn_failed"`; bad invocation outcome (not `ok`, not
     `canceled` — `canceled` is normal WS disconnect noise).
   - `formatAlertEmail(alerts, opts)` → `{subject, text, html}`. Caps at 20
     items per email.
2. **`src/alerts/index.ts`** — the Tail Worker.
   - `tail(events, env, ctx)`: collect → if empty, return. Cooldown check on
     KV (`KV_ALERT_STATE`, key `cooldown`, TTL `COOLDOWN_SECONDS`, default
     900 s). If cooling down, log suppression and return. Else send via Resend
     and set the cooldown key. All async work under `ctx.waitUntil`.
   - `fetch`: `POST /test` sends a test email when header `x-test-key` equals
     `RESEND_API_KEY` (lets Rohan verify end-to-end with one curl). Everything
     else 404.
3. **`wrangler.alerts.jsonc`** — separate config, worker `kyaloon-ai-alerts`.
   One instance consumes tails from both staging and production; the email
   subject carries the script name to tell them apart.
4. **Producer changes** (`wrangler.jsonc`): `tail_consumers: [{service:
   "kyaloon-ai-alerts"}]` on staging + production envs.
5. **Producer log fix** (`src/llm/tool_loop.ts`): `turn_failed` moves from
   `console.log` to `console.error` — it is an error. The filter also matches
   on content as a belt-and-braces.

## Throttle math

Resend free tier = 100 emails/day. Cooldown 900 s ⇒ max 96 emails/day.
Suppressed windows are visible in the alerts worker's own Workers Logs.

## Secrets / manual steps

- `RESEND_API_KEY` — secret on `kyaloon-ai-alerts`. Rohan creates the Resend
  account (as support@kyaloon.com) and runs
  `npx wrangler secret put RESEND_API_KEY -c wrangler.alerts.jsonc`.
- Until the secret exists, the tail worker runs and logs a send failure;
  nothing breaks.

## Out of scope

- Alert search/dashboards (spec §11 covers Workers Logs).
- Diagnosing the current chat breakage (separate task).
- Aggregation by error signature; single global cooldown is enough for now.
