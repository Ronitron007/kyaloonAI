// Heuristic classifier for env.AI.run failures.
// Plan 3 ships a simple regex-based classifier; Plan 4 can refine with production traces.

import type { ErrorCode } from '../wire/frames';

export type LLMErrorCode = Extract<ErrorCode, 'llm_unavailable' | 'llm_timeout' | 'internal_error'>;

export function classifyLLMError(err: unknown): LLMErrorCode {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';

  if (/timeout|timed out|deadline/i.test(msg)) return 'llm_timeout';
  if (/fetch|network|ECONNRESET|EPIPE|503|502|504|gateway/i.test(msg)) return 'llm_unavailable';

  return 'internal_error';
}
