import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatErrorCode, parseContract, schemaNames } from '../../src/agent-contracts';
import negotiation from '../../src/contracts/examples/negotiation.json';
import schemaDocument from '../../src/contracts/agent-contracts.schema.json';

const TURN = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('stop-chat abort contract', () => {
  it('adds turn_busy and stop_refused to ChatErrorCode', () => {
    expect(ChatErrorCode.safeParse('turn_busy').success).toBe(true);
    expect(ChatErrorCode.safeParse('stop_refused').success).toBe(true);
    const defs = (schemaDocument as { $defs: Record<string, unknown> }).$defs;
    const codes = JSON.stringify(defs['ChatErrorCode'] ?? null);
    expect(codes).toContain('"turn_busy"');
    expect(codes).toContain('"stop_refused"');
  });

  it('registers AbortAckFrame for stopping, ended and unknown', () => {
    expect(parseContract('ChatServerFrame', { type: 'abort_ack', turn_id: TURN, state: 'stopping' }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'abort_ack', turn_id: TURN, state: 'ended' }).ok).toBe(true);
    expect(parseContract('AgentServerFrame', { type: 'abort_ack', turn_id: TURN, state: 'unknown' }).ok).toBe(true);
    const names = schemaNames() as readonly string[];
    expect(names.includes('AbortAckFrame')).toBe(true);
    const defs = (schemaDocument as { $defs: Record<string, unknown> }).$defs;
    expect(JSON.stringify(defs['AbortAckFrame'] ?? null)).toContain('["stopping","ended","unknown"]');
    const fixtures = negotiation as Array<{ schema: string; valid: boolean }>;
    expect(fixtures.some((fixture) => fixture.schema === 'AbortAckFrame' && fixture.valid)).toBe(true);
    expect(fixtures.some((fixture) => fixture.schema === 'AbortAckFrame' && !fixture.valid)).toBe(true);
    if (!names.includes('AbortAckFrame')) return;
    for (const state of ['stopping', 'ended', 'unknown']) {
      expect(parseContract('AbortAckFrame' as 'AbortFrame', { type: 'abort_ack', turn_id: TURN, state }).ok).toBe(true);
    }
  });
});
