// kyaloon-ai-alerts — Tail Worker. Receives execution traces from the
// kyaloon-ai producer (staging + production), filters error signals, and
// emails support via Resend. Deployed from wrangler.alerts.jsonc.

import { collectAlerts, formatAlertEmail } from './filter';

export interface AlertsEnv {
  KV_ALERT_STATE: KVNamespace;
  RESEND_API_KEY: string;
  ALERT_TO: string;
  ALERT_FROM: string;
  COOLDOWN_SECONDS: string;
}

const COOLDOWN_KEY = 'cooldown';
const DEFAULT_COOLDOWN_SECONDS = 900;

function cooldownSeconds(env: AlertsEnv): number {
  const parsed = Number.parseInt(env.COOLDOWN_SECONDS, 10);
  return Number.isFinite(parsed) && parsed > 60 ? parsed : DEFAULT_COOLDOWN_SECONDS;
}

async function sendEmail(
  env: AlertsEnv,
  email: { subject: string; text: string; html: string },
): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.ALERT_FROM,
      to: [env.ALERT_TO],
      subject: email.subject,
      text: email.text,
      html: email.html,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`resend send failed: ${response.status} ${body.slice(0, 500)}`);
  }
}

async function processEvents(events: readonly TraceItem[], env: AlertsEnv): Promise<void> {
  const alerts = collectAlerts(events);
  if (alerts.length === 0) return;

  const coolingDown = (await env.KV_ALERT_STATE.get(COOLDOWN_KEY)) !== null;
  if (coolingDown) {
    console.log(
      JSON.stringify({ event: 'alerts_suppressed', count: alerts.length, reason: 'cooldown' }),
    );
    return;
  }

  if (!env.RESEND_API_KEY) {
    console.error(
      JSON.stringify({ event: 'alerts_send_failed', reason: 'RESEND_API_KEY secret not set' }),
    );
    return;
  }

  // Set the cooldown before the send: a burst of tail invocations otherwise
  // races the KV read and sends one email each.
  await env.KV_ALERT_STATE.put(COOLDOWN_KEY, '1', { expirationTtl: cooldownSeconds(env) });
  await sendEmail(env, formatAlertEmail(alerts));
  console.log(JSON.stringify({ event: 'alerts_sent', count: alerts.length }));
}

const worker = {
  async tail(events, env, ctx): Promise<void> {
    ctx.waitUntil(
      processEvents(events, env).catch((err: unknown) => {
        console.error(
          JSON.stringify({
            event: 'alerts_send_failed',
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
  },

  // POST /test with header `x-test-key: <RESEND_API_KEY>` sends a test email —
  // lets us verify the Resend path end-to-end with one curl.
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/test') {
      if (!env.RESEND_API_KEY || request.headers.get('x-test-key') !== env.RESEND_API_KEY) {
        return new Response('forbidden', { status: 403 });
      }
      try {
        await sendEmail(env, {
          subject: '[kyaloon-ai-alerts] test alert',
          text: 'Test alert from kyaloon-ai-alerts. The email path works.',
          html: '<pre>Test alert from kyaloon-ai-alerts. The email path works.</pre>',
        });
        return new Response('sent\n');
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'send failed', { status: 502 });
      }
    }
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<AlertsEnv>;

export default worker;
