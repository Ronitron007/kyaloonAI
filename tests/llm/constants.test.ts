import { describe, it, expect } from 'vitest';
import {
  KYALOON_CATEGORIES, SUPPLEMENT_FORMS, PRODUCT_SORT_KEYS,
  ACTIVITY_LEVELS, GENDERS, DIETARY_PREFERENCES,
} from '../../src/llm/constants';

describe('constants port', () => {
  it('KYALOON_CATEGORIES matches Lambda', () => {
    expect(KYALOON_CATEGORIES).toEqual([
      'ashwagandha','collagen','creatine','magnesium','melatonin','omega-3',
      'prebiotics','probiotics','shilajit','vitamin-b-complex','whey-protein','yeast-protein',
    ]);
  });

  it('SUPPLEMENT_FORMS matches Lambda', () => {
    expect(SUPPLEMENT_FORMS).toEqual(['powder','capsule','tablet','gummy','liquid']);
  });

  it('PRODUCT_SORT_KEYS matches Lambda', () => {
    expect(PRODUCT_SORT_KEYS).toEqual(['price_asc','price_desc','score_desc','popularity','newest']);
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
