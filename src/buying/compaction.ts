// Node 14 Q6: older device results reach the model as one line each. The block boundary is fixed,
// so each result keeps one form between boundaries and the prompt prefix stays byte-stable.
export const COMPACT_EVERY = 12;

/** One device result of the history, in ledger order. `key` is the caller's handle for the result. */
export interface DeviceResult {
  key: string;
  name: string;
  input: unknown;
  payload: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function word(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Results with an ordinal at or below the boundary become lines. The newest result never does. */
export function compactionBoundary(n: number, every: number): number {
  return n <= every ? 0 : Math.floor((n - 1) / every) * every;
}

function stageOf(payload: Record<string, unknown>): string | null {
  const nested = [payload['page'], payload['confirmation']].find(isRecord);
  return word(payload['stage']) ?? (nested === undefined ? null : word(nested['stage']));
}

/** Only enum fields and the model's own status line. No detail, no ref_hint, no page text. */
function actionParts(results: unknown): string[] {
  if (!Array.isArray(results)) return [];
  return results.filter(isRecord).map((r) => {
    const reason = word(r['reason']);
    return `${String(r['index'])} ${String(r['type'])} ${String(r['status'])}${reason === null ? '' : ` reason=${reason}`}`;
  });
}

function compactLine(ordinal: number, result: DeviceResult): string {
  const input = isRecord(result.input) ? result.input : {};
  const payload = isRecord(result.payload) ? result.payload : {};
  const status = word(input['status_line']) ?? word(input['summary_line']);
  const stage = stageOf(payload);
  const parts: string[] = [];
  const cause = payload['source'] === 'server' ? word(payload['cause']) : null;
  if (cause !== null) parts.push(`cause=${cause}`);
  const rejected = isRecord(payload['rejected']) ? word(payload['rejected']['reason']) : null;
  if (rejected !== null) parts.push(`rejected=${rejected}`);
  for (const field of ['decision', 'outcome'] as const) {
    const value = word(payload[field]);
    if (value !== null) parts.push(`${field}=${value}`);
  }
  parts.push(...actionParts(payload['results']));
  const head = [`[step ${ordinal}]`, ...(stage === null ? [] : [`stage=${stage}`]), ...(status === null ? [] : [JSON.stringify(status)])].join(' ');
  return [head, ...parts].join(' | ');
}

/** The compacted line of each result at or below the boundary, by key. A result with no entry stays in full. */
export function compactionPlan(results: readonly DeviceResult[], every: number): ReadonlyMap<string, string> {
  const boundary = compactionBoundary(results.length, every);
  return new Map(results.slice(0, boundary).map((result, i) => [result.key, compactLine(i + 1, result)]));
}
