import { describe, it, expect } from 'vitest';
import { applyChatStateUpdate, type ChatStateRecord } from '../../src/internal_tools/chat_state';

function emptyState(): ChatStateRecord {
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

describe('applyChatStateUpdate', () => {
  it('skips unknown keys', () => {
    const out = applyChatStateUpdate(emptyState(), { not_a_field: 'x' });
    expect('not_a_field' in out).toBe(false);
  });

  it('replaces scalar with scalar', () => {
    const out = applyChatStateUpdate(emptyState(), { primary_goal: 'energy' });
    expect(out.primary_goal).toBe('energy');
  });

  it('replaces null scalar with new value', () => {
    const state = { ...emptyState(), category_in_focus: null };
    const out = applyChatStateUpdate(state, { category_in_focus: 'creatine' });
    expect(out.category_in_focus).toBe('creatine');
  });

  it('list move-to-end: re-appearing item goes to the end', () => {
    const state = { ...emptyState(), asked_questions: ['a', 'b', 'c'] };
    const out = applyChatStateUpdate(state, { asked_questions: ['a', 'd'] });
    expect(out.asked_questions).toEqual(['b', 'c', 'a', 'd']);
  });

  it('list cap at 20 most recent', () => {
    const state = {
      ...emptyState(),
      asked_questions: Array.from({ length: 18 }, (_, i) => `q${i}`),
    };
    const out = applyChatStateUpdate(state, {
      asked_questions: ['n1', 'n2', 'n3', 'n4', 'n5'],
    });

    expect(out.asked_questions).toHaveLength(20);
    expect(out.asked_questions[19]).toBe('n5');
    expect(out.asked_questions[0]).toBe('q3');
  });

  it('dict shallow-merge: top-level keys replace, untouched keys remain', () => {
    const state = { ...emptyState(), constraints: { form: 'powder', budget: 1000 } };
    const out = applyChatStateUpdate(state, { constraints: { form: 'tablet' } });
    expect(out.constraints).toEqual({ form: 'tablet', budget: 1000 });
  });

  it('dict shallow-merge: new key adds, existing keys remain', () => {
    const state = { ...emptyState(), constraints: { form: 'powder' } };
    const out = applyChatStateUpdate(state, { constraints: { vegetarian: true } });
    expect(out.constraints).toEqual({ form: 'powder', vegetarian: true });
  });

  it('type mismatch (list current + scalar value) replaces with scalar', () => {
    const state = { ...emptyState(), asked_questions: ['a'] };
    const out = applyChatStateUpdate(state, { asked_questions: 'oops' });
    expect(out.asked_questions).toBe('oops');
  });

  it('does not mutate input', () => {
    const state = { ...emptyState(), primary_goal: 'old' };
    const out = applyChatStateUpdate(state, { primary_goal: 'new' });
    expect(state.primary_goal).toBe('old');
    expect(out.primary_goal).toBe('new');
  });
});
