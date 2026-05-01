import { DurableObject } from 'cloudflare:workers';

export class UserDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // migrate() will be added in Phase 2
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response('user-do alive', { status: 200 });
  }
}
