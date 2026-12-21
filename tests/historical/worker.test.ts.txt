import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import app from '../src/app';
import type { Env } from '../src/env';

const admin = 'a'.repeat(32);
const makeEnv = () => {
  const start = vi.fn<() => Promise<{ status: string }>>(async () => ({
    status: 'connecting',
  }));
  const gateway = {
    start,
    status: vi.fn<() => Promise<{ status: string }>>(async () => ({
      status: 'disconnected',
    })),
    stop: vi.fn<() => Promise<{ status: string }>>(async () => ({
      status: 'stopped',
    })),
  };
  const namespace = (stub: unknown) => ({
    idFromName: () => 'id',
    get: () => stub,
  });
  return {
    start,
    env: {
      GATEWAY_ADMIN_SECRET: admin,
      DISCORD_BOT_TOKEN: 'bot-token',
      DISCORD_APPLICATION_ID: 'app',
      DISCORD_GUILD_ID: 'guild',
      PUBLIC_BASE_URL: 'https://example.com',
      DISCORD_GATEWAY: namespace(gateway),
    } as unknown as Env,
  };
};

describe('worker routes', () => {
  it('dispatches signed Anthropic events but rejects a tampered body', async () => {
    const { env } = makeEnv();
    const rawKey = Buffer.alloc(32, 1);
    const onSessionEvent = vi
      .fn<(id: string, deleted: boolean) => Promise<boolean>>()
      .mockResolvedValue(true);
    const getByName = vi.fn<
      (name: string) => { onSessionEvent: typeof onSessionEvent }
    >(() => ({ onSessionEvent }));
    const channelLookup = vi
      .fn<() => Promise<string | undefined>>()
      .mockResolvedValue('guild:channel');
    const clear = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const getRoute = vi.fn<
      (name: string) => { channel: typeof channelLookup; clear: typeof clear }
    >(() => ({ channel: channelLookup, clear }));
    Object.assign(env, {
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_WEBHOOK_SIGNING_KEY: `whsec_${rawKey.toString('base64')}`,
      CONVERSATIONS: { getByName },
      SESSION_ROUTES: { getByName: getRoute },
    });
    const body = JSON.stringify({
      type: 'event',
      data: { type: 'session.deleted', session_id: 'session' },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', rawKey)
      .update(`event.${timestamp}.${body}`)
      .digest('base64');
    const headers = {
      'webhook-id': 'event',
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${signature}`,
    };
    const request = (payload: string) =>
      app.request(
        '/webhooks/anthropic',
        { method: 'POST', headers, body: payload },
        env,
      );
    expect(
      (await request(body.replace('deleted', 'status_idled'))).status,
    ).toBe(400);
    expect(getByName).not.toHaveBeenCalled();
    expect((await request(body)).status).toBe(204);
    expect(getByName).toHaveBeenCalledExactlyOnceWith('guild:channel');
    expect(onSessionEvent).toHaveBeenCalledExactlyOnceWith('session', true);
    expect(getRoute).toHaveBeenCalledExactlyOnceWith('session:session');
    expect(clear).toHaveBeenCalledOnce();
    onSessionEvent.mockResolvedValueOnce(false);
    expect((await request(body)).status).toBe(503);
    expect(clear).toHaveBeenCalledOnce();
    channelLookup.mockResolvedValueOnce(undefined);
    expect((await request(body)).status).toBe(204);
    expect(onSessionEvent).toHaveBeenCalledTimes(2);
  });

  it('exposes health and no generic gateway controls', async () => {
    const health = await app.request('/health');
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'ok' });
    expect(
      (await app.request('/gateway/start', { method: 'POST' })).status,
    ).toBe(404);
  });

  it('protects gateway controls and exposes no gateway injection endpoint', async () => {
    const { env, start } = makeEnv();
    expect(
      (await app.request('/internal/gateway', { method: 'POST' }, env)).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          '/admin/gateway/start',
          { method: 'POST', headers: { authorization: 'Bearer wrong' } },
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
    expect(start).toHaveBeenCalledExactlyOnceWith();
    env.GATEWAY_ADMIN_SECRET = env.DISCORD_BOT_TOKEN;
    expect(
      (await app.request('/admin/gateway/start', { method: 'POST' }, env))
        .status,
    ).toBe(503);
  });
});
