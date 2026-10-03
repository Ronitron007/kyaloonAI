// KYA-76 — runTurn orchestrator + dispatchInternalTool.

import { createCatalogDb, type CatalogDb } from '../catalog/db';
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
import { ToolCallError } from '../realdose_api/client';
import type { AgentActivityBlock } from '../wire/frames';
import { buildAgentActivityBlock } from './agent_activity';
import { maybePromotePending, type TriggerRow } from './confirmation';
import { classifyLLMError } from './errors';
import {
    dispatchServerTool,
    redactPersistedToolInputs,
    serverToolExecutor,
    type ServerToolDeps,
} from './server_tools';
import { consumeStream, createSink, type StreamSink } from './stream';
import { COMPLETE_SYSTEM_PROMPT } from './system_prompt';
import {
    TOOL_SPECS,
    getCapabilityDefinition,
    isDisplayEffectTool,
    isHumanInputTool,
    isInternalTool,
    isServerDataTool,
} from './tool_specs';
import { disabledTools, loadToolRoutes, type ToolRoutes } from './tool_routes';
import {
    toOpenAI,
    toOpenAITools,
    type ContentBlock,
    type ToolUseBlock,
} from './translator';

export const ITERATION_CAP = 5;
const KIMI_MODEL = '@cf/moonshotai/kimi-k2.6';
const EMPTY_PROFILE: Record<string, unknown> = {};

// Only a human-input tool (MCQ) pauses a run. Server-side tools run inside the
// loop and never end it, so turn_end fires once per run (spec 2026-10-03 §11.1).
export type RunTurnOutcome =
    | { status: 'completed' }
    | { status: 'failed'; error_code: string }
    | { status: 'waiting_human_input'; tool_use_id: string };

// Test seams. ChatDO.alarm passes none, and production uses the defaults.
export interface TurnDeps {
    openCatalogDb?: () => CatalogDb;
    fetch?: typeof fetch;
    now?: () => number;
    toolRoutes?: ToolRoutes;
}

export interface DispatchCtx {
    env: Env;
    storage: DurableObjectStorage;
    user_id: string;
    chat_id: string;
    turn_id: string;
    iteration: number;
    recordActivity?: (block: AgentActivityBlock) => void;
    serverTools?: ServerToolDeps;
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
    deps: TurnDeps = {},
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
            user_id,
            chat_id,
            deps,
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
        return { status: 'failed', error_code: code };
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

function isDisplayEffectToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isDisplayEffectTool(block.name);
}

function isHumanInputToolUse(block: ContentBlock): block is ToolUseBlock {
    return block.type === 'tool_use' && isHumanInputTool(block.name);
}

// Tools the app must draw or answer. Every other tool runs server-side.
function isExternalToolUse(block: ContentBlock): block is ToolUseBlock {
    return isDisplayEffectToolUse(block) || isHumanInputToolUse(block);
}

function buildServerToolDeps(env: Env, routes: ToolRoutes, deps: TurnDeps, offered: ReadonlySet<string>): ServerToolDeps {
    return {
        routes,
        openCatalogDb: deps.openCatalogDb ?? (() => createCatalogDb(env.CATALOG_DB.connectionString)),
        realdose: {
            baseUrl: env.REALDOSE_API_URL,
            secret: env.CHAT_TOOLS_HMAC_SECRET ?? '',
            // Wrapped: workerd rejects a bare `fetch` called as a method of another object.
            fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
            now: deps.now ?? Date.now,
        },
        shape: {
            affiliateTag: env.AMAZON_ASSOCIATE_TAG ?? '',
            // Release D: once get_prices is offered, product rows carry no price.
            stripPrices: offered.has('get_prices'),
        },
    };
}

async function runIterationLoop(
    ctx: DurableObjectState,
    env: Env,
    sink: StreamSink,
    triggerTurnId: string,
    user_id: string,
    chat_id: string,
    deps: TurnDeps,
): Promise<RunTurnOutcome> {
    const store = new ChatStore(ctx.storage);
    // Read once per run (spec §14.2). `disabled` removes a tool from the list.
    const routes = deps.toolRoutes ?? await loadToolRoutes(env.KV_CONFIG);
    const disabled = new Set(disabledTools(routes));
    const offeredTools = TOOL_SPECS.filter((spec) => !disabled.has(spec.name));
    const serverTools = buildServerToolDeps(env, routes, deps, new Set(offeredTools.map((spec) => spec.name)));
    const userStub = env.USER_DO.get(env.USER_DO.idFromName(user_id));
    let profile = EMPTY_PROFILE;
    try {
        profile = await getUserProfile(userStub, user_id);
    } catch {
        profile = EMPTY_PROFILE;
    }

    // Kimi K2.6 reasoning is a binary on/off; off by default for latency.
    const thinkingEnabled = String(env.THINKING_ENABLED) === 'true';

    for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
        const history = store.listMessages();

        const state: ChatStateRecord = {
            ...EMPTY_CHAT_STATE,
            ...parseJsonObject(store.getStateJson() ?? '{}'),
        };

        const openaiMessages = toOpenAI({
            history,
            systemPrompt: COMPLETE_SYSTEM_PROMPT,
            state,
            profile,
        });

        const { seq: iterSeq } = store.reserveAssistantRow(Date.now());
        sink.setIterSeq(iterSeq);

        const stream = (await env.AI.run(
            KIMI_MODEL,
            {
                messages: openaiMessages,
                reasoning_effort: 'low',
                chat_template_kwargs: { thinking: thinkingEnabled },
                tools: toOpenAITools(offeredTools),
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
                ai_gateway_log_id: env.AI.aiGatewayLogId,
            }),
        );

        const blocks = await consumeStream(stream, sink, { iterSeq });

        const internalUses = blocks.filter(isInternalToolUse);
        const displayUses = blocks.filter(isDisplayEffectToolUse);
        const humanInputUses = blocks.filter(isHumanInputToolUse);
        const externalUses = blocks.filter(isExternalToolUse);

        // When server tools and client tools share one iteration, the client
        // tools are dropped and the model re-emits them after the results.
        const storedBlocks = redactPersistedToolInputs(blocks);
        const persistedBlocks = externalUses.length > 0 && internalUses.length > 0
            ? storedBlocks.filter((block) => !isExternalToolUse(block))
            : [...storedBlocks];
        store.fillAssistantContent(iterSeq, JSON.stringify(persistedBlocks));

        if (internalUses.length === 0 && externalUses.length === 0) {
            return { status: 'completed' };
        }

        if (internalUses.length === 0 && humanInputUses.length > 0) {
            const block = humanInputUses[0]!;
            sink.emit({ type: 'tool_use', seq: iterSeq, block });
            return { status: 'waiting_human_input', tool_use_id: block.id };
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
                    serverTools,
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
            return { status: 'failed', error_code: 'iteration_cap_reached' };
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

function executorName(name: string, ctx: DispatchCtx): string {
    if (isServerDataTool(name) && ctx.serverTools !== undefined) {
        return serverToolExecutor(name, ctx.serverTools.routes);
    }
    return getCapabilityDefinition(name)?.executor ?? 'unknown';
}

export async function dispatchInternalTool(
    block: ToolUseBlock,
    ctx: DispatchCtx,
): Promise<ToolDispatchResult> {
    const start = Date.now();
    let emittedRunningActivity = false;
    const logBase = {
        event: 'tool_dispatch',
        chat_id: ctx.chat_id,
        user_id: ctx.user_id,
        turn_id: ctx.turn_id,
        iteration: ctx.iteration,
        tool: block.name,
        tool_use_id: block.id,
        executor: executorName(block.name, ctx),
        // Keys only. Values can hold a location or health details (spec §12).
        input_keys: isRecord(block.input) ? Object.keys(block.input) : [],
    };

    try {
        if (!isInternalTool(block.name)) {
            throw new Error(`unknown internal tool: ${block.name}`);
        }

        ctx.recordActivity?.(buildAgentActivityBlock(block, 'running'));
        emittedRunningActivity = true;

        let result: object | string;
        let httpStatus: number | undefined;
        if (isServerDataTool(block.name)) {
            if (ctx.serverTools === undefined) throw new Error(`no server tool dependencies for ${block.name}`);
            const out = await dispatchServerTool(
                block,
                { user_id: ctx.user_id, chat_id: ctx.chat_id, turn_id: ctx.turn_id },
                ctx.serverTools,
            );
            result = out.result;
            httpStatus = out.httpStatus;
        } else {
            result = await dispatchCore(block, ctx);
        }

        ctx.recordActivity?.(buildAgentActivityBlock(block, 'complete'));
        console.log(
            JSON.stringify({
                ...logBase,
                outcome: 'ok',
                ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
                latency_ms: Date.now() - start,
            }),
        );

        return { ok: true, tool_use_id: block.id, result };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (emittedRunningActivity) {
            ctx.recordActivity?.(buildAgentActivityBlock(block, 'error'));
        }
        const toolError = err instanceof ToolCallError ? err : undefined;
        console.log(
            JSON.stringify({
                ...logBase,
                outcome: toolError?.outcome ?? 'internal_error',
                ...(toolError?.httpStatus !== undefined ? { http_status: toolError.httpStatus } : {}),
                latency_ms: Date.now() - start,
                error: message,
            }),
        );

        // A data tool shows the model friendly text, never a driver or HTTP detail.
        return { ok: false, tool_use_id: block.id, error: toolError?.modelText ?? message };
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
