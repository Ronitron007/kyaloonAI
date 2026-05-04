// KYA-76 — runTurn orchestrator + dispatchInternalTool.
// runTurn lands in later tasks; this file currently owns internal tool dispatch.

import { getChatState, updateChatState } from '../internal_tools/chat_state';
import { lookupSafety, lookupSupplementFacts } from '../internal_tools/rag';
import { recommendCategoriesFromGoals } from '../internal_tools/recommend';
import { getUserProfile, updateUserProfile } from '../internal_tools/user_profile';
import type { ToolUseBlock } from './translator';
import { isInternalTool } from './tool_specs';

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
