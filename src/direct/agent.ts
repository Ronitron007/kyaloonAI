// Node 07 spec 6 and 10, node 06 sections 9.1 and 9.3: the buying parts of the direct socket.
// Raw device input goes only to the bound connection. Observers get activity only.
import { CONTRACT_MAJOR, CONTRACT_NAME, type DeviceDelivery, type JsonValue } from '../agent-contracts';
import { ChatStore } from '../database/chat-store';
import type { ToolUseBlock } from '../wire/frames';
import { readAttachment } from './attachment';
import { sendTo } from './broadcast';

export interface DeviceTarget {
  task_id: string;
  executor_id: string;
  connection_id: string;
  contracts_hash: string;
}

/** Spec 6: a dedicated send path. Generic owner broadcast never carries raw device input. */
export function sendDeviceCall(
  ctx: DurableObjectState,
  target: DeviceTarget,
  seq: number,
  block: ToolUseBlock,
  pending: boolean,
  now: number,
): boolean {
  const owner = new ChatStore(ctx.storage).getMeta()?.owner_user_id;
  const frame: DeviceDelivery = {
    type: 'tool_use',
    seq,
    block: { type: 'tool_use', id: block.id, name: block.name, input: block.input as Record<string, JsonValue> },
    agent: {
      task_id: target.task_id,
      executor_id: target.executor_id,
      connection_id: target.connection_id,
      contracts: { name: CONTRACT_NAME, major: CONTRACT_MAJOR, hash: target.contracts_hash },
    },
    ...(pending ? { pending: true as const } : {}),
  };
  for (const ws of ctx.getWebSockets()) {
    const att = readAttachment(ws.deserializeAttachment());
    if (att === null || att.mode !== 'direct' || att.resume_pending) continue;
    if (att.connection_id !== target.connection_id) continue;
    if (att.agent?.ready !== true || att.agent.executor_id.toLowerCase() !== target.executor_id.toLowerCase()) continue;
    return sendTo(ws, att, frame, 'live', owner, now);
  }
  return false;
}
