import { Hono } from 'hono';
import type { Env } from './env';
import { guildIds, snowflake } from './policy';
import { serveSite } from './site-platform';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.json({ status: 'ok' }));

app.get('/sites/:name', (c) => serveSite(c.env, c.req.param('name')));

app.post('/admin/gateway/:action', async (c) => {
  const { env } = c;
  const secret = env.GATEWAY_ADMIN_SECRET;
  if (
    !secret ||
    secret.length < 32 ||
    !env.DISCORD_BOT_TOKEN ||
    secret === env.DISCORD_BOT_TOKEN
  ) {
    return c.text('Not configured', 503);
  }
  if (c.req.header('authorization') !== `Bearer ${secret}`) {
    return c.text('Unauthorized', 401);
  }
  const gateway = env.DISCORD_GATEWAY.getByName('default');
  switch (c.req.param('action')) {
    case 'status':
      return c.json(await gateway.status());
    case 'stop':
      return c.json(await gateway.stop());
    case 'start':
      if (
        !snowflake(env.DISCORD_APPLICATION_ID) ||
        !guildIds(env).every((id) => snowflake(id)) ||
        (env.DISCORD_OWNER_ID && !snowflake(env.DISCORD_OWNER_ID)) ||
        !env.LOADER ||
        !env.AI
      ) {
        return c.text('Not configured', 503);
      }
      return c.json(await gateway.start());
    default:
      return c.notFound();
  }
});

app.onError(() => new Response('Gateway unavailable', { status: 503 }));

export default app;
