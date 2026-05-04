// Verbatim port of lambda_function.py:_classify_user_confirmation.
// First-word match against fixed token sets. Used by maybePromotePending in a later task.

const AFFIRM_TOKENS = new Set([
  'yes',
  'yep',
  'yeah',
  'correct',
  'right',
  'confirm',
  'true',
  'ok',
  'okay',
]);

const NEGATE_TOKENS = new Set([
  'no',
  'nope',
  'wrong',
  'incorrect',
  'false',
  'not',
]);

export type Confirmation = 'affirm' | 'negate' | null;

export function classifyConfirmation(text: string): Confirmation {
  const lowered = text.trim().toLowerCase();
  if (lowered.length === 0) return null;

  const firstWordRaw = lowered.split(/\s+/)[0];
  if (firstWordRaw === undefined) return null;

  const firstWord = firstWordRaw.replace(/[.!,?]+$/, '');
  if (AFFIRM_TOKENS.has(firstWord)) return 'affirm';
  if (NEGATE_TOKENS.has(firstWord)) return 'negate';

  return null;
}
