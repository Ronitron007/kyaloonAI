import { describe, it, expect } from 'vitest';
import { AILMENTS, SUPPLEMENTS, UTILITY_ARRAY } from '../../src/internal_tools/recommend_data';
import { finalRecs } from '../../src/internal_tools/recommend';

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

describe('finalRecs matrix algorithm', () => {
  it('returns 3 supplement names + a numeric score', () => {
    const [supplements, score] = finalRecs(['weakness', 'tiredness'], {});

    expect(supplements).toHaveLength(3);
    for (const supplement of supplements) {
      expect(typeof supplement).toBe('string');
    }
    expect(typeof score).toBe('number');
    expect(score).toBeGreaterThan(0);
  });

  it('uses supplement_score_offsets to bias selection', () => {
    const [supplements] = finalRecs(['weakness'], { creatine: 100 });
    expect(supplements).toContain('creatine');
  });

  it('handles unknown ailments by ignoring them', () => {
    const [supplements, score] = finalRecs(['asdfasdf'], {});

    expect(supplements).toHaveLength(3);
    expect(score).toBeGreaterThanOrEqual(0);
  });

  it('handles empty ailments list', () => {
    const [supplements, score] = finalRecs([], {});

    expect(supplements).toHaveLength(3);
    expect(typeof score).toBe('number');
  });
});

describe('recommend RAG stubs', () => {
  it('scoreSupplementsWithRag returns empty dict', async () => {
    const { scoreSupplementsWithRag } = await import('../../src/internal_tools/recommend');
    const offsets = await scoreSupplementsWithRag('any goals', ['weakness'], {
      env: {} as Env,
      ai_metadata: {},
    });

    expect(offsets).toEqual({});
  });

  it('buildSupplementJustifications returns empty strings per supplement', async () => {
    const { buildSupplementJustifications } = await import('../../src/internal_tools/recommend');
    const out = await buildSupplementJustifications('goals', ['creatine', 'magnesium', 'collagen'], {
      env: {} as Env,
      ai_metadata: {},
    });

    expect(out).toEqual({ creatine: '', magnesium: '', collagen: '' });
  });
});
