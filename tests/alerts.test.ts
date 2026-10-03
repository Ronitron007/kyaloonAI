import { describe, expect, it } from 'vitest';
import { collectAlerts, formatAlertEmail, type AlertItem } from '../src/alerts/filter';

const T = 1754380000000;

function traceItem(overrides: Partial<TraceItem>): TraceItem {
  return {
    event: null,
    eventTimestamp: T,
    logs: [],
    exceptions: [],
    diagnosticsChannelEvents: [],
    scriptName: 'kyaloon-ai',
    entrypoint: undefined,
    scriptVersion: undefined,
    dispatchNamespace: undefined,
    scriptTags: undefined,
    outcome: 'ok',
    executionModel: 'stateless',
    truncated: false,
    cpuTime: 0,
    wallTime: 0,
    ...overrides,
  } as TraceItem;
}

describe('collectAlerts', () => {
  it('returns nothing for clean invocations', () => {
    const events = [
      traceItem({ logs: [{ timestamp: T, level: 'log', message: ['ws_close', { code: 1000 }] }] }),
      traceItem({ outcome: 'canceled' }),
    ];
    expect(collectAlerts(events)).toEqual([]);
  });

  it('captures uncaught exceptions', () => {
    const events = [
      traceItem({
        outcome: 'exception',
        exceptions: [{ timestamp: T, name: 'TypeError', message: 'x is not a function' }],
      }),
    ];
    const alerts = collectAlerts(events);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe('exception');
    expect(alerts[0]?.message).toContain('TypeError');
    expect(alerts[0]?.message).toContain('x is not a function');
  });

  it('captures console.error lines', () => {
    const events = [
      traceItem({
        logs: [{ timestamp: T, level: 'error', message: ['ws_error', { err: 'boom' }] }],
      }),
    ];
    const alerts = collectAlerts(events);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe('error_log');
    expect(alerts[0]?.message).toContain('ws_error');
    expect(alerts[0]?.message).toContain('boom');
  });

  it('captures turn_failed even at log level', () => {
    const payload = JSON.stringify({
      event: 'turn_failed',
      chat_id: 'c1',
      user_id: 'u1',
      error_code: 'llm_unavailable',
      error: 'fetch failed',
    });
    const events = [traceItem({ logs: [{ timestamp: T, level: 'log', message: [payload] }] })];
    const alerts = collectAlerts(events);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe('turn_failed');
    expect(alerts[0]?.message).toContain('llm_unavailable');
  });

  it('does not double-count a turn_failed logged via console.error', () => {
    const payload = JSON.stringify({ event: 'turn_failed', chat_id: 'c1', error: 'boom' });
    const events = [traceItem({ logs: [{ timestamp: T, level: 'error', message: [payload] }] })];
    expect(collectAlerts(events)).toHaveLength(1);
  });

  it('captures bad outcomes without exceptions', () => {
    const events = [traceItem({ outcome: 'exceededCpu' })];
    const alerts = collectAlerts(events);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe('bad_outcome');
    expect(alerts[0]?.message).toContain('exceededCpu');
  });

  it('ignores ok and canceled outcomes', () => {
    expect(collectAlerts([traceItem({ outcome: 'canceled' })])).toEqual([]);
  });
});

describe('formatAlertEmail', () => {
  const alert: AlertItem = {
    kind: 'error_log',
    scriptName: 'kyaloon-ai',
    outcome: 'ok',
    timestamp: T,
    message: 'ws_error {"err":"boom"}',
  };

  it('builds subject with script name and count', () => {
    const email = formatAlertEmail([alert, { ...alert, scriptName: 'kyaloon-ai-staging' }]);
    expect(email.subject).toContain('2 error');
    expect(email.subject).toContain('kyaloon-ai');
    expect(email.text).toContain('ws_error');
    expect(email.text).toContain('kyaloon-ai-staging');
    expect(email.html).toContain('ws_error');
  });

  it('caps the body at 20 items and says so', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ ...alert, message: `err-${i}` }));
    const email = formatAlertEmail(many);
    expect(email.text).toContain('err-19');
    expect(email.text).not.toContain('err-20');
    expect(email.text).toContain('5 more');
    expect(email.subject).toContain('25 errors');
  });
});
