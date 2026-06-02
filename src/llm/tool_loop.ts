// KYA-76 — runTurn orchestrator + dispatchInternalTool.

import { ChatStore } from '../database/chat-store';
import {
    EMPTY_CHAT_STATE,
    getChatState,
    updateChatState,
    type ChatStateRecord,
} from '../internal_tools/chat_state';
import { lookupSafety, lookupSupplementFacts } from '../internal_tools/rag';
import { recommendCategoriesFromGoals } from '../internal_tools/recommend';
import { getUserProfile, updateUserProfile } from '../internal_tools/user_profile';
import type { AgentActivityBlock } from '../wire/frames';
import { buildAgentActivityBlock } from './agent_activity';
import { maybePromotePending, type TriggerRow } from './confirmation';
import { classifyLLMError } from './errors';
import { consumeStream, createSink, type StreamSink } from './stream';
import { COMPLETE_SYSTEM_PROMPT } from './system_prompt';
import {
    TOOL_SPECS,
    isDisplayEffectTool,
    isHumanInputTool,
    isInternalTool,
    isProxyDataTool,
} from './tool_specs';
import {
    toOpenAI,
    toOpenAITools,
    type ContentBlock,
    type ThinkingStrategy,
    type ToolUseBlock,
} from './translator';

export const ITERATION_CAP = 5;
const KIMI_MODEL = '@cf/moonshotai/kimi-k2.6';
const EMPTY_PROFILE: Record<string, unknown> = {};

export type RunTurnOutcome =
    | { status: 'completed' }
    | { status: 'waiting_tool_result'; tool_use_id: string };

export interface DispatchCtx {
    env: Env;
    storage: DurableObjectStorage;
    user_id: string;
    chat_id: string;
    turn_id: string;
    iteration: number;
    recordActivity?: (block: AgentActivityBlock) => void;
}

export type ToolDispatchResult =
    | { ok: true; tool_use_id: string; result: object | string }
    | { ok: false; tool_use_id: string; error: string };

export async function runTurn(
    ctx: DurableObjectState,
    env: Env,
    triggerTurnId: string,
    user_id: string,
    chat_id: string,
    thinkingStrategy: ThinkingStrategy,
): Promise<RunTurnOutcome> {
    const store = new ChatStore(ctx.storage);
    const sink = createSink(ctx);

    try {
        const triggerRow = store.getTriggerRow(triggerTurnId);
        if (triggerRow === undefined) {
            throw new Error(`runTurn: trigger turn_id ${triggerTurnId} not found in messages`);
        }

        const triggerSeq = triggerRow.seq;
        sink.emit({ type: 'turn_begin', turn_id: triggerTurnId, seq: triggerSeq });

        await maybePromotePending(ctx, env, triggerRow satisfies TriggerRow, user_id, chat_id);

        const outcome = await runIterationLoop(
            ctx,
            env,
            sink,
            triggerTurnId,
            triggerSeq,
            user_id,
            chat_id,
            thinkingStrategy,
        );

        sink.emit({ type: 'turn_end', turn_id: triggerTurnId, seq: store.maxReplayableSeq() });
        return outcome;
    } catch (err) {
        const code = classifyLLMError(err);
        const message = err instanceof Error ? err.message : String(err);
        sink.emit({ type: 'error', code, message, turn_id: triggerTurnId });
        sink.emit({ type: 'turn_end', turn_id: triggerTurnId, seq: store.maxReplayableSeq() });

        console.log(
            JSON.stringify({
                event: 'turn_failed',
                chat_id,
                user_id,
                turn_id: triggerTurnId,
                error_code: code,
                error: message,
                stack: err instanceof Error ? err.stack : undefined,
            }),
        );
        return { status: 'completed' };
    }
}

function parseJsonObject(text: string): Record<string, unknown> {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
    }
    return {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInternalToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isInternalTool(block.name);
}

function isProxyDataToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isProxyDataTool(block.name);
}

function isDisplayEffectToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isDisplayEffectTool(block.name);
}

function isHumanInputToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isHumanInputTool(block.name);
}

function isExternalToolUse(block: ContentBlock): block is ToolUseBlock {
    return isProxyDataToolUse(block) || isDisplayEffectToolUse(block) || isHumanInputToolUse(block);
}

function textFromContentJson(contentJson: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(contentJson) as unknown;
    } catch {
        return '';
    }
    if (!Array.isArray(parsed)) return '';
    return parsed
        .map((block) => {
            if (!isRecord(block)) return '';
            return typeof block['text'] === 'string' ? block['text'] : '';
        })
        .filter(Boolean)
        .join('\n');
}

const SPECIFIC_GOAL_TERMS = [
    'sleep',
    'stress',
    'anxiety',
    'energy',
    'fatigue',
    'gut',
    'digestion',
    'muscle',
    'strength',
    'protein',
    'workout',
    'focus',
    'immunity',
    'hair',
    'skin',
    'joint',
    'creatine',
    'magnesium',
    'melatonin',
    'omega',
    'ashwagandha',
    'collagen',
] as const;

function needsBroadSupplementClarification(contentJson: string): boolean {
    const text = textFromContentJson(contentJson).toLowerCase().replace(/\s+/g, ' ').trim();
    if (text.length === 0) return false;
    if (SPECIFIC_GOAL_TERMS.some((term) => text.includes(term))) return false;

    return (
        /\b(what|which)\s+supplements?\s+should\s+i\s+(take|get|buy|use)\b/.test(text) ||
        /\bwhat\s+should\s+i\s+take\b/.test(text) ||
        /\b(recommend|suggest)\s+(a\s+|some\s+)?supplements?\b/.test(text) ||
        /\bnot\s+sure\s+(what|which).*\bsupplements?\b/.test(text)
    );
}

function buildBroadSupplementClarificationToolUse(triggerTurnId: string): ToolUseBlock {
    return {
        type: 'tool_use',
        id: `functions.show_multiple_choice_questions:${triggerTurnId}:0`,
        name: 'show_multiple_choice_questions',
        input: {
            title: 'What should we optimize for?',
            questions: [
                {
                    question_text: 'What are you trying to improve first?',
                    options: ['Sleep', 'Stress', 'Energy', 'Gut health', 'Muscle or strength', 'General wellness'],
                    multi_select: false,
                },
            ],
        },
    };
}

async function runIterationLoop(
    ctx: DurableObjectState,
    env: Env,
    sink: StreamSink,
    triggerTurnId: string,
    triggerSeq: number,
    user_id: string,
    chat_id: string,
    thinkingStrategy: ThinkingStrategy,
): Promise<RunTurnOutcome> {
    const store = new ChatStore(ctx.storage);
    const userStub = env.USER_DO.get(env.USER_DO.idFromName(user_id));
    let profile = EMPTY_PROFILE;
    try {
        profile = await getUserProfile(userStub, user_id);
    } catch {
        profile = EMPTY_PROFILE;
    }

    const triggerRow = store.getTriggerRow(triggerTurnId);
    if (triggerRow !== undefined && needsBroadSupplementClarification(triggerRow.content_json)) {
        const block = buildBroadSupplementClarificationToolUse(triggerTurnId);
        const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
        sink.setIterSeq(iterSeq);
        store.fillAssistantContent(iterSeq, JSON.stringify([block]));
        sink.emit({ type: 'tool_use', seq: iterSeq, block });
        return { status: 'waiting_tool_result', tool_use_id: block.id };
    }

    for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
        const history = store.listMessages();

        const state: ChatStateRecord = {
            ...EMPTY_CHAT_STATE,
            ...parseJsonObject(store.getStateJson() ?? '{}'),
        };

        const openaiMessages = toOpenAI({
            history,
            currentTurnSeqAnchor: triggerSeq,
            systemPrompt: COMPLETE_SYSTEM_PROMPT,
            state,
            profile,
            thinkingStrategy,
        });

        const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
        sink.setIterSeq(iterSeq);

        const stream = (await env.AI.run(
            KIMI_MODEL,
            {
                messages: openaiMessages,
                reasoning_effort: 'low',
                chat_template_kwargs: { thinking: false },
                tools: toOpenAITools(TOOL_SPECS),
                stream: true,
            },
            {
                gateway: {
                    id: env.AI_GATEWAY_ID,
                    metadata: {
                        chat_id,
                        user_id,
                        turn_id: triggerTurnId,
                        iteration,
                        thinking_strategy: thinkingStrategy,
                    },
                },
            },
        )) as unknown as ReadableStream<Uint8Array>;

        console.log(
            JSON.stringify({
                event: 'llm_call',
                chat_id,
                user_id,
                turn_id: triggerTurnId,
                iteration,
                model: KIMI_MODEL,
                thinking_strategy: thinkingStrategy,
                ai_gateway_log_id: env.AI.aiGatewayLogId,
            }),
        );

        const blocks = await consumeStream(stream, sink, { iterSeq });

        const internalUses = blocks.filter(isInternalToolUse);
        const proxyDataUses = blocks.filter(isProxyDataToolUse);
        const displayUses = blocks.filter(isDisplayEffectToolUse);
        const humanInputUses = blocks.filter(isHumanInputToolUse);
        const externalUses = blocks.filter(isExternalToolUse);

        const persistedBlocks = externalUses.length > 0 && internalUses.length > 0
            ? blocks.filter((block) => !isExternalToolUse(block))
            : [...blocks];
        store.fillAssistantContent(iterSeq, JSON.stringify(persistedBlocks));

        if (internalUses.length === 0 && externalUses.length === 0) {
            return { status: 'completed' };
        }

        if (internalUses.length === 0 && proxyDataUses.length > 0) {
            const block = proxyDataUses[0]!;
            sink.emit({ type: 'tool_use', seq: iterSeq, block });
            return { status: 'waiting_tool_result', tool_use_id: block.id };
        }

        if (internalUses.length === 0 && humanInputUses.length > 0) {
            const block = humanInputUses[0]!;
            sink.emit({ type: 'tool_use', seq: iterSeq, block });
            return { status: 'waiting_tool_result', tool_use_id: block.id };
        }

        if (internalUses.length === 0 && displayUses.length > 0) {
            for (const block of displayUses) {
                sink.emit({ type: 'tool_use', seq: iterSeq, block });
            }
            return { status: 'completed' };
        }

        const recordActivity = (block: AgentActivityBlock): void => {
            persistedBlocks.push(block);
            store.updateMessageContentBySeq(iterSeq, JSON.stringify(persistedBlocks));
            sink.emit({ type: 'agent_activity', seq: iterSeq, block });
        };

        const dispatchResults = await Promise.all(
            internalUses.map((block) =>
                dispatchInternalTool(block, {
                    env,
                    storage: ctx.storage,
                    user_id,
                    chat_id,
                    turn_id: triggerTurnId,
                    iteration,
                    recordActivity,
                }),
            ),
        );

        for (let i = 0; i < dispatchResults.length; i++) {
            const result = dispatchResults[i]!;
            const toolUse = internalUses[i]!;
            if (toolUse.name === 'update_user_profile' && result.ok && isRecord(result.result)) {
                profile = result.result;
            }
        }

        const toolResultBlocks: ContentBlock[] = dispatchResults.map((result) => {
            if (result.ok) {
                return {
                    type: 'tool_result',
                    tool_use_id: result.tool_use_id,
                    content: [
                        {
                            type: 'text',
                            text:
                                typeof result.result === 'string'
                                    ? result.result
                                    : JSON.stringify(result.result),
                        },
                    ],
                };
            }

            return {
                type: 'tool_result',
                tool_use_id: result.tool_use_id,
                is_error: true,
                content: [{ type: 'text', text: result.error }],
            };
        });

        store.insertSyntheticUserMessage(JSON.stringify(toolResultBlocks), Date.now());

        if (iteration === ITERATION_CAP) {
            sink.emit({
                type: 'error',
                code: 'iteration_cap_reached',
                message: 'agent did not produce a user-visible response in 5 iterations',
                turn_id: triggerTurnId,
            });
            console.log(
                JSON.stringify({
                    event: 'tool_loop_exhausted',
                    chat_id,
                    user_id,
                    turn_id: triggerTurnId,
                    total_iterations: ITERATION_CAP,
                    last_iter_internal_tools: internalUses.map((block) => block.name),
                }),
            );
            return { status: 'completed' };
        }
    }
    return { status: 'completed' };
}

function recordInput(input: object): Record<string, unknown> {
    return input as Record<string, unknown>;
}

function stringInput(input: Record<string, unknown>, key: string, fallback = ''): string {
    const value = input[key];
    return typeof value === 'string' ? value : fallback;
}

function sourceInput(input: Record<string, unknown>): 'user' | 'agent_inferred' {
    return input.source === 'agent_inferred' ? 'agent_inferred' : 'user';
}

export async function dispatchInternalTool(
    block: ToolUseBlock,
    ctx: DispatchCtx,
): Promise<ToolDispatchResult> {
    const start = Date.now();
    let emittedRunningActivity = false;

    try {
        if (!isInternalTool(block.name)) {
            throw new Error(`unknown internal tool: ${block.name}`);
        }

        ctx.recordActivity?.(buildAgentActivityBlock(block, 'running'));
        emittedRunningActivity = true;

        const result = await dispatchCore(block, ctx);
        ctx.recordActivity?.(buildAgentActivityBlock(block, 'complete'));
        console.log(
            JSON.stringify({
                event: 'tool_dispatch',
                chat_id: ctx.chat_id,
                turn_id: ctx.turn_id,
                iteration: ctx.iteration,
                tool: block.name,
                input_keys: Object.keys(block.input),
                latency_ms: Date.now() - start,
            }),
        );

        return { ok: true, tool_use_id: block.id, result };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (emittedRunningActivity) {
            ctx.recordActivity?.(buildAgentActivityBlock(block, 'error'));
        }
        console.log(
            JSON.stringify({
                event: 'tool_dispatch',
                chat_id: ctx.chat_id,
                turn_id: ctx.turn_id,
                iteration: ctx.iteration,
                tool: block.name,
                input_keys: Object.keys(block.input),
                latency_ms: Date.now() - start,
                error: message,
            }),
        );

        return { ok: false, tool_use_id: block.id, error: message };
    }
}

async function dispatchCore(block: ToolUseBlock, ctx: DispatchCtx): Promise<object | string> {
    const input = recordInput(block.input);

    switch (block.name) {
        case 'get_chat_state':
            return getChatState({ storage: ctx.storage });

        case 'update_chat_state':
            return updateChatState({ storage: ctx.storage }, recordInput(input.updates ?? {}));

        case 'get_user_profile': {
            const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
            return getUserProfile(stub, ctx.user_id);
        }

        case 'update_user_profile': {
            const stub = ctx.env.USER_DO.get(ctx.env.USER_DO.idFromName(ctx.user_id));
            const out = await updateUserProfile(
                { userStub: stub, storage: ctx.storage, chat_id: ctx.chat_id },
                {
                    updates: recordInput(input.updates ?? {}),
                    source: sourceInput(input),
                },
            );
            return out.profile;
        }

        case 'lookup_supplement_facts':
            return lookupSupplementFacts({
                query: stringInput(input, 'query'),
                ...(typeof input.supplement === 'string' ? { supplement: input.supplement } : {}),
                ...(typeof input.ailment === 'string' ? { ailment: input.ailment } : {}),
            }, { env: ctx.env });

        case 'lookup_safety':
            return lookupSafety({
                supplement: stringInput(input, 'supplement'),
                user_context: stringInput(input, 'user_context'),
            }, { env: ctx.env });

        case 'recommend_categories_from_goals':
            return recommendCategoriesFromGoals(
                { goals_paragraph: stringInput(input, 'goals_paragraph') },
                {
                    env: ctx.env,
                    ai_metadata: {
                        chat_id: ctx.chat_id,
                        user_id: ctx.user_id,
                        turn_id: ctx.turn_id,
                        iteration: ctx.iteration,
                    },
                },
            );

        default:
            throw new Error(`unknown internal tool: ${block.name}`);
    }
}
