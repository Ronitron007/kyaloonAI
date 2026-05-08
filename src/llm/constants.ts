// Verbatim port of utils/constants.py (Lambda).
// Source-of-truth for tool-spec enums. Keep alphabetically + insertion-ordered to match Python.

export const KYALOON_CATEGORIES = [
  'ashwagandha', 'collagen', 'creatine', 'magnesium', 'melatonin', 'omega-3',
  'prebiotics', 'probiotics', 'shilajit', 'vitamin-b-complex', 'whey-protein', 'yeast-protein',
] as const;
export type KyaloonCategory = typeof KYALOON_CATEGORIES[number];

export const SUPPLEMENT_FORMS = ['powder', 'capsule', 'tablet', 'gummy', 'liquid'] as const;
export type SupplementForm = typeof SUPPLEMENT_FORMS[number];

export const PRODUCT_SORT_KEYS = ['price_asc', 'price_desc', 'score_desc', 'popularity', 'newest'] as const;
export type ProductSortKey = typeof PRODUCT_SORT_KEYS[number];

export const ACTIVITY_LEVELS = ['sedentary', 'light', 'moderate', 'heavy', 'athlete'] as const;
export type ActivityLevel = typeof ACTIVITY_LEVELS[number];

export const GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'] as const;
export type Gender = typeof GENDERS[number];

export const DIETARY_PREFERENCES = ['vegetarian', 'vegan', 'eggetarian', 'jain'] as const;
export type DietaryPreference = typeof DIETARY_PREFERENCES[number];
