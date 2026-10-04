// Spec 1 section 8: the stable cursor, the turn status and the replay of the direct resume exchange.
import type { CallLedger } from '../database/call-ledger';
import type { ChatStore } from '../database/chat-store';
import { isHumanInputTool } from '../llm/tool_specs';
import type { ServerFrame } from '../wire/frames';
import { projectPublicMessages } from '../wire/public-content';
import type { DirectTurnStatus } from './frames';

/**
 * All public content at or below this seq is settled. An unfinished turn can still add
 * blocks to its rows, so the cursor stays before its trigger row. Conservative replay is
 * acceptable. Skipped content is not.
 */
export function stableResumeSeq(store: ChatStore): number {
  const firstUnfinished = store.firstUnfinishedTriggerSeq();
  return firstUnfinished === undefined ? store.maxReplayableSeq() : firstUnfinished - 1;
}

export function directTurnStatus(store: ChatStore, ledger: CallLedger, turnId: string): DirectTurnStatus {
  if (store.getTriggerRow(turnId) === undefined) return 'not_found';
  const run = store.getTurnRun(turnId);
  if (run === undefined) return 'completed';
  switch (run.status) {
    case 'pending': return 'pending';
    case 'running': return 'running';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'waiting_frontend_tool': {
      // Spec 6: the one capability-aware wait predicate. A data wait is server work.
      const kind = store.waitKind(run, ledger);
      return kind === 'human' || kind === 'device' || kind === 'legacy_human' ? 'waiting_input' : 'running';
    }
  }
}

export interface Replay {
  frames: ServerFrame[];
  replayedThrough: number;
}

/** The public projection above the cursor, in the frame shapes of the legacy replay. */
export function replayFrames(store: ChatStore, ledger: CallLedger, afterSeq: number): Replay {
  const frames: ServerFrame[] = [];
  let replayedThrough = afterSeq;
  for (const message of projectPublicMessages(store.listMessages(), ledger.listAll())) {
    if (message.seq <= afterSeq) continue;
    for (const block of message.content) {
      if (block.type === 'tool_use') frames.push({ type: 'tool_use', seq: message.seq, block });
      else if (block.type === 'agent_activity') frames.push({ type: 'agent_activity', seq: message.seq, block });
      else frames.push({ type: 'block_end', seq: message.seq, block });
    }
    replayedThrough = Math.max(replayedThrough, message.seq);
  }
  return { frames, replayedThrough };
}
