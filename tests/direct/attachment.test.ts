import { describe, expect, it } from 'vitest';
import {
  RESUME_DEADLINE_MS,
  countFrame,
  legacyAttachmentRecord,
  newDirectAttachment,
  readAttachment,
} from '../../src/direct/attachment';

const principal = { user_id: 'u-1', session_id: 's-1', expires_at: 1_800_003_600 };
const NOW = 1_800_000_000_000;

describe('readAttachment', () => {
  it('reads an old legacy attachment and the new legacy record as legacy', () => {
    expect(readAttachment({ user_id: 'u-1', chat_id: 'c-1' })).toEqual({ mode: 'legacy', user_id: 'u-1', chat_id: 'c-1' });
    expect(readAttachment(legacyAttachmentRecord('u-1', 'c-1'))).toEqual({ mode: 'legacy', user_id: 'u-1', chat_id: 'c-1' });
  });

  it('reads a direct attachment back unchanged', () => {
    const att = newDirectAttachment(principal, 'c-1', 'conn-1', NOW);
    expect(readAttachment(JSON.parse(JSON.stringify(att)))).toEqual(att);
    expect(att.resume_pending).toBe(true);
    expect(att.resume_deadline_at).toBe(NOW + RESUME_DEADLINE_MS);
  });

  it.each([
    ['null', null],
    ['a string', 'u-1'],
    ['an unknown version', { v: 3, mode: 'direct' }],
    ['a direct mode with no expiry', { ...newDirectAttachment(principal, 'c-1', 'conn-1', NOW), expires_at: 'soon' }],
    ['a legacy record with an empty user', { user_id: '', chat_id: 'c-1' }],
    ['a mode with no version', { mode: 'direct', user_id: 'u-1', chat_id: 'c-1' }],
  ])('fails closed on %s', (_name, raw) => {
    expect(readAttachment(raw)).toBeNull();
  });
});

describe('countFrame', () => {
  it('counts frames in a 60 second window and starts a new window after it', () => {
    let att = newDirectAttachment(principal, 'c-1', 'conn-1', NOW);
    att = countFrame(att, NOW + 1_000);
    att = countFrame(att, NOW + 2_000);
    expect(att.frame_count).toBe(2);
    att = countFrame(att, NOW + 61_000);
    expect({ count: att.frame_count, start: att.frame_window_started_at }).toEqual({ count: 1, start: NOW + 61_000 });
  });
});

describe('the agent binding (node 06 section 9.1)', () => {
  it('reads an optional agent binding and fails closed on a broken one', () => {
    const base = newDirectAttachment({ user_id: 'u', session_id: 's', expires_at: 2_000_000_000 }, 'c', 'conn', 1);
    const agent = { executor_id: '0f8fad5b-d9cb-469f-a165-70867728950e', contracts_hash: 'sha256:' + 'a'.repeat(64), ready: true };
    expect(readAttachment({ ...base, agent })).toEqual({ ...base, agent });
    expect(readAttachment(base)).toEqual(base);
    expect(readAttachment({ ...base, agent: { executor_id: '', contracts_hash: 'x', ready: true } })).toBeNull();
    expect(readAttachment({ ...base, agent: { executor_id: 'e', contracts_hash: 'x', ready: 'yes' } })).toBeNull();
  });
});
