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
    { slug: 'glycine', display_name: 'Glycine', is_combo: false, parent_slugs: [] },
    { slug: 'inositol', display_name: 'Inositol', is_combo: false, parent_slugs: [] },
    { slug: 'l-theanine', display_name: 'L-Theanine', is_combo: false, parent_slugs: [] },
    { slug: 'magnesium', display_name: 'Magnesium', is_combo: false, parent_slugs: [] },
    { slug: 'melatonin', display_name: 'Melatonin', is_combo: false, parent_slugs: [] },
    { slug: 'omega-3', display_name: 'Omega 3', is_combo: false, parent_slugs: [] },
    { slug: 'prebiotics', display_name: 'Prebiotics', is_combo: false, parent_slugs: [] },
    { slug: 'probiotics', display_name: 'Probiotics', is_combo: false, parent_slugs: [] },
    { slug: 'shilajit', display_name: 'Shilajit', is_combo: false, parent_slugs: [] },
    { slug: 'uncategorized', display_name: 'Uncategorized', is_combo: false, parent_slugs: [] },
    { slug: 'vitamin-b-complex', display_name: 'Vitamin B Complex', is_combo: false, parent_slugs: [] },
    { slug: 'vitamin-d3', display_name: 'Vitamin D3', is_combo: false, parent_slugs: [] },
    { slug: 'whey-protein', display_name: 'Whey Protein', is_combo: false, parent_slugs: [] },
    { slug: 'yeast-protein', display_name: 'Yeast Protein', is_combo: false, parent_slugs: [] },
    { slug: 'ashwagandha+magnesium', display_name: 'Ashwagandha Magnesium', is_combo: true, parent_slugs: ['ashwagandha', 'magnesium'] },
    { slug: 'creatine+whey-protein', display_name: 'Whey Protein + Creatine Blends', is_combo: true, parent_slugs: ['creatine', 'whey-protein'] },
    { slug: 'l-theanine+vitamin-b-complex', display_name: 'L-Theanine + Vitamin B Complex', is_combo: true, parent_slugs: ['l-theanine', 'vitamin-b-complex'] },
    { slug: 'prebiotics+probiotics', display_name: 'Prebiotic + Probiotic (Synbiotic) Blends', is_combo: true, parent_slugs: ['prebiotics', 'probiotics'] },
] as const;

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
