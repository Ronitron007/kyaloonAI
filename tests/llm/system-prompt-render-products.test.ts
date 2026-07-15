import { describe, it, expect } from 'vitest';
import { COMPLETE_SYSTEM_PROMPT } from '../../src/llm/system_prompt';

// Guards the unified-product-rendering prompt flip (spec 2026-06-03 §5):
// product rendering is steered through the single render_products tool, and the
// per-shape v1 show_product_* wiring is gone from the prompt. show_supplement_suggestions
// stays — it's the no-products category fallback, a separate data model.
describe('system prompt × render_products (prompt flip)', () => {
    it('wires product rendering through render_products', () => {
        expect(COMPLETE_SYSTEM_PROMPT).toContain('render_products');
    });

    it('no longer wires the v1 per-shape show_product_* display tools', () => {
        expect(COMPLETE_SYSTEM_PROMPT).not.toContain('show_product_recommendations');
        expect(COMPLETE_SYSTEM_PROMPT).not.toContain('show_product_detail');
        expect(COMPLETE_SYSTEM_PROMPT).not.toContain('show_product_comparison');
    });

    it('keeps show_supplement_suggestions (the no-products category fallback)', () => {
        expect(COMPLETE_SYSTEM_PROMPT).toContain('show_supplement_suggestions');
    });
});
