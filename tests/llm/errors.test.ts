import { describe, it, expect } from 'vitest';
import { classifyLLMError } from '../../src/llm/errors';

describe('classifyLLMError', () => {
  it('matches "timed out" as llm_timeout', () => {
    expect(classifyLLMError(new Error('request timed out'))).toBe('llm_timeout');
  });

  it('matches "timeout" as llm_timeout', () => {
    expect(classifyLLMError(new Error('Timeout: no response'))).toBe('llm_timeout');
  });

  it('matches "deadline" as llm_timeout', () => {
    expect(classifyLLMError(new Error('deadline exceeded'))).toBe('llm_timeout');
  });

  it('matches "fetch" as llm_unavailable', () => {
    expect(classifyLLMError(new Error('fetch failed'))).toBe('llm_unavailable');
  });

  it('matches "ECONNRESET" as llm_unavailable', () => {
    expect(classifyLLMError(new Error('socket hang up: ECONNRESET'))).toBe('llm_unavailable');
  });

  it('matches "503" as llm_unavailable', () => {
    expect(classifyLLMError(new Error('upstream returned 503'))).toBe('llm_unavailable');
  });

  it('matches "network" as llm_unavailable', () => {
    expect(classifyLLMError(new Error('network error'))).toBe('llm_unavailable');
  });

  it('falls back to internal_error for unknown', () => {
    expect(classifyLLMError(new Error('something else'))).toBe('internal_error');
  });

  it('handles non-Error throws (string)', () => {
    expect(classifyLLMError('plain string error')).toBe('internal_error');
  });

  it('handles non-Error throws (object)', () => {
    expect(classifyLLMError({ random: 'shape' })).toBe('internal_error');
  });
});
