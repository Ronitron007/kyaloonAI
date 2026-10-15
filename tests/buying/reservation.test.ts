import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { drainReleases, reserveFor } from '../../src/buying/effects';
import { TaskStore } from '../../src/buying/task-store';
import type { TaskEvent } from '../../src/buying/transitions';
import { GRANT, newTask } from './fixtures';
import { buyingChat, fresh, inChat, phone, reservationOf, startTask, taskOf, taskStart, type StartedTask } from './kit';
import type { Client } from '../direct/kit';
import { TASK_ID } from '../contracts/samples';

const TASK_B = 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2G';
const TASK_C = 'task_01J9ZQ3W4X5Y6Z7A8B9C0D1E2H';
const REQ = '6f1c2b8e-5d3a-4e7f-9a0b-1c2d3e4f5a6b';

let n = 0;
function names(): { user: string; chatA: string; chatB: string } {
  n += 1;
  return { user: `res-user-${n}`, chatA: `res-chat-a-${n}`, chatB: `res-chat-b-${n}` };
}

function user(name: string) {
  return env.USER_DO.get(env.USER_DO.idFromName(name));
}

async function holder(name: string): Promise<Record<string, unknown> | null> {
  return runInDurableObject(user(name), async (_, ctx) => ctx.storage.sql.exec('SELECT task_id, chat_id, request_id FROM task_reservation').toArray()[0] ?? null);
}

async function seedChatTask(chat_id: string, task_id: string, events: TaskEvent[]): Promise<void> {
  await runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(chat_id)), async (_, ctx) => {
    const tasks = new TaskStore(ctx.storage);
    tasks.create(newTask({ task_id, chat_id }), Date.now());
    for (const event of events) tasks.apply(task_id, event, Date.now());
  });
}

const LIVE: TaskEvent[] = [];
const FINAL: TaskEvent[] = [{ type: 'grant', grant: GRANT }, { type: 'user_cancelled' }];

describe('UserDO.reserveTask (node 14 Q4)', () => {
  it('a reserve for a free user takes the reservation', async () => {
    const { user: u, chatA } = names();
    expect(await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ })).toEqual({ kind: 'reserved' });
    expect(await holder(u)).toEqual({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
  });

  it('a reserve for the holding task returns reserved again', async () => {
    const { user: u, chatA } = names();
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    expect(await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ })).toEqual({ kind: 'reserved' });
    expect(await holder(u)).toMatchObject({ task_id: TASK_ID });
  });

  it('a reserve while a live task holds the reservation returns busy', async () => {
    const { user: u, chatA, chatB } = names();
    await seedChatTask(chatA, TASK_ID, LIVE);
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    expect(await user(u).reserveTask({ task_id: TASK_B, chat_id: chatB, request_id: REQ })).toEqual({ kind: 'busy' });
    expect(await holder(u)).toMatchObject({ task_id: TASK_ID, chat_id: chatA });
  });

  it('a reserve takes over when the holding task is final', async () => {
    const { user: u, chatA, chatB } = names();
    await seedChatTask(chatA, TASK_ID, FINAL);
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    expect(await user(u).reserveTask({ task_id: TASK_B, chat_id: chatB, request_id: REQ })).toEqual({ kind: 'reserved' });
    expect(await holder(u)).toMatchObject({ task_id: TASK_B, chat_id: chatB });
  });

  it('a reserve takes over when the holding chat has no task row', async () => {
    const { user: u, chatA, chatB } = names();
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    expect(await user(u).reserveTask({ task_id: TASK_B, chat_id: chatB, request_id: REQ })).toEqual({ kind: 'reserved' });
    expect(await holder(u)).toMatchObject({ task_id: TASK_B });
  });

  it('a probe that times out answers busy', async () => {
    const { user: u, chatA, chatB } = names();
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    const out = await runInDurableObject(user(u), async (_, ctx) => {
      const hang = reserveFor(ctx, { task_id: TASK_B, chat_id: chatB, request_id: REQ }, () => new Promise<boolean>(() => {}), 30);
      const fail = reserveFor(ctx, { task_id: TASK_C, chat_id: chatB, request_id: REQ }, async () => { throw new Error('probe failed'); }, 30);
      return Promise.all([hang, fail]);
    });
    expect(out).toEqual([{ kind: 'busy' }, { kind: 'busy' }]);
    expect(await holder(u)).toMatchObject({ task_id: TASK_ID });
  });

  it('a takeover replaces only the holder that the probe saw', async () => {
    const { user: u, chatA, chatB } = names();
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    const out = await runInDurableObject(user(u), async (_, ctx) => reserveFor(ctx, { task_id: TASK_B, chat_id: chatB, request_id: REQ }, async () => {
      ctx.storage.sql.exec('UPDATE task_reservation SET task_id = ?', TASK_C);
      return false;
    }, 1000));
    expect(out).toEqual({ kind: 'busy' });
    expect(await holder(u)).toMatchObject({ task_id: TASK_C });
  });

  it('the singleton row refuses a second reservation row', async () => {
    const { user: u, chatA, chatB } = names();
    await seedChatTask(chatA, TASK_ID, LIVE);
    await seedChatTask(chatB, TASK_B, LIVE);
    const out = await Promise.all([
      user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ }),
      user(u).reserveTask({ task_id: TASK_B, chat_id: chatB, request_id: REQ }),
    ]);
    const rows = await runInDurableObject(user(u), async (_, ctx) => ctx.storage.sql.exec('SELECT task_id FROM task_reservation').toArray());
    expect(out.map((r) => r.kind).sort()).toEqual(['busy', 'reserved']);
    expect(rows).toEqual([{ task_id: out[0]?.kind === 'reserved' ? TASK_ID : TASK_B }]);
  });

  it('release deletes only the matching task_id', async () => {
    const { user: u, chatA } = names();
    await user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ });
    await user(u).releaseTask(TASK_B);
    expect(await holder(u)).toMatchObject({ task_id: TASK_ID });
    await user(u).releaseTask(TASK_ID);
    expect(await holder(u)).toBeNull();
    await user(u).releaseTask(TASK_ID);
    expect(await holder(u)).toBeNull();
  });

  it('two chats that probe each other at the same time both finish', async () => {
    const { user: u, chatA, chatB } = names();
    await seedChatTask(chatA, TASK_ID, LIVE);
    await seedChatTask(chatB, TASK_B, LIVE);
    await user(u).reserveTask({ task_id: TASK_B, chat_id: chatB, request_id: REQ });
    const fromA = runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(chatA)), async () =>
      user(u).reserveTask({ task_id: TASK_ID, chat_id: chatA, request_id: REQ }));
    const fromB = runInDurableObject(env.CHAT_DO.get(env.CHAT_DO.idFromName(chatB)), async () =>
      user(u).reserveTask({ task_id: TASK_C, chat_id: chatB, request_id: REQ }));
    const timeout = new Promise<'deadlock'>((resolve) => setTimeout(() => resolve('deadlock'), 2500));
    expect(await Promise.race([Promise.all([fromA, fromB]), timeout])).toEqual([{ kind: 'busy' }, { kind: 'busy' }]);
    expect(await holder(u)).toMatchObject({ task_id: TASK_B });
  });
});

describe('ChatDO.taskHoldsReservation (node 14 Q4)', () => {
  it('is true only for a task row in a lock-holding status', async () => {
    const { chatA, chatB } = names();
    await seedChatTask(chatA, TASK_ID, LIVE);
    await seedChatTask(chatB, TASK_ID, FINAL);
    const stub = (name: string) => env.CHAT_DO.get(env.CHAT_DO.idFromName(name));
    expect(await stub(chatA).taskHoldsReservation(TASK_ID)).toBe(true);
    expect(await stub(chatA).taskHoldsReservation(TASK_B)).toBe(false);
    expect(await stub(chatB).taskHoldsReservation(TASK_ID)).toBe(false);
  });
});

afterEach(() => vi.restoreAllMocks());

async function requestStart(client: Client, task: StartedTask): Promise<Record<string, unknown>> {
  const before = client.frames.length;
  client.send(taskStart(task));
  await client.waitFor(() => client.frames.slice(before).some((f) => f['type'] === 'task_start_granted' || f['type'] === 'error'));
  return client.frames.slice(before).find((f) => f['type'] === 'task_start_granted' || f['type'] === 'error')!;
}

describe('one lock-holding task per user (node 14 Q4, Notion test 3)', () => {
  it('a second task for the same user is refused with task_busy while one runs', async () => {
    const { id: chatX, user: owner } = fresh();
    const { id: chatY } = fresh();
    await buyingChat(chatX, owner);
    await buyingChat(chatY, owner);
    const phoneX = await phone(chatX, owner);
    const phoneY = await phone(chatY, owner);
    const taskX = await startTask(chatX, owner);
    const taskY = await startTask(chatY, owner);
    expect(await requestStart(phoneX, taskX)).toMatchObject({ type: 'task_start_granted', task_id: taskX.task?.task_id });
    const refused = await requestStart(phoneY, taskY);
    expect(refused).toMatchObject({ type: 'error', code: 'task_busy', request_id: taskStart(taskY).request_id });
    expect((await taskOf(chatY, taskY.task!.task_id))?.grant_request_id).toBeNull();
    expect(await reservationOf(owner)).toEqual({ task_id: taskX.task?.task_id });
  });

  it('two chats of one user that send task_start at the same time get exactly one grant', async () => {
    const { id: chatX, user: owner } = fresh();
    const { id: chatY } = fresh();
    await buyingChat(chatX, owner);
    await buyingChat(chatY, owner);
    const phoneX = await phone(chatX, owner);
    const phoneY = await phone(chatY, owner);
    const taskX = await startTask(chatX, owner);
    const taskY = await startTask(chatY, owner);
    const replies = await Promise.all([requestStart(phoneX, taskX), requestStart(phoneY, taskY)]);
    const granted = replies.filter((reply) => reply['type'] === 'task_start_granted');
    const refused = replies.filter((reply) => reply['type'] === 'error');
    expect(granted).toHaveLength(1);
    expect(refused).toEqual([expect.objectContaining({ code: 'task_busy' })]);
    const winner = String(granted[0]?.['task_id']);
    expect(await reservationOf(owner)).toEqual({ task_id: winner });
    const rows = [await taskOf(chatX, taskX.task!.task_id), await taskOf(chatY, taskY.task!.task_id)];
    expect(rows.filter((row) => row?.grant_request_id !== null).map((row) => row?.task_id)).toEqual([winner]);
  });

  it('after the first task aborts and its release drains, the same request is granted', async () => {
    const { id: chatX, user: owner } = fresh();
    const { id: chatY } = fresh();
    await buyingChat(chatX, owner);
    await buyingChat(chatY, owner);
    const phoneX = await phone(chatX, owner);
    const phoneY = await phone(chatY, owner);
    const taskX = await startTask(chatX, owner);
    const taskY = await startTask(chatY, owner);
    await requestStart(phoneX, taskX);
    expect(await requestStart(phoneY, taskY)).toMatchObject({ code: 'task_busy' });
    await inChat(chatX, async (ctx) => {
      new TaskStore(ctx.storage).apply(taskX.task!.task_id, { type: 'stopped' }, Date.now());
      await drainReleases(ctx, env, Date.now());
    });
    expect(await reservationOf(owner)).toBeNull();
    expect(await requestStart(phoneY, taskY)).toMatchObject({ type: 'task_start_granted', task_id: taskY.task?.task_id, replayed: false });
    expect(await reservationOf(owner)).toEqual({ task_id: taskY.task?.task_id });
  });
});
