import { describe, it, expect } from 'vitest';
import { pickLane, LANE_SIGNAL_CUTOFF } from '../../src/llm/lane';

interface MinimalChatStateRecord {
  primary_goal: string | null;
  secondary_goals: string[];
  category_in_focus: string | null;
  budget_min: number | null;
  budget_max: number | null;
  constraints: Record<string, unknown>;
  asked_questions: string[];
  shown_product_ids: string[];
  pending_profile_updates: Record<string, unknown>;
  scratch_notes: string;
}

function emptyState(): MinimalChatStateRecord {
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

describe('pickLane', () => {
  it('returns novice when category_in_focus is null', () => {
    expect(pickLane(emptyState())).toBe('novice');
  });

  it('returns narrowing when category set but signals < cutoff', () => {
    const state = { ...emptyState(), category_in_focus: 'creatine' };
    expect(pickLane(state)).toBe('narrowing');
  });

  it('returns narrowing with budget alone (1 signal < 3)', () => {
    const state = { ...emptyState(), category_in_focus: 'creatine', budget_min: 1000 };
    expect(pickLane(state)).toBe('narrowing');
  });

  it('returns narrowing with budget + 1 constraint (2 signals < 3)', () => {
    const state = {
      ...emptyState(),
      category_in_focus: 'creatine',
      budget_max: 2000,
      constraints: { form: 'powder' },
    };
    expect(pickLane(state)).toBe('narrowing');
  });

  it('returns search at exactly cutoff (budget + 2 constraints = 3 signals)', () => {
    const state = {
      ...emptyState(),
      category_in_focus: 'creatine',
      budget_min: 500,
      constraints: { form: 'powder', third_party_tested: true },
    };
    expect(pickLane(state)).toBe('search');
  });

  it('returns search with 3+ constraints, no budget', () => {
    const state = {
      ...emptyState(),
      category_in_focus: 'magnesium',
      constraints: { form: 'capsule', vegetarian: true, brand_pref: 'now' },
    };
    expect(pickLane(state)).toBe('search');
  });

  it('LANE_SIGNAL_CUTOFF is 3', () => {
    expect(LANE_SIGNAL_CUTOFF).toBe(3);
  });
});
