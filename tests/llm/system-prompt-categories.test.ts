import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';
import { CATEGORIES } from '../../src/llm/categories.gen';

describe('system prompt × categories', () => {
    it('contains every singles display_name', () => {
        for (const c of CATEGORIES) {
            if (!c.is_combo) expect(COMPLETE_SYSTEM_PROMPT).toContain(c.display_name);
        }
    });

    it('contains every combos display_name', () => {
        for (const c of CATEGORIES) {
            if (c.is_combo) expect(COMPLETE_SYSTEM_PROMPT).toContain(c.display_name);
        }
    });
});
