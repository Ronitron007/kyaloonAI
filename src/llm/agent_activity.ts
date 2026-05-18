import type { AgentActivityBlock, ToolUseBlock } from '../wire/frames';

const INTERNAL_TOOL_LABELS: Record<string, string> = {
    get_chat_state: 'Checking chat context',
    update_chat_state: 'Updating chat context',
    get_user_profile: 'Checking your profile',
    update_user_profile: 'Saving profile details',
    lookup_supplement_facts: 'Looking up supplement evidence',
    lookup_safety: 'Checking safety notes',
    recommend_categories_from_goals: 'Matching goals to supplement categories',
};

export function buildAgentActivityBlock(
    toolUse: ToolUseBlock,
    status: AgentActivityBlock['status'],
): AgentActivityBlock {
    return {
        type: 'agent_activity',
        tool_use_id: toolUse.id,
        name: toolUse.name,
        label: INTERNAL_TOOL_LABELS[toolUse.name] ?? 'Working with context',
        status,
    };
}
