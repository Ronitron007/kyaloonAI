import type { AgentActivityBlock, ToolUseBlock } from '../wire/frames';

// Data-tool labels copy the app's earlier wording, so live steps, history, and
// old chats read the same (spec 2026-10-03 §9.4).
const INTERNAL_TOOL_LABELS: Record<string, string> = {
    get_chat_state: 'Checking chat context',
    update_chat_state: 'Updating chat context',
    get_user_profile: 'Checking your profile',
    update_user_profile: 'Saving profile details',
    lookup_supplement_facts: 'Looking up supplement evidence',
    lookup_safety: 'Checking safety notes',
    recommend_categories_from_goals: 'Matching goals to supplement categories',
    search_products: 'Searching products',
    get_product_detail: 'Opening product details',
    compare_products: 'Comparing products',
    recommend_stack: 'Building your stack',
    qc_deliverable_products: 'Checking quick-delivery options',
    get_prices: 'Checking current prices',
    get_category_context: 'Matching your request to categories',
    find_products: 'Finding products',
    publish_answer: 'Checking the answer',
};

export function activityLabel(name: string): string {
    return INTERNAL_TOOL_LABELS[name] ?? 'Working with context';
}

export function buildAgentActivityBlock(
    toolUse: ToolUseBlock,
    status: AgentActivityBlock['status'],
): AgentActivityBlock {
    return {
        type: 'agent_activity',
        tool_use_id: toolUse.id,
        name: toolUse.name,
        label: activityLabel(toolUse.name),
        status,
    };
}
