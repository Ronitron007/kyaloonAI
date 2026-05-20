// Source-of-truth for tool-spec enums.
// Category slugs come from src/llm/categories.gen.ts (generated from Supabase).
// All other consts here are hand-edited; keep alphabetically + insertion-ordered to match the original Python port.

export {
    CATEGORY_SLUGS as KYALOON_CATEGORIES,
    CATEGORIES,
    type Category,
    type KyaloonCategory,
} from './categories.gen';

export const PRODUCT_SORT_KEYS = ['score', 'value', 'price_asc', 'price_desc'] as const;
export type ProductSortKey = typeof PRODUCT_SORT_KEYS[number];

export const ACTIVITY_LEVELS = ['sedentary', 'light', 'moderate', 'heavy', 'athlete'] as const;
export type ActivityLevel = typeof ACTIVITY_LEVELS[number];

export const GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'] as const;
export type Gender = typeof GENDERS[number];

export const DIETARY_PREFERENCES = ['vegetarian', 'vegan', 'eggetarian', 'jain'] as const;
export type DietaryPreference = typeof DIETARY_PREFERENCES[number];
