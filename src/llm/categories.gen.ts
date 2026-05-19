// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase `categories` table.

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export const CATEGORIES: readonly Category[] = [
    { slug: 'ashwagandha', display_name: 'Ashwagandha', is_combo: false, parent_slugs: [] },
    { slug: 'collagen', display_name: 'Collagen', is_combo: false, parent_slugs: [] },
    { slug: 'creatine', display_name: 'Creatine', is_combo: false, parent_slugs: [] },
    { slug: 'magnesium', display_name: 'Magnesium', is_combo: false, parent_slugs: [] },
    { slug: 'melatonin', display_name: 'Melatonin', is_combo: false, parent_slugs: [] },
    { slug: 'omega-3', display_name: 'Omega 3', is_combo: false, parent_slugs: [] },
    { slug: 'prebiotics', display_name: 'Prebiotics', is_combo: false, parent_slugs: [] },
    { slug: 'probiotics', display_name: 'Probiotics', is_combo: false, parent_slugs: [] },
    { slug: 'shilajit', display_name: 'Shilajit', is_combo: false, parent_slugs: [] },
    { slug: 'vitamin-b-complex', display_name: 'Vitamin B Complex', is_combo: false, parent_slugs: [] },
    { slug: 'whey-protein', display_name: 'Whey Protein', is_combo: false, parent_slugs: [] },
    { slug: 'yeast-protein', display_name: 'Yeast Protein', is_combo: false, parent_slugs: [] },
    { slug: 'prebiotics+probiotics', display_name: 'Prebiotics + Probiotics', is_combo: true, parent_slugs: ['prebiotics', 'probiotics'] },
] as const;

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
