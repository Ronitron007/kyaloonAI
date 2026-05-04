import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import {
  getUserProfile,
  updateUserProfile,
} from '../../src/internal_tools/user_profile';
import { applyChatStateUpdate, EMPTY_CHAT_STATE } from '../../src/internal_tools/chat_state';

describe('user_profile tool wrappers', () => {
  it('getUserProfile delegates to UserDO.getProfile and returns parsed profile data', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('profile-tool-get-1'));
    const profile = await getUserProfile(stub, 'profile-tool-user-1');

    expect(profile).toMatchObject({
      last_updated_by: null,
    });
    expect(profile.user_id).toBeUndefined();
    expect(profile.data_json).toBeUndefined();
  });

  it('updateUserProfile source=user commits to UserDO directly', async () => {
    const stub = env.USER_DO.get(env.USER_DO.idFromName('profile-tool-update-1'));
    await getUserProfile(stub, 'profile-tool-user-2');

    const updated = await updateUserProfile(
      { userStub: stub, chat_id: 'chat-x' },
      { updates: { age: 28 }, source: 'user' },
    );

    expect(updated).toEqual({
      profile: expect.objectContaining({ age: 28, last_updated_by: 'chat-x' }),
      chat_state_changed: false,
    });
  });
});

describe('pending profile update merge', () => {
  it('merges new updates into pending_profile_updates dict', () => {
    const state = { ...EMPTY_CHAT_STATE, pending_profile_updates: { age: 30 } };
    const out = applyChatStateUpdate(state, {
      pending_profile_updates: { gender: 'male' },
    });

    expect(out.pending_profile_updates).toEqual({ age: 30, gender: 'male' });
  });
});
