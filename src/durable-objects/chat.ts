import { DurableObject } from 'cloudflare:workers';

export class ChatDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // migrate() will be added in Phase 2
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('chat-do alive', { status: 200 });
  }
}
