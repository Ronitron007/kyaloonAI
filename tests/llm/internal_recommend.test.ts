import { describe, it, expect } from 'vitest';
import { AILMENTS, SUPPLEMENTS, UTILITY_ARRAY } from '../../src/internal_tools/recommend_data';

describe('recommend_data verbatim port', () => {
  it('AILMENTS has 47 entries', () => {
    expect(AILMENTS).toHaveLength(47);
  });

  it('SUPPLEMENTS has 19 entries', () => {
    expect(SUPPLEMENTS).toHaveLength(19);
  });

  it('UTILITY_ARRAY is 19 rows x 47 cols', () => {
    expect(UTILITY_ARRAY).toHaveLength(19);
    for (const row of UTILITY_ARRAY) {
      expect(row).toHaveLength(47);
    }
  });

  it('all utility values are integers in [1,10]', () => {
    for (const row of UTILITY_ARRAY) {
      for (const value of row) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(1);
        expect(value).toBeLessThanOrEqual(10);
      }
    }
  });

  it('representative ailment + supplement strings normalized', () => {
    expect(AILMENTS).toContain('weakness');
    expect(AILMENTS).toContain('tiredness');
    expect(SUPPLEMENTS).toContain('magnesium');
    expect(SUPPLEMENTS).toContain('creatine');
  });
});
