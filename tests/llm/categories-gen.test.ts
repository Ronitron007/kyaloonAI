import { describe, it, expect } from 'vitest';
import {
    CATEGORIES,
    CATEGORY_SLUGS,
    CATEGORY_DISPLAY_LIST,
    CATEGORY_COMBO_LIST,
} from '../../src/llm/categories.gen';

describe('categories.gen.ts (committed artifact)', () => {
    it('is non-empty', () => {
        expect(CATEGORIES.length).toBeGreaterThan(0);
    });

    it('every slug is unique', () => {
        const slugs = CATEGORIES.map((c) => c.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
    });

    it('every slug matches the expected format', () => {
        for (const c of CATEGORIES) {
            expect(c.slug).toMatch(/^[a-z0-9+\-]+$/);
        }
    });

    it('every combo has >= 2 parent_slugs', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(c.parent_slugs.length).toBeGreaterThanOrEqual(2);
        }
    });

    it('every combo parent resolves to another entry in CATEGORIES', () => {
        const slugs = new Set(CATEGORIES.map((c) => c.slug));
        for (const c of CATEGORIES) {
            if (!c.is_combo) continue;
            for (const parent of c.parent_slugs) {
                expect(slugs.has(parent)).toBe(true);
            }
        }
    });

    it('every single has empty parent_slugs', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(c.parent_slugs).toEqual([]);
        }
    });

    it('CATEGORY_SLUGS length matches CATEGORIES length', () => {
        expect(CATEGORY_SLUGS.length).toBe(CATEGORIES.length);
    });

    it('CATEGORY_DISPLAY_LIST contains every single display_name', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(CATEGORY_DISPLAY_LIST).toContain(c.display_name);
        }
    });

    it('CATEGORY_COMBO_LIST contains every combo display_name', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(CATEGORY_COMBO_LIST).toContain(c.display_name);
        }
    });
});
