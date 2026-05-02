import { Hono } from 'hono';
import { AuthError, requireChatId, requireUserId } from './auth';

export { ChatDO } from './durable-objects/chat';
export { UserDO } from './durable-objects/user';

const app = new Hono<{ Bindings: Env }>();

// Translate AuthError to 400 globally.
app.onError((err, c) => {
  if (err instanceof AuthError) return c.text(err.message, 400);
  console.error('unhandled error', err);
  return c.text('internal error', 500);
});

app.get('/', (c) => c.text('kyaloon-ai foundation up'));

// Throttle middleware for HTTP control endpoints. WS upgrade is excluded —
// ChatDO enforces per-frame instead (see src/durable-objects/chat.ts).
app.use('/chat/*', async (c, next) => {
  if (c.req.path === '/chat') return next();
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const result = await c.env.USER_DO.get(c.env.USER_DO.idFromName(userId)).checkThrottle();
  if (!result.ok) return c.text('rate_limited', 429);
  return next();
});

app.get('/chat/list', async (c) => {
  const url = new URL(c.req.url);
  const userId = requireUserId(url);
  const stub = c.env.USER_DO.get(c.env.USER_DO.idFromName(userId));
  const chats = await stub.listChats();
  return c.json(chats);
});

app.get('/chat/get', async (c) => {
  const url = new URL(c.req.url);
  requireUserId(url);
  requireChatId(url);
  // Phase 5 (KYA-74) implements real history read; placeholder for now.
  return c.json({ messages: [] });
});

app.post('/chat/delete', async (c) => {
  const url = new URL(c.req.url);
  requireUserId(url);
  requireChatId(url);
  // Phase 5+ implements; placeholder.
  return c.body(null, 204);
});

// WebSocket upgrade — forwards to the ChatDO. ChatDO reads user_id from the URL.
app.get('/chat', async (c) => {
  const url = new URL(c.req.url);
  void requireUserId(url);
  const chatId = requireChatId(url);
  if (c.req.header('Upgrade') !== 'websocket') {
    return c.text('expected websocket upgrade', 426);
  }
  const stub = c.env.CHAT_DO.get(c.env.CHAT_DO.idFromName(chatId));
  return stub.fetch(c.req.raw);
});

export default app satisfies ExportedHandler<Env>;
