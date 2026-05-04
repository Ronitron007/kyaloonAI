import { describe, it, expect } from 'vitest';
import { classifyConfirmation } from '../../src/llm/confirmation';

describe('classifyConfirmation', () => {
  it('classifies "yes" as affirm', () => {
    expect(classifyConfirmation('yes')).toBe('affirm');
  });

  it('classifies "yep, that is right" as affirm', () => {
    expect(classifyConfirmation('yep, that is right')).toBe('affirm');
  });

  it('classifies "Yeah." as affirm (capitalization + punctuation)', () => {
    expect(classifyConfirmation('Yeah.')).toBe('affirm');
  });

  it('classifies "no" as negate', () => {
    expect(classifyConfirmation('no')).toBe('negate');
  });

  it('classifies "Nope!" as negate', () => {
    expect(classifyConfirmation('Nope!')).toBe('negate');
  });

  it('returns null for non-affirm/negate text', () => {
    expect(classifyConfirmation('I want creatine please')).toBe(null);
  });

  it('returns null for empty string', () => {
    expect(classifyConfirmation('')).toBe(null);
  });

  it('returns null for whitespace only', () => {
    expect(classifyConfirmation('   ')).toBe(null);
  });

  it('only checks the first word (not "yes" buried mid-sentence)', () => {
    expect(classifyConfirmation('I think yes maybe')).toBe(null);
  });

  it('supports the full Lambda affirm token set', () => {
    for (const token of ['yes', 'yep', 'yeah', 'correct', 'right', 'confirm', 'true', 'ok', 'okay']) {
      expect(classifyConfirmation(token)).toBe('affirm');
    }
  });

  it('supports the full Lambda negate token set', () => {
    for (const token of ['no', 'nope', 'wrong', 'incorrect', 'false', 'not']) {
      expect(classifyConfirmation(token)).toBe('negate');
    }
  });
});
