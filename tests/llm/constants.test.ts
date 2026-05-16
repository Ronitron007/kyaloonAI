import { describe, it, expect } from 'vitest';
import {
  KYALOON_CATEGORIES, PRODUCT_SORT_KEYS,
  ACTIVITY_LEVELS, GENDERS, DIETARY_PREFERENCES,
} from '../../src/llm/constants';

describe('constants port', () => {
  it('KYALOON_CATEGORIES matches the RealDose proxy category slugs', () => {
    expect(KYALOON_CATEGORIES).toEqual([
      'ashwagandha','collagen','creatine','magnesium','melatonin','omega-3',
      'prebiotics','prebiotics+probiotics','shilajit','vitamin-b-complex','vitamin-d3-k2','whey-protein','yeast-protein',
    ]);
  });

  it('PRODUCT_SORT_KEYS matches the RealDose proxy sort keys', () => {
    expect(PRODUCT_SORT_KEYS).toEqual(['score','value','price_asc','price_desc']);
  });

  it('ACTIVITY_LEVELS matches Lambda', () => {
    expect(ACTIVITY_LEVELS).toEqual(['sedentary','light','moderate','heavy','athlete']);
  });

  it('GENDERS matches Lambda', () => {
    expect(GENDERS).toEqual(['male','female','other','prefer_not_to_say']);
  });

  it('DIETARY_PREFERENCES matches Lambda', () => {
    expect(DIETARY_PREFERENCES).toEqual(['vegetarian','vegan','eggetarian','jain']);
  });
});
