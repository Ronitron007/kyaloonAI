import { isRecord } from './record';

export const COMPACT_EVERY = 12;

export interface DeviceResult {
  key: string;
  task_id: string | null;
  name: string;
  input: unknown;
  payload: unknown;
}

function word(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export function compactionBoundary(n: number, every: number): number {
  return n <= every ? 0 : Math.floor((n - 1) / every) * every;
}

function stageOf(payload: Record<string, unknown>): string | null {
  const nested = [payload['page'], payload['confirmation']].find(isRecord);
  return word(payload['stage']) ?? (nested === undefined ? null : word(nested['stage']));
}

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

export function compactionPlan(results: readonly DeviceResult[], every: number): ReadonlyMap<string, string> {
  const byTask = new Map<string | null, DeviceResult[]>();
  for (const result of results) {
    const task = byTask.get(result.task_id) ?? [];
    task.push(result);
    byTask.set(result.task_id, task);
  }
  return new Map([...byTask.values()].flatMap((task) => (
    task.slice(0, compactionBoundary(task.length, every)).map((result, i): [string, string] => [result.key, compactLine(i + 1, result)])
  )));
}
