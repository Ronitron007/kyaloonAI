// Verbatim port of stages/orchestration/system_prompt.py:pick_lane.
// Pure function over chat state; no I/O.

export const LANE_SIGNAL_CUTOFF = 3;
export type Lane = 'novice' | 'narrowing' | 'search';

export interface ChatStateLike {
  category_in_focus: string | null;
  budget_min: number | null;
  budget_max: number | null;
  constraints: Record<string, unknown>;
}

export function pickLane(state: ChatStateLike): Lane {
  if (state.category_in_focus == null) return 'novice';

  const hasBudget = state.budget_min != null || state.budget_max != null;
  const constraintCount = Object.keys(state.constraints).length;
  const signals = (hasBudget ? 1 : 0) + constraintCount;

  return signals < LANE_SIGNAL_CUTOFF ? 'narrowing' : 'search';
}
