import { describe, it, expect } from 'vitest';
import { transformCategories, renderCategoriesFile, type RawCategory, type Category } from '../../scripts/gen-categories';

describe('transformCategories', () => {
    it('returns empty array for empty input', () => {
        expect(transformCategories([])).toEqual([]);
    });

    it('emits singles before combos, each alphabetized by slug', () => {
        const raw: RawCategory[] = [
            { id: 'u-b', slug: 'b', name: 'B', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'A+B raw', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'A + B' },
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: [], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.map(c => c.slug)).toEqual(['a', 'b', 'a+b']);
    });

    it('uses combo_display_name for combos, name for singles', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'Alpha', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'raw name ignored', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'Alpha + Beta' },
            { id: 'u-b', slug: 'b', name: 'Beta', is_combo: false, parent_category_ids: [], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a')!.display_name).toBe('Alpha');
        expect(out.find(c => c.slug === 'a+b')!.display_name).toBe('Alpha + Beta');
    });

    it('falls back to name when combo_display_name is null', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'Alpha', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-b', slug: 'b', name: 'Beta', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'Fallback Name', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a+b')!.display_name).toBe('Fallback Name');
    });

    it('resolves parent_category_ids UUIDs to slugs', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-b', slug: 'b', name: 'B', is_combo: false, parent_category_ids: [], combo_display_name: null },
            { id: 'u-ab', slug: 'a+b', name: 'A+B', is_combo: true, parent_category_ids: ['u-a', 'u-b'], combo_display_name: 'A + B' },
        ];
        const out = transformCategories(raw);
        expect(out.find(c => c.slug === 'a+b')!.parent_slugs).toEqual(['a', 'b']);
    });

    it('singles have empty parent_slugs even if Supabase row has parents', () => {
        const raw: RawCategory[] = [
            { id: 'u-a', slug: 'a', name: 'A', is_combo: false, parent_category_ids: ['u-x'], combo_display_name: null },
        ];
        const out = transformCategories(raw);
        expect(out[0]!.parent_slugs).toEqual([]);
    });

    it('throws if a combo parent UUID does not resolve', () => {
        const raw: RawCategory[] = [
            { id: 'u-ab', slug: 'a+b', name: 'A+B', is_combo: true, parent_category_ids: ['u-missing'], combo_display_name: 'A + B' },
        ];
        expect(() => transformCategories(raw)).toThrow(/unresolved parent uuid.*u-missing.*a\+b/i);
    });
});

describe('renderCategoriesFile', () => {
    it('renders an empty list with derived exports', () => {
        const out = renderCategoriesFile([]);
        expect(out).toBe(
`// THIS FILE IS GENERATED. Do not edit by hand.
// Regenerate: pnpm gen:categories
// Source: Supabase \`categories\` table.

export interface Category {
    slug: string;
    display_name: string;
    is_combo: boolean;
    parent_slugs: readonly string[];
}

export const CATEGORIES: readonly Category[] = [] as const;

export const CATEGORY_SLUGS = CATEGORIES.map((c) => c.slug);
export type KyaloonCategory = (typeof CATEGORIES)[number]['slug'];

export const CATEGORY_DISPLAY_LIST = CATEGORIES.filter((c) => !c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
export const CATEGORY_COMBO_LIST = CATEGORIES.filter((c) => c.is_combo)
    .map((c) => c.display_name)
    .join(', ');
`,
        );
    });

    it('renders one single and one combo on their own lines', () => {
        const cats: Category[] = [
            { slug: 'a', display_name: 'Alpha', is_combo: false, parent_slugs: [] },
            { slug: 'b', display_name: 'Beta', is_combo: false, parent_slugs: [] },
            { slug: 'a+b', display_name: 'Alpha + Beta', is_combo: true, parent_slugs: ['a', 'b'] },
        ];
        const out = renderCategoriesFile(cats);
        expect(out).toContain(
            `    { slug: 'a', display_name: 'Alpha', is_combo: false, parent_slugs: [] },`,
        );
        expect(out).toContain(
            `    { slug: 'b', display_name: 'Beta', is_combo: false, parent_slugs: [] },`,
        );
        expect(out).toContain(
            `    { slug: 'a+b', display_name: 'Alpha + Beta', is_combo: true, parent_slugs: ['a', 'b'] },`,
        );
    });

    it('escapes single quotes in display_name', () => {
        const cats: Category[] = [
            { slug: 'x', display_name: "St. John's Wort", is_combo: false, parent_slugs: [] },
        ];
        const out = renderCategoriesFile(cats);
        expect(out).toContain(`display_name: 'St. John\\'s Wort'`);
    });

    it('output ends with exactly one trailing newline', () => {
        const out = renderCategoriesFile([]);
        expect(out.endsWith('\n')).toBe(true);
        expect(out.endsWith('\n\n')).toBe(false);
    });
});
