import { describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import type { Env } from '../src/env';

const admin = 'a'.repeat(32);
const bridge = 'b'.repeat(32);
const makeEnv = () => {
  const receive = vi.fn(async () => 204);
  const start = vi.fn(async () => ({ status: 'connecting' }));
  const gateway = {
    start,
    status: vi.fn(async () => ({ status: 'disconnected' })),
    disconnect: vi.fn(),
  };
  const namespace = (stub: unknown) => ({
    idFromName: () => 'id',
    get: () => stub,
  });
  return {
    receive,
    start,
    env: {
      GATEWAY_ADMIN_SECRET: admin,
      GATEWAY_BRIDGE_SECRET: bridge,
      DISCORD_BOT_TOKEN: 'bot-token',
      DISCORD_APPLICATION_ID: 'app',
      DISCORD_GUILD_ID: 'guild',
      DISCORD_CHANNEL_IDS: 'channel',
      PUBLIC_BASE_URL: 'https://example.com',
      INGRESS: namespace({ receive }),
      DISCORD_GATEWAY: namespace(gateway),
    } as unknown as Env,
  };
};

describe('worker routes', () => {
  it('exposes health and no generic gateway controls', async () => {
    const health = await app.request('/health');
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'ok' });
    expect(
      (await app.request('/gateway/start', { method: 'POST' })).status,
    ).toBe(404);
  });

  it('requires independent secrets before forwarding or starting the gateway', async () => {
    const { env, receive, start } = makeEnv();
    const body = JSON.stringify({ type: 'GATEWAY_MESSAGE_CREATE', data: {} });
    const request = (secret: string) => ({
      method: 'POST',
      headers: {
        'x-discord-gateway-token': secret,
        'content-length': String(body.length),
      },
      body,
    });
    expect(
      (await app.request('/internal/gateway', request('wrong'), env)).status,
    ).toBe(401);
    expect(
      (await app.request('/internal/gateway', request(bridge), env)).status,
    ).toBe(204);
    expect(receive).toHaveBeenCalledOnce();
    expect(
      (
        await app.request(
          '/admin/gateway/start',
          { method: 'POST', headers: { authorization: `Bearer ${bridge}` } },
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(
          '/admin/gateway/start',
          { method: 'POST', headers: { authorization: `Bearer ${admin}` } },
          env,
        )
      ).status,
    ).toBe(200);
    expect(start).toHaveBeenCalledWith({
      botToken: 'bot-token',
      webhookSecret: bridge,
      webhookUrl: 'https://example.com/internal/gateway',
    });
    env.GATEWAY_BRIDGE_SECRET = env.GATEWAY_ADMIN_SECRET;
    expect(
      (await app.request('/internal/gateway', request(admin), env)).status,
    ).toBe(503);
  });

  it('rejects large bodies before calling ingress', async () => {
    const { env, receive } = makeEnv();
    const result = await app.request(
      '/internal/gateway',
      {
        method: 'POST',
        headers: {
          'x-discord-gateway-token': bridge,
          'content-length': '200000',
        },
        body: '{}',
      },
      env,
    );
    expect(result.status).toBe(413);
    expect(receive).not.toHaveBeenCalled();
  });
});
