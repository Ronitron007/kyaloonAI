import { Hono, type Context } from 'hono';
import { AuthError, requireChatId, requireUserId } from './auth';
import type { UserChat } from './database/schemas/user';
import type {
  ChatAccessResult,
  GetHistoryResult,
  GetTitleResult,
} from './durable-objects/chat';
import { handleRagQuery, handleRagUpload } from './rag/http';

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

  if (result.reason === 'not_found' || result.reason === undefined) {
    return c.json({ error: 'unknown_chat' }, 404);
  }
  return c.json({ error: 'not_owner' }, 403);
}

async function routeChatWebSocket(c: AppContext, userId: string, chatId: string): Promise<Response> {
  const sourceStub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId)) as unknown as ChatAccessReader;
  const access = await sourceStub.getAccess(userId);

  if (access.kind === 'private') {
    return c.json({ error: 'not_owner' }, 403);
  }

  const stub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId));
  return stub.fetch(c.req.raw);
}

// Translate AuthError to 400 globally.
app.onError((err, c) => {
  if (err instanceof AuthError) return c.text(err.message, 400);
  console.error('unhandled error', err);
  return c.text('internal error', 500);
});

app.get('/', (c) => c.text('kyaloon-ai foundation up'));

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
