// Verbatim port of stages/orchestration/system_prompt.py:build_state_block.
// Pure function. Output is the trailing <state>...</state> block injected by toOpenAI.

import type { Lane } from './lane';

export const CHAT_STATE_FIELDS: ReadonlySet<string> = new Set([
  'primary_goal',
  'secondary_goals',
  'category_in_focus',
  'budget_min',
  'budget_max',
  'constraints',
  'asked_questions',
  'shown_product_ids',
  'pending_profile_updates',
  'scratch_notes',
]);

export const PROFILE_FIELDS: ReadonlySet<string> = new Set([
  'age',
  'gender',
  'height_cm',
  'weight_kg',
  'dietary_preferences',
  'allergies',
  'activity_level',
  'health_conditions',
  'medications',
  'ailments',
  'currently_taking',
  'ever_tried',
  'preferred_forms',
  'long_term_goals',
  'typical_budget_min',
  'typical_budget_max',
  'preferred_brands',
  'avoided_brands',
  'last_updated_at',
  'last_updated_by',
]);

function pickFields(
  obj: Record<string, unknown>,
  allow: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (allow.has(key)) out[key] = obj[key];
  }
  return out;
}

export function buildStateBlock(
  chat: Record<string, unknown>,
  profile: Record<string, unknown>,
  lane: Lane,
): string {
  const body = JSON.stringify(
    {
      chat: pickFields(chat, CHAT_STATE_FIELDS),
      profile: pickFields(profile, PROFILE_FIELDS),
    },
    null,
    2,
  );

  return `<state>\n${body}\nactive_lane: ${lane}\n</state>`;
}
