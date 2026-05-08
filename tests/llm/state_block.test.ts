import { describe, it, expect } from 'vitest';
import { buildStateBlock, CHAT_STATE_FIELDS, PROFILE_FIELDS } from '../../src/llm/state_block';

function emptyChat(): Record<string, unknown> {
  return {
    primary_goal: null,
    secondary_goals: [],
    category_in_focus: null,
    budget_min: null,
    budget_max: null,
    constraints: {},
    asked_questions: [],
    shown_product_ids: [],
    pending_profile_updates: {},
    scratch_notes: '',
  };
}

function emptyProfile(): Record<string, unknown> {
  return {
    age: null,
    gender: null,
    height_cm: null,
    weight_kg: null,
    dietary_preferences: [],
    allergies: [],
    activity_level: null,
    health_conditions: [],
    medications: [],
    ailments: [],
    currently_taking: [],
    ever_tried: [],
    preferred_forms: [],
    long_term_goals: [],
    typical_budget_min: null,
    typical_budget_max: null,
    preferred_brands: [],
    avoided_brands: [],
    last_updated_at: null,
    last_updated_by: null,
  };
}

describe('buildStateBlock', () => {
  it('emits <state>...</state> wrapper with active_lane', () => {
    const out = buildStateBlock(emptyChat(), emptyProfile(), 'novice');
    expect(out.startsWith('<state>')).toBe(true);
    expect(out.endsWith('</state>')).toBe(true);
    expect(out).toMatch(/active_lane: novice/);
  });

  it('includes pretty-printed JSON with chat + profile keys', () => {
    const out = buildStateBlock(emptyChat(), emptyProfile(), 'narrowing');
    expect(out).toMatch(/"chat":/);
    expect(out).toMatch(/"profile":/);
    expect(out).toMatch(/\n  "chat":/);
  });

  it('includes user-supplied chat fields', () => {
    const chat = { ...emptyChat(), primary_goal: 'energy', category_in_focus: 'creatine' };
    const out = buildStateBlock(chat, emptyProfile(), 'narrowing');
    expect(out).toMatch(/"primary_goal": "energy"/);
    expect(out).toMatch(/"category_in_focus": "creatine"/);
  });

  it('includes user-supplied profile fields', () => {
    const profile = { ...emptyProfile(), age: 28, gender: 'male' };
    const out = buildStateBlock(emptyChat(), profile, 'novice');
    expect(out).toMatch(/"age": 28/);
    expect(out).toMatch(/"gender": "male"/);
  });

  it('does not leak DO/DynamoDB meta fields not in whitelist', () => {
    const chat = { ...emptyChat(), user_id: 'u1', chat_id: 'c1', version_lock: 7 };
    const out = buildStateBlock(chat, emptyProfile(), 'novice');
    expect(out).not.toMatch(/"version_lock"/);
    expect(out).not.toMatch(/"user_id"/);
    expect(out).not.toMatch(/"chat_id"/);
  });

  it('CHAT_STATE_FIELDS contains the 10 documented chat slots', () => {
    expect(CHAT_STATE_FIELDS).toEqual(new Set([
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
    ]));
  });

  it('PROFILE_FIELDS contains the documented profile keys', () => {
    expect(PROFILE_FIELDS.has('age')).toBe(true);
    expect(PROFILE_FIELDS.has('dietary_preferences')).toBe(true);
    expect(PROFILE_FIELDS.has('last_updated_at')).toBe(true);
    expect(PROFILE_FIELDS.has('user_id')).toBe(false);
  });
});
