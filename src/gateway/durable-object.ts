// oxlint-disable no-await-in-loop
import { DurableObject } from 'cloudflare:workers';
import {
  GatewayOpcode,
  FORWARDED_EVENT_TYPES,
  type GatewayState,
  type GatewayStatus,
  type GatewayCredentials,
  type StoredCredentials,
  type ReconnectStrategy,
  type GatewayHello,
  type GatewayDispatch,
  type GatewayReady,
  type GatewayInvalidSession,
  type ForwardedGatewayEvent,
  type ForwardedEventType,
  type GatewayBotResponse,
} from './types';

const STATE_KEY = 'gateway_state';
const CREDENTIALS_KEY = 'credentials';
const FORWARD_FAILURES_KEY = 'forward_failures';

/** Discord Gateway API version */
const GATEWAY_VERSION = 10;

/** Discord Gateway Bot URL */
const GATEWAY_BOT_URL = 'https://discord.com/api/v10/gateway/bot';

/**
 * Maximum reconnect backoff in milliseconds (5 minutes). Prevents excessively
 * long waits after many consecutive failures.
 */
const MAX_BACKOFF_MS = 300_000;

/**
 * Maximum reconnects allowed within the rate limit window. Prevents runaway
 * reconnect loops from consuming resources.
 *
 * Note: This is an in-memory counter — it resets if the DO is evicted. The
 * persistent `reconnectAttempts` in storage provides the primary backoff
 * protection across evictions; this is a secondary defense against tight loops
 * within a single DO lifetime.
 */
const RECONNECT_RATE_LIMIT = 5;

/** Rate limit window in milliseconds (60 seconds). */
const RECONNECT_RATE_WINDOW_MS = 60_000;

/** Fallback alarm delay when alarm() catches an unexpected error (30s). */
const ALARM_FALLBACK_DELAY_MS = 30_000;

/** Maximum webhook forward attempts (initial + retries). */
const WEBHOOK_MAX_ATTEMPTS = 2;

/** Delay before retrying a failed webhook forward (ms). */
const WEBHOOK_RETRY_DELAY_MS = 1000;

/**
 * Close code used when intentionally restarting our own connection. Must be
 * client-valid: either 1000 or 3000-4999.
 */
const INTERNAL_RECONNECT_CLOSE_CODE = 3001;

/** Discord close codes that should not be retried. */
const NON_RECONNECTABLE_CLOSE_CODES = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);

/**
 * Discord close codes where the next reconnect should start a fresh session.
 * 4003 (Not authenticated) may indicate a previously invalidated session.
 */
const NON_RESUMABLE_CLOSE_CODES = new Set([4003, 4007, 4009]);

type ConnectInternalResult =
  | { ok: true }
  | { ok: false; error: string; retryScheduled: boolean };

/** Request only guild messages and their content for the test channel. */
// oxlint-disable-next-line no-bitwise
const GATEWAY_INTENTS = Math.trunc(1) | (1 << 9) | (1 << 15);

/**
 * Durable Object that maintains a persistent WebSocket connection to the
 * Discord Gateway and forwards events to a webhook endpoint.
 *
 * Designed for Cloudflare Workers where discord.js and `startGatewayListener()`
 * cannot run. Replaces both with pure Cloudflare APIs (fetch with WebSocket
 * upgrade, DO storage, alarms).
 *
 * Events are forwarded as HTTP POSTs with the `x-discord-gateway-token` header,
 * matching the format that `@chat-adapter/discord`'s `handleWebhook()` expects
 * from `startGatewayListener()`.
 *
 * @example
 *   ```typescript
 *   import { DiscordGatewayDO } from 'discord-gateway-cloudflare-do';
 *
 *   // Re-export so Cloudflare can find it
 *   export { DiscordGatewayDO };
 *   ```;
 */
// TEnv generic required by DurableObject base class but unused here.
export class DiscordGatewayDO<TEnv = unknown> extends DurableObject<TEnv> {
  /** In-memory WebSocket reference (lost on DO eviction, recovered via alarm) */
  private upstream: WebSocket | null = null;

  /** True when a close was intentionally initiated by disconnect() */
  private suppressReconnect = false;

  /** True when we already scheduled reconnect before a close event arrives */
  private reconnectPlanned = false;

  /** In-memory fast flag for terminal (non-reconnectable) gateway state */
  private reconnectDisabled = false;

  /** Sliding-window timestamps for reconnect rate limiting (in-memory only) */
  private reconnectTimestamps: number[] = [];

  /** Cached credentials (avoids storage reads on every message) */
  private cachedCredentials: StoredCredentials | null = null;

  /**
   * Sequential message processing queue. Prevents concurrent
   * handleGatewayMessage calls from racing on state updates (especially
   * sequence number writes during resume replays).
   */
  private messageQueue: Promise<void> = Promise.resolve();

  // -- Public RPC methods --------------------------------------------------

  /**
   * Connect to the Discord Gateway. Stores credentials and initiates the
   * WebSocket connection.
   *
   * The connection is established asynchronously — this method returns once the
   * WebSocket is opened, but the Discord READY handshake may still be in
   * progress. Poll `status()` to confirm the connection is fully established.
   *
   * @returns `{ status: "connecting" }` on success, `{ error: string }` on
   *   failure.
   */
  public async start(
    credentials: GatewayCredentials,
  ): Promise<{ status: 'connecting' } | { error: string }> {
    if (!credentials.botToken || !credentials.webhookUrl) {
      return { error: 'botToken and webhookUrl are required' };
    }
    if (
      !credentials.webhookSecret ||
      credentials.webhookSecret === credentials.botToken
    ) {
      return { error: 'an independent webhookSecret is required' };
    }

    // Validate webhookUrl is a valid HTTPS URL and safe target
    try {
      const parsed = new URL(credentials.webhookUrl);
      if (parsed.protocol !== 'https:') {
        return { error: 'webhookUrl must use HTTPS' };
      }
      if (parsed.username || parsed.password) {
        return { error: 'webhookUrl must not contain credentials' };
      }
      if (isPrivateHostname(parsed.hostname)) {
        return { error: 'webhookUrl host must be publicly routable' };
      }
    } catch {
      return { error: 'webhookUrl must be a valid URL' };
    }

    const stored: StoredCredentials = {
      botToken: credentials.botToken,
      webhookUrl: credentials.webhookUrl,
      webhookSecret: credentials.webhookSecret,
    };
    await this.ctx.storage.put(CREDENTIALS_KEY, stored);
    this.cachedCredentials = stored;

    // Explicit start() should clear terminal reconnect-disabled mode.
    const existingState = (await this.loadState()) ?? emptyState();
    existingState.reconnectDisabled = false;
    await this.saveState(existingState);
    this.reconnectDisabled = false;

    const result = await this.connectInternal();
    if (!result.ok && !result.retryScheduled) {
      return { error: result.error };
    }
    return { status: 'connecting' };
  }

  /**
   * Disconnect from the Discord Gateway. Closes the WebSocket and clears all
   * state.
   */
  public async disconnect(): Promise<{ status: 'disconnected' }> {
    await this.disconnectInternal();
    await this.ctx.storage.delete(CREDENTIALS_KEY);
    this.cachedCredentials = null;
    return { status: 'disconnected' };
  }

  /** Get the current Gateway connection status. */
  public async status(): Promise<GatewayStatus> {
    const state = await this.loadState();
    return {
      status: this.upstream
        ? 'connected'
        : state?.wsUrl
          ? 'connecting'
          : 'disconnected',
      connectedAt: state?.connectedAt ?? null,
      sequence: state?.sequence ?? null,
      reconnectAttempts: state?.reconnectAttempts ?? 0,
      forwardFailures:
        (await this.ctx.storage.get<number>(FORWARD_FAILURES_KEY)) ?? 0,
    };
  }

  /** Cloudflare alarms require finite integer epoch milliseconds. */
  private setAlarm = async (timestamp: number): Promise<void> => {
    if (!Number.isFinite(timestamp)) {
      throw new TypeError('invalid alarm timestamp');
    }
    await this.ctx.storage.setAlarm(Math.ceil(timestamp));
  };

  // -- DO alarm handler ----------------------------------------------------

  /**
   * Multi-purpose alarm handler:
   *
   * - Sends heartbeats at the configured interval
   * - Detects missed heartbeat acks and reconnects
   * - Handles reconnect backoff delays
   * - Recovers from DO eviction (lost WebSocket reference)
   * - Handles invalid session re-identify delays
   * - Handles delayed reconnects (from op 7 Reconnect)
   *
   * Wrapped in try/catch to prevent permanent alarm loss after 6 retries. Per
   * Cloudflare docs, alarm() is retried up to 6 times on uncaught exceptions.
   * After that, the alarm is permanently lost. We catch all errors and
   * reschedule a fallback alarm to ensure recovery.
   */
  public async alarm(): Promise<void> {
    try {
      await this.alarmInternal();
    } catch {
      console.error('discord-gateway: alarm handler failed');
      // Always reschedule — prevents permanent alarm loss after 6 retries
      await this.setAlarm(Date.now() + ALARM_FALLBACK_DELAY_MS);
    }
  }

  private alarmInternal = async (): Promise<void> => {
    // Immediate in-memory guard for races with terminal close handling.
    if (this.reconnectDisabled) {
      return;
    }

    const state = await this.loadState();

    // No state can still happen if an alarm was scheduled before state persisted.
    // If credentials exist, attempt a best-effort reconnect instead of no-oping.
    if (!state) {
      const creds = await this.loadCredentials();
      if (!creds) {
        return;
      }
      await this.connectInternal();
      return;
    }

    if (state.reconnectDisabled) {
      this.reconnectDisabled = true;
      await this.ctx.storage.deleteAlarm();
      return;
    }

    // Identify cooldown window from /gateway/bot session_start_limit.
    if (
      state.identifyCooldownUntil &&
      Date.now() < state.identifyCooldownUntil
    ) {
      await this.setAlarm(state.identifyCooldownUntil);
      return;
    }

    // No wsUrl means we're in a backoff period or delayed reconnect — reconnect now
    if (!state.wsUrl) {
      await this.connectInternal();
      return;
    }

    // DO was evicted and restarted — WebSocket reference lost
    // Reconnect to re-establish it (will resume if session is valid)
    if (!this.upstream) {
      console.warn(
        'discord-gateway: WebSocket reference lost (DO eviction); reconnecting',
      );
      // Keep resumable state (sessionId/sequence/resume URL) and reconnect.
      state.wsUrl = null;
      state.heartbeatIntervalMs = null;
      await this.saveState(state);
      await this.connectInternal();
      return;
    }

    // Heartbeat interval not set yet — this alarm was from an invalid
    // session delay. Re-identify/resume on the existing connection.
    if (!state.heartbeatIntervalMs) {
      await this.identifyOrResume(state);
      return;
    }

    // Check for missed heartbeat ack (2x interval threshold)
    const now = Date.now();
    const lastAck = state.lastHeartbeatAck ?? 0;
    if (now - lastAck > state.heartbeatIntervalMs * 2) {
      console.warn('discord-gateway: heartbeat missed; reconnecting');
      await this.reconnectWithBackoff();
      return;
    }

    // Send heartbeat and schedule the next one
    this.sendHeartbeat(state);
    await this.scheduleHeartbeat(state);
  };

  // -- Connection management -----------------------------------------------

  private connectInternal = async (): Promise<ConnectInternalResult> => {
    const state = (await this.loadState()) ?? emptyState();
    if (this.upstream) {
      return { ok: true };
    }

    if (state.reconnectDisabled) {
      return {
        ok: false,
        error: 'reconnect disabled after terminal close code',
        retryScheduled: false,
      };
    }

    const creds = await this.loadCredentials();
    if (!creds) {
      const error = 'no credentials stored; cannot connect';
      console.error(`discord-gateway: ${error}`);
      return { ok: false, error, retryScheduled: false };
    }

    const resumable = canResume(state);
    let gatewayUrl = resumable
      ? (state.resumeGatewayUrl ?? state.wsUrl)
      : state.wsUrl;

    if (!gatewayUrl) {
      const info = await this.getGatewayInfo(creds.botToken);
      if (!info.ok) {
        console.error('discord-gateway: failed to resolve gateway URL', {
          error: info.error,
          retryable: info.retryable,
          status: info.status,
        });
        if (info.retryable) {
          await this.reconnectWithBackoff({
            strategy: state.reconnectStrategy,
            reason: info.error,
          });
          return { ok: false, error: info.error, retryScheduled: true };
        }
        return { ok: false, error: info.error, retryScheduled: false };
      }

      gatewayUrl = info.url;
      if (info.sessionStartLimit) {
        state.sessionStartRemaining = info.sessionStartLimit.remaining;
        state.sessionStartResetAfterMs = info.sessionStartLimit.reset_after;
        state.sessionStartTotal = info.sessionStartLimit.total;
        state.sessionStartMaxConcurrency =
          info.sessionStartLimit.max_concurrency;
      }
    }

    const needsIdentify = !canResume(state);
    if (needsIdentify) {
      const now = Date.now();
      if (state.identifyCooldownUntil && now < state.identifyCooldownUntil) {
        await this.setAlarm(state.identifyCooldownUntil);
        return {
          ok: false,
          error: 'identify cooldown active',
          retryScheduled: true,
        };
      }

      if (
        state.sessionStartRemaining !== null &&
        state.sessionStartRemaining <= 0 &&
        state.sessionStartResetAfterMs &&
        state.sessionStartResetAfterMs > 0
      ) {
        state.identifyCooldownUntil = now + state.sessionStartResetAfterMs;
        state.wsUrl = null;
        await this.saveState(state);
        await this.setAlarm(state.identifyCooldownUntil);
        return {
          ok: false,
          error: 'session start limit exhausted; waiting for reset',
          retryScheduled: true,
        };
      }
    }

    state.wsUrl = gatewayUrl;
    state.heartbeatIntervalMs = null;
    state.lastHeartbeatAck = Date.now();
    state.connectedAt = new Date().toISOString();
    state.reconnectDisabled = false;
    await this.saveState(state);

    const openResult = await this.openWebSocket(gatewayUrl);
    if (!openResult.ok) {
      if (openResult.retryable) {
        await this.reconnectWithBackoff({
          strategy: state.reconnectStrategy,
          reason: openResult.error,
        });
      } else {
        state.wsUrl = null;
        await this.saveState(state);
      }
      return {
        ok: false,
        error: openResult.error,
        retryScheduled: openResult.retryable,
      };
    }

    return { ok: true };
  };

  private disconnectInternal = async (): Promise<void> => {
    if (this.upstream) {
      this.suppressReconnect = true;
      try {
        this.upstream.close(1000, 'client disconnect');
      } catch {
        /* already closed */
      }
      this.upstream = null;
    }
    await this.ctx.storage.delete(STATE_KEY);
    this.reconnectDisabled = false;
    // Cancel any pending alarm (heartbeat, backoff, etc.)
    await this.ctx.storage.deleteAlarm();
  };

  private reconnectWithBackoff = async (options?: {
    strategy?: ReconnectStrategy;
    clearSession?: boolean;
    reason?: string;
  }): Promise<void> => {
    const state = (await this.loadState()) ?? emptyState();
    const attempts = state.reconnectAttempts + 1;

    // Exponential backoff capped at MAX_BACKOFF_MS, with jitter
    const delay =
      Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS) + Math.random() * 1000;

    state.reconnectAttempts = attempts;
    state.wsUrl = null;
    state.heartbeatIntervalMs = null;
    state.reconnectStrategy = options?.strategy ?? state.reconnectStrategy;
    state.reconnectDisabled = false;

    if (options?.clearSession) {
      state.sessionId = null;
      state.sequence = null;
    }

    await this.saveState(state);

    // Close existing WebSocket
    if (this.upstream) {
      this.reconnectPlanned = true;
      try {
        this.upstream.close(INTERNAL_RECONNECT_CLOSE_CODE, 'reconnecting');
      } catch {
        /* already closed */
      }
      this.upstream = null;
    }

    console.warn('discord-gateway: scheduling reconnect', {
      attempts,
      delayMs: Math.round(delay),
      strategy: state.reconnectStrategy,
      reason: options?.reason,
    });
    await this.setAlarm(Date.now() + delay);
  };

  /**
   * Schedule a delayed reconnect via alarm instead of blocking with setTimeout.
   * Used for op 7 (Reconnect) where Discord requires a minimum delay.
   */
  private reconnectWithMinDelay = async (options?: {
    strategy?: ReconnectStrategy;
    clearSession?: boolean;
  }): Promise<void> => {
    const state = (await this.loadState()) ?? emptyState();
    state.wsUrl = null;
    state.heartbeatIntervalMs = null;
    state.reconnectStrategy = options?.strategy ?? state.reconnectStrategy;
    state.reconnectDisabled = false;

    if (options?.clearSession) {
      state.sessionId = null;
      state.sequence = null;
    }

    await this.saveState(state);

    // Close existing connection
    if (this.upstream) {
      this.reconnectPlanned = true;
      try {
        this.upstream.close(INTERNAL_RECONNECT_CLOSE_CODE, 'reconnecting');
      } catch {
        /* already closed */
      }
      this.upstream = null;
    }

    // Minimum 1-second delay via alarm — doesn't block the DO
    await this.setAlarm(Date.now() + 1000);
  };

  /**
   * Sliding-window rate limiter: max RECONNECT_RATE_LIMIT reconnects per
   * RECONNECT_RATE_WINDOW_MS. Prevents runaway reconnect loops.
   *
   * Note: This counter is in-memory only — it resets on DO eviction. The
   * persistent `reconnectAttempts` backoff provides the primary protection
   * across evictions.
   */
  private isReconnectRateLimited = (): boolean => {
    const now = Date.now();
    this.reconnectTimestamps = this.reconnectTimestamps.filter(
      (t) => now - t < RECONNECT_RATE_WINDOW_MS,
    );
    return this.reconnectTimestamps.length >= RECONNECT_RATE_LIMIT;
  };

  // -- WebSocket management ------------------------------------------------

  private openWebSocket = async (
    url: string,
  ): Promise<
    { ok: true } | { ok: false; error: string; retryable: boolean }
  > => {
    const wsUrl = `${toHttpUrl(url)}?v=${GATEWAY_VERSION}&encoding=json`;

    let response: Response;
    try {
      response = await fetch(wsUrl, {
        headers: { Upgrade: 'websocket' },
      });
    } catch {
      return {
        ok: false,
        error: 'websocket upgrade request failed',
        retryable: true,
      };
    }

    if (!response.webSocket) {
      const retryable =
        response.status === 429 ||
        response.status >= 500 ||
        response.status === 0;
      return {
        ok: false,
        error: `failed to connect (${response.status})`,
        retryable,
      };
    }

    const ws = response.webSocket;
    ws.accept();
    this.upstream = ws;
    this.suppressReconnect = false;
    this.reconnectPlanned = false;

    // Process messages sequentially via a promise chain to prevent
    // concurrent state mutations (especially sequence number races
    // during resume replays).
    ws.addEventListener('message', (evt) => {
      if (this.upstream !== ws) {
        return;
      }

      this.messageQueue = this.messageQueue
        .then(() => this.handleGatewayMessage(String(evt.data)))
        .catch(() => console.error('discord-gateway: message handler error'));
    });

    // Guard against double reconnect: both `error` and `close` events may fire
    // on WebSocket failure. We only handle events for the currently active socket.
    ws.addEventListener('close', (evt) => {
      if (this.upstream !== ws) {
        return;
      }

      console.warn('discord-gateway: WebSocket closed', {
        code: evt.code,
      });

      this.upstream = null;

      if (this.suppressReconnect) {
        this.suppressReconnect = false;
        return;
      }

      if (this.reconnectPlanned) {
        this.reconnectPlanned = false;
        return;
      }

      const policy = classifyCloseCode(evt.code);
      if (!policy.shouldReconnect) {
        // Set in-memory terminal mode immediately to avoid alarm races.
        this.reconnectDisabled = true;
        this.messageQueue = this.messageQueue
          .then(() => this.stopReconnecting(evt.code, evt.reason))
          .catch(() =>
            console.error('discord-gateway: stopReconnecting failed', {
              code: evt.code,
            }),
          );
        return;
      }

      void this.reconnectWithBackoff({
        strategy: policy.canResume ? 'resume-or-identify' : 'identify-only',
        clearSession: !policy.canResume,
        reason: `close ${evt.code}`,
      });
    });

    ws.addEventListener('error', () => {
      if (this.upstream !== ws) {
        return;
      }
      console.error('discord-gateway: WebSocket error');
      this.upstream = null;

      if (this.suppressReconnect) {
        this.suppressReconnect = false;
        return;
      }

      if (this.reconnectPlanned) {
        return;
      }

      void this.reconnectWithBackoff({
        strategy: 'resume-or-identify',
        reason: 'websocket error event',
      });
    });

    return { ok: true };
  };

  // -- Gateway message handling --------------------------------------------

  private handleGatewayMessage = async (raw: string): Promise<void> => {
    let payload: { op: number; t?: string; s?: number; d?: unknown };
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }

    const state = (await this.loadState()) ?? emptyState();

    // Track sequence number on every dispatch
    if (payload.s !== null) {
      // @ts-expect-error sequence number may be undefined
      state.sequence = payload.s;
      await this.saveState(state);
    }

    switch (payload.op) {
      case GatewayOpcode.Hello:
        await this.handleHello(payload as GatewayHello, state);
        break;
      case GatewayOpcode.Dispatch:
        await this.handleDispatch(payload as GatewayDispatch, state);
        break;
      case GatewayOpcode.Heartbeat:
        // Discord heartbeat request opcode: respond immediately.
        this.sendHeartbeat(state);
        break;
      case GatewayOpcode.HeartbeatAck:
        await this.handleHeartbeatAck(state);
        break;
      case GatewayOpcode.Reconnect:
        await this.handleReconnect();
        break;
      case GatewayOpcode.InvalidSession:
        await this.handleInvalidSession(
          payload as GatewayInvalidSession,
          state,
        );
        break;
    }
  };

  private handleHello = async (
    payload: GatewayHello,
    state: GatewayState,
  ): Promise<void> => {
    state.heartbeatIntervalMs = payload.d.heartbeat_interval;
    state.lastHeartbeatAck = Date.now();
    await this.saveState(state);

    // Identify/Resume after Hello.
    await this.identifyOrResume(state);

    // Discord recommends first heartbeat at interval * jitter where jitter is [0, 1].
    const firstDelay = Math.floor(payload.d.heartbeat_interval * Math.random());
    await this.setAlarm(Date.now() + firstDelay);
  };

  private handleDispatch = async (
    payload: GatewayDispatch,
    state: GatewayState,
  ): Promise<void> => {
    // READY — store session info for resume
    if (payload.t === 'READY') {
      const ready = payload as GatewayReady;
      state.sessionId = ready.d.session_id;
      state.resumeGatewayUrl =
        ready.d.resume_gateway_url ?? state.resumeGatewayUrl;
      state.reconnectAttempts = 0;
      state.reconnectStrategy = 'resume-or-identify';
      state.identifyCooldownUntil = null;
      state.reconnectDisabled = false;
      await this.saveState(state);
      console.log('discord-gateway: READY');
      return;
    }

    // RESUMED — reset backoff counter
    if (payload.t === 'RESUMED') {
      state.reconnectAttempts = 0;
      state.reconnectStrategy = 'resume-or-identify';
      state.reconnectDisabled = false;
      await this.saveState(state);
      console.log('discord-gateway: RESUMED');
      return;
    }

    // Forward events the Chat SDK handles
    if (isForwardedEventType(payload.t)) {
      await this.forwardEvent(payload.t, payload.d);
    }
  };

  private handleHeartbeatAck = async (state: GatewayState): Promise<void> => {
    state.lastHeartbeatAck = Date.now();
    await this.saveState(state);
  };

  private handleReconnect = async (): Promise<void> => {
    console.warn('discord-gateway: server requested reconnect');
    if (this.isReconnectRateLimited()) {
      console.warn(
        'discord-gateway: reconnect rate limited — falling back to backoff',
      );
      await this.reconnectWithBackoff({ strategy: 'resume-or-identify' });
      return;
    }
    this.reconnectTimestamps.push(Date.now());
    await this.reconnectWithMinDelay({ strategy: 'resume-or-identify' });
  };

  private handleInvalidSession = async (
    payload: GatewayInvalidSession,
    state: GatewayState,
  ): Promise<void> => {
    console.warn('discord-gateway: invalid session', {
      resumable: payload.d,
    });
    // d=true means resume can be attempted; d=false requires new identify.
    state.reconnectStrategy = payload.d
      ? 'resume-or-identify'
      : 'identify-only';

    if (!payload.d) {
      state.sessionId = null;
      state.sequence = null;
    }

    state.wsUrl = null;
    state.heartbeatIntervalMs = null;
    await this.saveState(state);

    // Close current socket before delayed reconnect.
    if (this.upstream) {
      this.reconnectPlanned = true;
      try {
        this.upstream.close(INTERNAL_RECONNECT_CLOSE_CODE, 'invalid session');
      } catch {
        /* already closed */
      }
      this.upstream = null;
    }

    // Discord requires 1-5s wait before re-identifying
    const delay = 1000 + Math.random() * 4000;
    await this.setAlarm(Date.now() + delay);
  };

  // -- Identify / Resume ---------------------------------------------------

  private identifyOrResume = async (state: GatewayState): Promise<void> => {
    const ws = this.upstream;
    if (!ws) {
      return;
    }

    const creds = await this.loadCredentials();
    if (!creds?.botToken) {
      console.error('discord-gateway: no bot token for identify/resume');
      return;
    }

    if (canResume(state)) {
      // Resume existing session — Discord replays missed events
      ws.send(
        JSON.stringify({
          op: GatewayOpcode.Resume,
          d: {
            token: creds.botToken,
            session_id: state.sessionId,
            seq: state.sequence,
          },
        }),
      );
      return;
    }

    // Identify budget/cooldown checks for non-resume handshakes.
    const now = Date.now();
    if (state.identifyCooldownUntil && now < state.identifyCooldownUntil) {
      state.wsUrl = null;
      await this.saveState(state);
      if (this.upstream === ws) {
        this.reconnectPlanned = true;
        try {
          ws.close(INTERNAL_RECONNECT_CLOSE_CODE, 'identify cooldown');
        } catch {
          /* already closed */
        }
        this.upstream = null;
      }
      await this.setAlarm(state.identifyCooldownUntil);
      return;
    }

    if (
      state.sessionStartRemaining !== null &&
      state.sessionStartRemaining <= 0 &&
      state.sessionStartResetAfterMs &&
      state.sessionStartResetAfterMs > 0
    ) {
      state.identifyCooldownUntil = now + state.sessionStartResetAfterMs;
      state.wsUrl = null;
      await this.saveState(state);
      if (this.upstream === ws) {
        this.reconnectPlanned = true;
        try {
          ws.close(
            INTERNAL_RECONNECT_CLOSE_CODE,
            'session start limit exhausted',
          );
        } catch {
          /* already closed */
        }
        this.upstream = null;
      }
      await this.setAlarm(state.identifyCooldownUntil);
      return;
    }

    // Fresh identify
    ws.send(
      JSON.stringify({
        op: GatewayOpcode.Identify,
        d: {
          token: creds.botToken,
          intents: GATEWAY_INTENTS,
          properties: {
            os: 'cloudflare',
            browser: 'discord-gateway-cloudflare-do',
            device: 'discord-gateway-cloudflare-do',
          },
        },
      }),
    );

    if (
      state.sessionStartRemaining !== null &&
      state.sessionStartRemaining > 0
    ) {
      state.sessionStartRemaining -= 1;
    }
    state.identifyCooldownUntil = null;
    state.reconnectStrategy = 'resume-or-identify';
    await this.saveState(state);
  };

  // -- Heartbeat -----------------------------------------------------------

  private sendHeartbeat = (state: GatewayState): void => {
    const ws = this.upstream;
    if (!ws) {
      return;
    }
    ws.send(JSON.stringify({ op: GatewayOpcode.Heartbeat, d: state.sequence }));
  };

  private scheduleHeartbeat = async (state: GatewayState): Promise<void> => {
    if (!state.heartbeatIntervalMs) {
      return;
    }
    await this.setAlarm(Date.now() + state.heartbeatIntervalMs);
  };

  // -- Event forwarding (Chat SDK protocol) --------------------------------

  /**
   * Forward a Gateway event to the webhook endpoint.
   *
   * Uses the same protocol as `startGatewayListener()`:
   *
   * - POST to the webhook URL
   * - `x-discord-gateway-token` header containing the independent webhook secret
   * - Body: `{ type: "GATEWAY_<EVENT>", timestamp, data }`
   *
   * Retries once on failure with a short delay.
   */
  private forwardEvent = async (
    eventType: string,
    data: unknown,
  ): Promise<void> => {
    const creds = await this.loadCredentials();
    if (!creds?.webhookSecret || creds.webhookSecret === creds.botToken) {
      await this.recordForwardFailure();
      console.error(
        'discord-gateway: forwarding disabled: independent secret required',
      );
      return;
    }

    const event: ForwardedGatewayEvent = {
      type: `GATEWAY_${eventType}`,
      timestamp: Date.now(),
      data,
    };

    for (let attempt = 0; attempt < WEBHOOK_MAX_ATTEMPTS; attempt++) {
      try {
        const response = await fetch(creds.webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-discord-gateway-token': creds.webhookSecret,
          },
          body: JSON.stringify(event),
        });

        if (response.ok) {
          return;
        } // Success

        console.error('discord-gateway: webhook forward failed', {
          type: event.type,
          status: response.status,
          attempt: attempt + 1,
        });

        // Retry timeouts and rate limits as well as server failures.
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408 &&
          response.status !== 429
        ) {
          break;
        }
      } catch {
        console.error('discord-gateway: webhook forward error', {
          type: event.type,
          attempt: attempt + 1,
        });
      }

      // Wait before retry (only if there are more attempts)
      if (attempt < WEBHOOK_MAX_ATTEMPTS - 1) {
        await scheduler.wait(WEBHOOK_RETRY_DELAY_MS);
      }
    }
    await this.recordForwardFailure();
  };

  private recordForwardFailure = async (): Promise<void> => {
    const count =
      (await this.ctx.storage.get<number>(FORWARD_FAILURES_KEY)) ?? 0;
    await this.ctx.storage.put(FORWARD_FAILURES_KEY, count + 1);
  };

  // -- Gateway URL resolution ----------------------------------------------

  // oxlint-disable-next-line class-methods-use-this
  private getGatewayInfo = async (
    botToken: string,
  ): Promise<
    | {
        ok: true;
        url: string;
        sessionStartLimit: GatewayBotResponse['session_start_limit'];
      }
    | { ok: false; error: string; retryable: boolean; status?: number }
  > => {
    try {
      const response = await fetch(GATEWAY_BOT_URL, {
        headers: { Authorization: `Bot ${botToken}` },
      });

      if (!response.ok) {
        return {
          ok: false,
          error: `GET /gateway/bot failed (${response.status})`,
          retryable:
            response.status === 429 ||
            response.status >= 500 ||
            response.status === 408,
          status: response.status,
        };
      }

      const data = (await response.json()) as GatewayBotResponse;
      if (!data.url) {
        return {
          ok: false,
          error: 'GET /gateway/bot returned no URL',
          retryable: true,
        };
      }

      return {
        ok: true,
        url: data.url,
        sessionStartLimit: data.session_start_limit,
      };
    } catch {
      return {
        ok: false,
        error: 'failed to get gateway URL',
        retryable: true,
      };
    }
  };

  private stopReconnecting = async (
    code: number,
    _reason: string,
  ): Promise<void> => {
    const state = (await this.loadState()) ?? emptyState();
    const policy = classifyCloseCode(code);

    this.reconnectDisabled = true;
    state.wsUrl = null;
    state.heartbeatIntervalMs = null;
    state.reconnectDisabled = true;
    if (!policy.canResume) {
      state.sessionId = null;
      state.sequence = null;
      state.reconnectStrategy = 'identify-only';
    }

    await this.saveState(state);
    await this.ctx.storage.deleteAlarm();

    console.error('discord-gateway: stopped reconnecting due to close code', {
      code,
    });
  };

  // -- Storage helpers -----------------------------------------------------

  private loadCredentials = async (): Promise<StoredCredentials | null> => {
    if (this.cachedCredentials) {
      return this.cachedCredentials;
    }
    const creds =
      await this.ctx.storage.get<StoredCredentials>(CREDENTIALS_KEY);
    this.cachedCredentials = creds ?? null;
    return this.cachedCredentials;
  };

  private loadState = async (): Promise<GatewayState | null> => {
    const state = await this.ctx.storage.get<Partial<GatewayState>>(STATE_KEY);
    if (!state) {
      return null;
    }
    return normalizeState(state);
  };

  private saveState = async (state: GatewayState): Promise<void> => {
    await this.ctx.storage.put(STATE_KEY, state);
  };
}

// -- Helpers ---------------------------------------------------------------

const emptyState = (): GatewayState => ({
  wsUrl: null,
  resumeGatewayUrl: null,
  sessionId: null,
  sequence: null,
  heartbeatIntervalMs: null,
  lastHeartbeatAck: null,
  connectedAt: null,
  reconnectAttempts: 0,
  reconnectStrategy: 'resume-or-identify',
  identifyCooldownUntil: null,
  sessionStartRemaining: null,
  sessionStartResetAfterMs: null,
  sessionStartTotal: null,
  sessionStartMaxConcurrency: null,
  reconnectDisabled: false,
});

const normalizeState = (state: Partial<GatewayState>): GatewayState => ({
  ...emptyState(),
  ...state,
  reconnectAttempts: state.reconnectAttempts ?? 0,
  reconnectStrategy: state.reconnectStrategy ?? 'resume-or-identify',
  reconnectDisabled: state.reconnectDisabled ?? false,
});

const canResume = (state: GatewayState): boolean =>
  state.reconnectStrategy !== 'identify-only' &&
  !!state.sessionId &&
  state.sequence !== null;

const classifyCloseCode = (
  code: number,
): {
  shouldReconnect: boolean;
  canResume: boolean;
} => {
  const shouldReconnect = !NON_RECONNECTABLE_CLOSE_CODES.has(code);
  // oxlint-disable-next-line no-shadow
  const canResume = shouldReconnect && !NON_RESUMABLE_CLOSE_CODES.has(code);
  return { shouldReconnect, canResume };
};

const isPrivateHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();

  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local')
  ) {
    return true;
  }

  if (isPrivateIpv4(lower) || isPrivateIpv6(lower)) {
    return true;
  }

  return false;
};

const isPrivateIpv4 = (host: string): boolean => {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }

  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }

  const [a, b] = nums;

  // Loopback, private, link-local, unspecified
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};

const isPrivateIpv6 = (host: string): boolean => {
  // Handle IPv4-mapped IPv6 literals (e.g. ::ffff:127.0.0.1)
  if (host.includes('.')) {
    const ipv4 = host.slice(host.lastIndexOf(':') + 1);
    if (isPrivateIpv4(ipv4)) {
      return true;
    }
  }

  const lower = host.toLowerCase();

  // Loopback/unspecified
  if (lower === '::1' || lower === '::') {
    return true;
  }

  // Unique local fc00::/7 and link-local fe80::/10
  return /^f[c-d]/i.test(lower) || /^fe[89ab]/i.test(lower);
};

const isForwardedEventType = (t: string): t is ForwardedEventType =>
  (FORWARDED_EVENT_TYPES as ReadonlyArray<string>).includes(t);

/** Convert wss:// to https:// for Cloudflare's fetch-based WebSocket upgrade */
const toHttpUrl = (url: string): string => {
  if (url.startsWith('wss://')) {
    return `https://${url.slice(6)}`;
  }
  if (url.startsWith('ws://')) {
    return `http://${url.slice(5)}`;
  }
  return url;
};
