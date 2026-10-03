// Pure filtering/formatting for the alerts Tail Worker. No bindings here so
// the logic stays unit-testable.

export interface AlertItem {
  kind: 'exception' | 'error_log' | 'turn_failed' | 'bad_outcome';
  scriptName: string;
  outcome: string;
  timestamp: number;
  message: string;
}

const MAX_ITEMS_PER_EMAIL = 20;
const MAX_MESSAGE_CHARS = 2000;

// `canceled` fires on ordinary client disconnects (WS teardown) — not an error.
const BENIGN_OUTCOMES = new Set(['ok', 'canceled']);

function stringifyLogArgs(message: unknown): string {
  const args: unknown[] = Array.isArray(message) ? message : [message];
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ')
    .slice(0, MAX_MESSAGE_CHARS);
}

export function collectAlerts(events: readonly TraceItem[]): AlertItem[] {
  const alerts: AlertItem[] = [];

  for (const item of events) {
    const scriptName = item.scriptName ?? 'unknown-script';
    const outcome = item.outcome;
    const fallbackTs = item.eventTimestamp ?? 0;

    for (const exception of item.exceptions) {
      alerts.push({
        kind: 'exception',
        scriptName,
        outcome,
        timestamp: exception.timestamp,
        message: `${exception.name}: ${stringifyLogArgs(exception.message)}`,
      });
    }

    for (const log of item.logs) {
      const text = stringifyLogArgs(log.message);
      const isTurnFailed = text.includes('"event":"turn_failed"');
      if (log.level === 'error') {
        alerts.push({
          kind: isTurnFailed ? 'turn_failed' : 'error_log',
          scriptName,
          outcome,
          timestamp: log.timestamp,
          message: text,
        });
      } else if (isTurnFailed) {
        alerts.push({
          kind: 'turn_failed',
          scriptName,
          outcome,
          timestamp: log.timestamp,
          message: text,
        });
      }
    }

    if (!BENIGN_OUTCOMES.has(outcome) && item.exceptions.length === 0) {
      alerts.push({
        kind: 'bad_outcome',
        scriptName,
        outcome,
        timestamp: fallbackTs,
        message: `invocation outcome: ${outcome}`,
      });
    }
  }

  return alerts;
}

export interface AlertEmail {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function formatItem(alert: AlertItem): string {
  const when = alert.timestamp > 0 ? new Date(alert.timestamp).toISOString() : 'unknown-time';
  return [
    `[${when}] ${alert.scriptName} (${alert.kind}, outcome=${alert.outcome})`,
    alert.message,
  ].join('\n');
}

export function formatAlertEmail(alerts: readonly AlertItem[]): AlertEmail {
  const scripts = [...new Set(alerts.map((a) => a.scriptName))].join(', ');
  const noun = alerts.length === 1 ? 'error' : 'errors';
  const subject = `[${scripts}] ${alerts.length} ${noun} in the LLM chat worker`;

  const shown = alerts.slice(0, MAX_ITEMS_PER_EMAIL);
  const hidden = alerts.length - shown.length;
  const sections = shown.map(formatItem);
  if (hidden > 0) sections.push(`…and ${hidden} more in this batch (see Workers Logs).`);
  sections.push(
    'Alert emails have a cooldown window. Check Workers Logs for the full picture.',
  );

  const text = sections.join('\n\n');
  const html = `<pre style="font-family:monospace;white-space:pre-wrap">${escapeHtml(text)}</pre>`;
  return { subject, text, html };
}
