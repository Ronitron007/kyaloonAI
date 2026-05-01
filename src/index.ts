export { ChatDO } from './durable-objects/chat';
export { UserDO } from './durable-objects/user';

export default {
  async fetch(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    return new Response('kyaloon-ai foundation up', { status: 200 });
  },
} satisfies ExportedHandler<Env>;
