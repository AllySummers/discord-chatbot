import Anthropic from '@anthropic-ai/sdk';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from './env';

const app = new Hono<{ Bindings: Env }>();

app.get('/health', (c) => c.json({ status: 'ok' }));

app.post('/webhooks/anthropic', bodyLimit({ maxSize: 16_384 }), async (c) => {
  const key = c.env.ANTHROPIC_WEBHOOK_SIGNING_KEY;
  if (!key) {
    return c.text('Not configured', 503);
  }
  const client = new Anthropic({ apiKey: c.env.ANTHROPIC_API_KEY });
  const body = await c.req.text();
  let event: Anthropic.Beta.Webhooks.BetaWebhookEvent;
  try {
    event = client.beta.webhooks.unwrap(body, { headers: c.req.header(), key });
  } catch {
    return c.text('Invalid webhook', 400);
  }
  if (event?.type !== 'event' || !event.data?.type) {
    return c.text('Invalid webhook', 400);
  }
  const { data } = event;
  switch (data.type) {
    case 'session.status_idled':
    case 'session.status_terminated':
    case 'session.budget_reached':
    case 'session.deleted':
      break;
    default:
      return c.body(null, 204);
  }
  const sessionId = data.session_id ?? data.id;
  if (typeof sessionId !== 'string' || !sessionId) {
    return c.text('Invalid session', 400);
  }
  const channels = new Set(
    c.env.DISCORD_CHANNEL_IDS.split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  try {
    // The configured allowlist is small; each object checks its own session mapping.
    const results = await Promise.all(
      [...channels].map((id) =>
        c.env.CONVERSATIONS.getByName(
          `${c.env.DISCORD_GUILD_ID}:${id}`,
        ).onSessionEvent(sessionId, data.type === 'session.deleted'),
      ),
    );
    if (results.includes(false)) {
      return c.text('Retry later', 503);
    }
  } catch {
    console.error('cma: webhook dispatch failed');
    return c.text('Unavailable', 503);
  }
  return c.body(null, 204);
});

const configuredSecret = (value: string | undefined): value is string =>
  typeof value === 'string' && value.length >= 32;

const validSecrets = (env: Env): boolean =>
  configuredSecret(env.GATEWAY_ADMIN_SECRET) &&
  configuredSecret(env.GATEWAY_BRIDGE_SECRET) &&
  !!env.DISCORD_BOT_TOKEN &&
  env.GATEWAY_ADMIN_SECRET !== env.GATEWAY_BRIDGE_SECRET &&
  env.GATEWAY_ADMIN_SECRET !== env.DISCORD_BOT_TOKEN &&
  env.GATEWAY_BRIDGE_SECRET !== env.DISCORD_BOT_TOKEN;

app.post('/internal/gateway', async (c) => {
  if (!validSecrets(c.env)) {
    return c.text('Not configured', 503);
  }
  if (c.req.header('x-discord-gateway-token') !== c.env.GATEWAY_BRIDGE_SECRET) {
    return c.text('Unauthorized', 401);
  }
  const length = Number(c.req.header('content-length'));
  if (!Number.isFinite(length) || length <= 0 || length > 131_072) {
    return c.text('Invalid size', 413);
  }
  const reader = c.req.raw.body?.getReader();
  if (!reader) {
    return c.text('Invalid request', 400);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- intentional
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > 131_072) {
      // oxlint-disable-next-line no-await-in-loop -- intentional
      await reader.cancel();
      return c.text('Invalid size', 413);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const raw = new TextDecoder().decode(body);
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return c.text('Invalid request', 400);
  }
  try {
    const ingress = c.env.INGRESS.get(c.env.INGRESS.idFromName('default'));
    const status = await ingress.receive(event);
    return new Response(null, { status });
  } catch {
    console.error('discord-ingress: dispatch failed');
    return c.text('Unavailable', 503);
  }
});

app.post('/admin/gateway/:action', async (c) => {
  if (!validSecrets(c.env)) {
    return c.text('Not configured', 503);
  }
  if (
    c.req.header('authorization') !== `Bearer ${c.env.GATEWAY_ADMIN_SECRET}`
  ) {
    return c.text('Unauthorized', 401);
  }
  const gateway = c.env.DISCORD_GATEWAY.get(
    c.env.DISCORD_GATEWAY.idFromName('default'),
  );
  switch (c.req.param('action')) {
    case 'status':
      return c.json(await gateway.status());
    case 'stop':
      return c.json(await gateway.disconnect());
    case 'start': {
      if (
        !c.env.DISCORD_APPLICATION_ID ||
        !c.env.DISCORD_GUILD_ID ||
        !c.env.DISCORD_CHANNEL_IDS
      ) {
        return c.text('Not configured', 503);
      }
      let url: URL;
      try {
        url = new URL(c.env.PUBLIC_BASE_URL);
      } catch {
        return c.text('Not configured', 503);
      }
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      ) {
        return c.text('Not configured', 503);
      }
      const result = await gateway.start({
        botToken: c.env.DISCORD_BOT_TOKEN,
        webhookSecret: c.env.GATEWAY_BRIDGE_SECRET,
        webhookUrl: new URL('/internal/gateway', url).href,
      });
      return c.json(result, 'error' in result ? 503 : 200);
    }
    default:
      return c.notFound();
  }
});

export default app;
