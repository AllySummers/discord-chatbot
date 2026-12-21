import { Hono } from 'hono';
import type { Env } from './env';
import { modelConfigured } from './model';
import { channelIds, snowflake } from './policy';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.json({ status: 'ok' }));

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
    case 'start': {
      const allowed = channelIds(env.DISCORD_CHANNEL_IDS);
      if (
        !snowflake(env.DISCORD_APPLICATION_ID) ||
        !snowflake(env.DISCORD_GUILD_ID) ||
        (env.DISCORD_OWNER_ID && !snowflake(env.DISCORD_OWNER_ID)) ||
        !allowed.length ||
        !allowed.every((id) => snowflake(id)) ||
        ![
          ...channelIds(env.DISCORD_SHARED_CHANNEL_IDS),
          ...channelIds(env.DISCORD_AMBIENT_CHANNEL_IDS),
        ].every((id) => allowed.includes(id)) ||
        !env.LOADER ||
        !modelConfigured(env)
      ) {
        return c.text('Not configured', 503);
      }
      return c.json(await gateway.start());
    }
    default:
      return c.notFound();
  }
});

app.onError(() => new Response('Gateway unavailable', { status: 503 }));

export default app;
