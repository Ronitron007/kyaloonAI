// KYA-76 — runTurn orchestrator + dispatchInternalTool.

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { chatMeta, messages } from '../database/schemas/chat';
import {
  EMPTY_CHAT_STATE,
  getChatState,
  updateChatState,
  type ChatStateRecord,
} from '../internal_tools/chat_state';
import { lookupSafety, lookupSupplementFacts } from '../internal_tools/rag';
import { recommendCategoriesFromGoals } from '../internal_tools/recommend';
import { getUserProfile, updateUserProfile } from '../internal_tools/user_profile';
import { maybePromotePending, type TriggerRow } from './confirmation';
import { classifyLLMError } from './errors';
import { consumeStream, createSink, type StreamSink } from './stream';
import { COMPLETE_SYSTEM_PROMPT } from './system_prompt';
import { INTERNAL_TOOL_NAMES, TOOL_SPECS, isInternalTool } from './tool_specs';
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

export interface DispatchCtx {
  env: Env;
  storage: DurableObjectStorage;
  user_id: string;
  chat_id: string;
  turn_id: string;
  iteration: number;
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
): Promise<void> {
  const db = drizzle(ctx.storage);
  const sql = ctx.storage.sql;
  const sink = createSink(ctx);

  try {
    const triggerRow = db
      .select({
        seq: messages.seq,
        role: messages.role,
        content_json: messages.content_json,
      })
      .from(messages)
      .where(eq(messages.turn_id, triggerTurnId))
      .limit(1)
      .all()[0];
    if (triggerRow === undefined) {
      throw new Error(`runTurn: trigger turn_id ${triggerTurnId} not found in messages`);
    }

    const triggerSeq = triggerRow.seq;
    sink.emit({ type: 'turn_begin', turn_id: triggerTurnId, seq: triggerSeq });

    await maybePromotePending(ctx, env, triggerRow satisfies TriggerRow, user_id, chat_id);

    await runIterationLoop(
      ctx,
      env,
      sink,
      triggerTurnId,
      triggerSeq,
      user_id,
      chat_id,
      thinkingStrategy,
    );

    sink.emit({ type: 'turn_end', turn_id: triggerTurnId, seq: maxSeq(sql) });
  } catch (err) {
    const code = classifyLLMError(err);
    const message = err instanceof Error ? err.message : String(err);
    sink.emit({ type: 'error', code, message, turn_id: triggerTurnId });
    sink.emit({ type: 'turn_end', turn_id: triggerTurnId, seq: maxSeq(sql) });

    console.log(JSON.stringify({
      event: 'turn_failed',
      chat_id,
      user_id,
      turn_id: triggerTurnId,
      error_code: code,
      error: message,
      stack: err instanceof Error ? err.stack : undefined,
    }));
  }
}

function maxSeq(sql: DurableObjectStorage['sql']): number {
  return Number(sql.exec('SELECT COALESCE(MAX(seq),0) AS s FROM messages').one()['s'] ?? 0);
}

function nextSeq(sql: DurableObjectStorage['sql']): number {
  return Number(sql.exec('SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages').one()['s'] ?? 1);
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text) as unknown;
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function isInternalToolUse(block: ContentBlock): block is ToolUseBlock {
  return block.type === 'tool_use' && INTERNAL_TOOL_NAMES.has(block.name);
}

function isFrontendToolUse(block: ContentBlock): block is ToolUseBlock {
  return block.type === 'tool_use' && !INTERNAL_TOOL_NAMES.has(block.name);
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
): Promise<void> {
  const db = drizzle(ctx.storage);
  const sql = ctx.storage.sql;

  for (let iteration = 1; iteration <= ITERATION_CAP; iteration++) {
    const history = db.select().from(messages).orderBy(messages.seq).all();

    const stateRow = db
      .select({ state_json: chatMeta.state_json })
      .from(chatMeta)
      .where(eq(chatMeta.id, 1))
      .limit(1)
      .all()[0];
    const state: ChatStateRecord = {
      ...EMPTY_CHAT_STATE,
      ...parseJsonObject(stateRow?.state_json ?? '{}'),
    };

    const userStub = env.USER_DO.get(env.USER_DO.idFromName(user_id));
    let profile = EMPTY_PROFILE;
    try {
      profile = await getUserProfile(userStub, user_id);
    } catch {
      profile = EMPTY_PROFILE;
    }

    const openaiMessages = toOpenAI({
      history,
      currentTurnSeqAnchor: triggerSeq,
      systemPrompt: COMPLETE_SYSTEM_PROMPT,
      state,
      profile,
      thinkingStrategy,
    });

    const iterSeq = nextSeq(sql);
    sink.setIterSeq(iterSeq);

    const stream = await env.AI.run(
      KIMI_MODEL,
      {
        messages: openaiMessages,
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
    ) as unknown as ReadableStream<Uint8Array>;

    console.log(JSON.stringify({
      event: 'llm_call',
      chat_id,
      user_id,
      turn_id: triggerTurnId,
      iteration,
      model: KIMI_MODEL,
      thinking_strategy: thinkingStrategy,
      ai_gateway_log_id: env.AI.aiGatewayLogId,
    }));

    const blocks = await consumeStream(stream, sink, { iterSeq });

    db.insert(messages).values({
      seq: iterSeq,
      role: 'assistant',
      content_json: JSON.stringify(blocks),
      created_at: Date.now(),
      turn_id: null,
    }).run();

    const internalUses = blocks.filter(isInternalToolUse);
    const frontendUses = blocks.filter(isFrontendToolUse);

    if (internalUses.length === 0 && frontendUses.length === 0) return;

    if (frontendUses.length > 0 && internalUses.length === 0) {
      for (const block of frontendUses) {
        sink.emit({ type: 'tool_use', seq: iterSeq, block });
      }
      return;
    }

    if (frontendUses.length > 0 && internalUses.length > 0) {
      const stripped = blocks.filter((block) => !isFrontendToolUse(block));
      db
        .update(messages)
        .set({ content_json: JSON.stringify(stripped) })
        .where(eq(messages.seq, iterSeq))
        .run();
    }

    const dispatchResults = await Promise.all(
      internalUses.map((block) => dispatchInternalTool(block, {
        env,
        storage: ctx.storage,
        user_id,
        chat_id,
        turn_id: triggerTurnId,
        iteration,
      })),
    );

    const toolResultBlocks: ContentBlock[] = dispatchResults.map((result) => {
      if (result.ok) {
        return {
          type: 'tool_result',
          tool_use_id: result.tool_use_id,
          content: [{
            type: 'text',
            text: typeof result.result === 'string'
              ? result.result
              : JSON.stringify(result.result),
          }],
        };
      }

      return {
        type: 'tool_result',
        tool_use_id: result.tool_use_id,
        is_error: true,
        content: [{ type: 'text', text: result.error }],
      };
    });

    db.insert(messages).values({
      seq: nextSeq(sql),
      role: 'user',
      content_json: JSON.stringify(toolResultBlocks),
      created_at: Date.now(),
      turn_id: null,
    }).run();

    if (iteration === ITERATION_CAP) {
      sink.emit({
        type: 'error',
        code: 'iteration_cap_reached',
        message: 'agent did not produce a user-visible response in 5 iterations',
        turn_id: triggerTurnId,
      });
      console.log(JSON.stringify({
        event: 'tool_loop_exhausted',
        chat_id,
        user_id,
        turn_id: triggerTurnId,
        total_iterations: ITERATION_CAP,
        last_iter_internal_tools: internalUses.map((block) => block.name),
      }));
      return;
    }
  }
}

function recordInput(input: object): Record<string, unknown> {
  return input as Record<string, unknown>;
}

function stringInput(
  input: Record<string, unknown>,
  key: string,
  fallback = '',
): string {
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

  try {
    if (!isInternalTool(block.name)) {
      throw new Error(`unknown internal tool: ${block.name}`);
    }

    const result = await dispatchCore(block, ctx);
    console.log(JSON.stringify({
      event: 'tool_dispatch',
      chat_id: ctx.chat_id,
      turn_id: ctx.turn_id,
      iteration: ctx.iteration,
      tool: block.name,
      input_keys: Object.keys(block.input),
      latency_ms: Date.now() - start,
    }));

    return { ok: true, tool_use_id: block.id, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({
      event: 'tool_dispatch',
      chat_id: ctx.chat_id,
      turn_id: ctx.turn_id,
      iteration: ctx.iteration,
      tool: block.name,
      input_keys: Object.keys(block.input),
      latency_ms: Date.now() - start,
      error: message,
    }));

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
      });

    case 'lookup_safety':
      return lookupSafety({
        supplement: stringInput(input, 'supplement'),
        user_context: stringInput(input, 'user_context'),
      });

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
