import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  AuthError,
  bearerToken,
  checkSharedSecret,
  PROXY_SECRET_HEADER,
  requireChatId,
  requireUserId,
} from './auth';
import type { UserChat } from './database/schemas/user';
import type {
  ChatAccessResult,
  CloneIntoResult,
  GetHistoryResult,
  GetTitleResult,
} from './durable-objects/chat';
import { handleRagQuery, handleRagUpload } from './rag/http';
import { DIRECT_WS_PATH } from './direct/request';
import { handleDirectChatWs } from './direct/route';
import { isTempUser } from './sharing';
import { logEvent } from './llm/log';

export { ChatDO } from './durable-objects/chat';
export { UserDO } from './durable-objects/user';

const app = new Hono<{ Bindings: Env }>();

type AppContext = Context<{ Bindings: Env }>;

interface ChatGetParams {
  chatId: string;
  userId: string;
}

interface ChatHistoryReader {
  getHistory(viewer_user_id: string): Promise<GetHistoryResult>;
}

interface ChatTitleReader {
  getTitle(viewer_user_id: string): Promise<GetTitleResult>;
}

interface ChatAccessReader extends ChatHistoryReader, ChatTitleReader {
  getAccess(viewer_user_id: string): Promise<ChatAccessResult>;
  cloneInto(viewer_user_id: string): Promise<CloneIntoResult>;
}

interface ChatAssociation {
  old_chat_id: string;
  new_chat_id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

async function readJsonRecord(c: AppContext): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await c.req.raw.clone().json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function requireUserIdFromRequest(c: AppContext): Promise<string> {
  const url = new URL(c.req.url);
  const fromQuery = nonEmptyString(url.searchParams.get('user_id'));
  if (fromQuery !== undefined) return fromQuery;

  const body = await readJsonRecord(c);
  const fromBody = nonEmptyString(body?.['user_id']);
  if (fromBody !== undefined) return fromBody;
  const fromAssociateBody = nonEmptyString(body?.['new_user_id']);
  if (fromAssociateBody !== undefined) return fromAssociateBody;

  throw new AuthError('missing user_id');
}

async function requireChatGetParams(c: AppContext): Promise<ChatGetParams> {
  const url = new URL(c.req.url);
  const body = c.req.method === 'GET' ? null : await readJsonRecord(c);

  const userId = nonEmptyString(url.searchParams.get('user_id'))
    ?? nonEmptyString(body?.['user_id']);
  const chatId = nonEmptyString(url.searchParams.get('chat_id'))
    ?? nonEmptyString(body?.['chat_id']);

  if (userId === undefined) throw new AuthError('missing user_id');
  if (chatId === undefined) throw new AuthError('missing chat_id');
  return { userId, chatId };
}

function msEpochToIso(ts: number): string {
  return new Date(ts).toISOString();
}

function needsTitleBackfill(title: string | null): boolean {
  return title === null || title.trim().length === 0;
}

async function listChatsWithBackfilledTitles(
  c: AppContext,
  userId: string,
): Promise<UserChat[]> {
  const userStub = c.env.USER_DO.get(c.env.USER_DO.idFromName(userId));
  const chats = await userStub.listChats();

  return Promise.all(chats.map(async (chat) => {
    if (!needsTitleBackfill(chat.title)) return chat;

    const chatStub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chat.chat_id)) as unknown as ChatTitleReader;
    const titleResult = await chatStub.getTitle(userId);
    if (!titleResult.ok || titleResult.title === null || titleResult.title === undefined) return chat;

    await userStub.addChat(chat.chat_id, {
      title: titleResult.title,
      last_msg_at: chat.last_msg_at,
    });
    return { ...chat, title: titleResult.title };
  }));
}

async function handleChatGet(c: AppContext): Promise<Response> {
  const { chatId, userId } = await requireChatGetParams(c);
  const stub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId)) as unknown as ChatAccessReader;
  const result = await stub.getHistory(userId);
  if (result.ok && result.version !== undefined && result.messages !== undefined) {
    return c.json({ version: result.version, messages: result.messages });
  }

  if (result.reason === 'not_owner') {
    const access = await stub.getAccess(userId);
    if (access.kind === 'shared_temp') {
      const shared = await stub.getHistory(access.owner_user_id);
      if (shared.ok && shared.version !== undefined && shared.messages !== undefined) {
        return c.json({ version: shared.version, messages: shared.messages });
      }
      if (shared.reason === 'not_found' || shared.reason === undefined) {
        return c.json({ error: 'unknown_chat' }, 404);
      }
    }
  }

  if (result.reason === 'not_found' || result.reason === undefined) {
    return c.json({ error: 'unknown_chat' }, 404);
  }
  return c.json({ error: 'not_owner' }, 403);
}

async function cloneTempChat(
  c: AppContext,
  sourceChatId: string,
  oldUserId: string,
  newUserId: string,
): Promise<ChatAssociation | null> {
  const sourceStub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(sourceChatId)) as unknown as ChatAccessReader;
  const access = await sourceStub.getAccess(newUserId);
  if (access.kind !== 'shared_temp' || access.owner_user_id !== oldUserId) return null;

  const cloned = await sourceStub.cloneInto(newUserId);
  if (!cloned.ok) return null;
  return { old_chat_id: sourceChatId, new_chat_id: cloned.chat_id };
}

async function handleChatAssociate(c: AppContext): Promise<Response> {
  const body = await readJsonRecord(c);
  const oldUserId = nonEmptyString(body?.['old_user_id']);
  const newUserId = nonEmptyString(body?.['new_user_id']);

  if (oldUserId === undefined || newUserId === undefined) {
    return c.json({ error: 'old_user_id and new_user_id required' }, 400);
  }
  if (!isTempUser(oldUserId)) {
    return c.json({ error: 'old_user_id must be a temp user' }, 400);
  }
  if (isTempUser(newUserId)) {
    return c.json({ error: 'new_user_id must be a signed-in user' }, 400);
  }

  const sourceUserStub = c.env.USER_DO.get(c.env.USER_DO.idFromName(oldUserId));
  const sourceChats = await sourceUserStub.listChats();
  const chats: ChatAssociation[] = [];

  for (const sourceChat of sourceChats) {
    const cloned = await cloneTempChat(c, sourceChat.chat_id, oldUserId, newUserId);
    if (cloned !== null) chats.push(cloned);
  }

  return c.json({ migrated: chats.length, chats });
}

async function routeChatWebSocket(c: AppContext, userId: string, chatId: string): Promise<Response> {
  const sourceStub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId)) as unknown as ChatAccessReader;
  const access = await sourceStub.getAccess(userId);

  if (access.kind === 'private') {
    return c.json({ error: 'not_owner' }, 403);
  }

  if (access.kind !== 'shared_temp') {
    const stub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId));
    return stub.fetch(c.req.raw);
  }

  // No KV_SHARES write here: the source temp chat's owner mapping was already
  // written at creation (ChatDO.fetch), and cloneInto writes the fork's mapping.
  const cloned = await sourceStub.cloneInto(userId);

  if (!cloned.ok) {
    if (cloned.reason === 'not_found') return c.json({ error: 'unknown_chat' }, 404);
    return c.json({ error: 'not_owner' }, 403);
  }

  const url = new URL(c.req.url);
  url.searchParams.set('chat_id', cloned.chat_id);
  url.searchParams.set('announce_chat_meta', '1');
  if (cloned.title !== null) url.searchParams.set('announce_title', cloned.title);
  const forkedRequest = new Request(url.toString(), c.req.raw);
  const forkedStub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(cloned.chat_id));
  return forkedStub.fetch(forkedRequest);
}

// Translate AuthError to 400 globally.
app.onError((err, c) => {
  if (err instanceof AuthError) return c.text(err.message, 400);
  logEvent('unhandled_error', { code: err instanceof Error ? err.name : 'unknown' });
  return c.text('internal error', 500);
});

app.get('/', (c) => c.text('kyaloon-ai foundation up'));

// Spec 1: the native direct chat socket. It checks the Supabase token itself and never takes the proxy secret.
// Its path is outside /chat/*, so the shared-secret gate below does not apply to it.
app.get(DIRECT_WS_PATH, (c) => handleDirectChatWs(c.req.raw, c.env));

type WorkerSecretName = 'PROXY_SHARED_SECRET' | 'RAG_ADMIN_TOKEN';

function requireSharedSecret(
  secretName: WorkerSecretName,
  readProvided: (c: AppContext) => string | null,
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const check = await checkSharedSecret(readProvided(c), c.env[secretName]);
    if (check === 'ok') return next();
    if (check === 'missing_config') {
      console.error(JSON.stringify({ event: 'auth_misconfigured', secret: secretName }));
      return c.text('internal error', 500);
    }
    return c.text('unauthorized', 401);
  };
}

// Shared-secret gates. They run before the throttle middleware, so a caller
// without the secret cannot spend another user's throttle quota. `/chat/*`
// also matches the bare `/chat` WS upgrade. `GET /` stays public.
app.use('/chat/*', requireSharedSecret(
  'PROXY_SHARED_SECRET',
  (c) => c.req.header(PROXY_SECRET_HEADER) ?? null,
));
app.use('/rag/*', requireSharedSecret(
  'RAG_ADMIN_TOKEN',
  (c) => bearerToken(c.req.header('authorization')),
));

// Throttle middleware for everything under /chat/* INCLUDING the WS upgrade.
// Per master spec §10: Worker checks throttle before forwarding any HTTP
// control endpoint OR the WS upgrade. ChatDO ALSO checks per-frame on
// `user_msg` (two-tier; single counter in UserDO). Trade-off: a throttled
// user can't reconnect a dropped WS until the window clears — accepted
// until/unless we get user reports of legitimate reconnects being blocked.
app.use('/chat/*', async (c, next) => {
  const userId = await requireUserIdFromRequest(c);
  const result = await c.env.USER_DO.get(c.env.USER_DO.idFromName(userId)).checkThrottle();
  if (!result.ok) return c.text('rate_limited', 429);
  return next();
});

app.get('/chat/list', async (c) => {
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const chats = await listChatsWithBackfilledTitles(c, userId);
  return c.json(chats);
});

app.get('/chat/history', async (c) => {
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const chats = await listChatsWithBackfilledTitles(c, userId);
  return c.json({
    conversations: chats.map((chat) => ({
      chat_id: chat.chat_id,
      user_id: userId,
      version: 0,
      title: chat.title,
      created_at: msEpochToIso(chat.created_at),
      updated_at: msEpochToIso(chat.last_msg_at),
    })),
  });
});

app.get('/chat/get', handleChatGet);
app.post('/chat/get', handleChatGet);
app.post('/chat/associate', handleChatAssociate);

app.post('/chat/delete', async (c) => {
  const url = new URL(c.req.url);
  requireUserId(url);
  requireChatId(url);
  // Phase 5+ implements; placeholder.
  return c.body(null, 204);
});

app.get('/rag/query', (c) => handleRagQuery(c.req.raw, c.env));
app.post('/rag/upload', (c) => handleRagUpload(c.req.raw, c.env));

// WebSocket upgrade — forwards to the ChatDO. ChatDO reads user_id from the URL.
app.get('/chat', async (c) => {
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const chatId = requireChatId(url);
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.text('expected websocket upgrade', 426);
  }
  return routeChatWebSocket(c, userId, chatId);
});

export default app satisfies ExportedHandler<Env>;
