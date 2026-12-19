import {
  WS_AUTH_FAIL_BACKOFF_MS,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_MAX_BACKOFF_MS,
  WS_SILENCE_TIMEOUT_MS,
} from "./constants.js";
import { normalizeMattermostUrl } from "./mattermost-client.js";
import type { MattermostPostedEvent, MattermostPost } from "./types.js";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface MattermostWsLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface MattermostWsOptions {
  baseUrl: string;
  token: string;
  onPosted: (event: MattermostPostedEvent) => void | Promise<void>;
  onConnected?: () => void;
  logger?: MattermostWsLogger;
  webSocketFactory?: WebSocketFactory;
  heartbeatIntervalMs?: number;
  silenceTimeoutMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
}

interface RawWsMessage {
  event?: string;
  status?: string;
  error?: { message?: string; id?: string };
  data?: Record<string, unknown>;
}

const WS_OPEN = 1;

export function toMattermostWebSocketUrl(baseUrl: string): string {
  const normalized = normalizeMattermostUrl(baseUrl);
  return `${normalized.replace(/^http/i, "ws")}/api/v4/websocket`;
}

function parseJsonString<T>(value: unknown): T | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export class MattermostWsClient {
  connected = false;
  lastError: string | null = null;
  lastEventAt: number | null = null;
  reconnectAttempts = 0;

  private readonly wsUrl: string;
  private readonly token: string;
  private readonly onPosted: (event: MattermostPostedEvent) => void | Promise<void>;
  private readonly onConnected?: () => void;
  private readonly logger?: MattermostWsLogger;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly heartbeatIntervalMs: number;
  private readonly silenceTimeoutMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  private ws: WebSocketLike | null = null;
  private stopped = false;
  private seq = 1;
  private retry = 0;
  private authFailed = false;
  private lastSeenMs = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MattermostWsOptions) {
    this.wsUrl = toMattermostWebSocketUrl(options.baseUrl);
    this.token = options.token;
    this.onPosted = options.onPosted;
    this.onConnected = options.onConnected;
    this.logger = options.logger;
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? WS_SILENCE_TIMEOUT_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? WS_MAX_BACKOFF_MS;
    this.random = options.random ?? Math.random;
  }

  connect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const ws = this.webSocketFactory(this.wsUrl);
    this.ws = ws;
    this.authFailed = false;

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) return;
      this.lastSeenMs = Date.now();
      ws.send(
        JSON.stringify({
          seq: this.seq++,
          action: "authentication_challenge",
          data: { token: this.token },
        }),
      );
    };

    ws.onmessage = (evt) => {
      if (this.stopped || this.ws !== ws) return;
      const now = Date.now();
      this.lastSeenMs = now;
      this.lastEventAt = now;

      const msg = parseJsonString<RawWsMessage>(evt.data);
      if (!msg) return;

      if (msg.status === "FAIL") {
        this.authFailed = true;
        const errMsg = msg.error?.message ?? "authentication failed";
        this.lastError = errMsg;
        this.logger?.warn?.("Mattermost WebSocket authentication failed", { error: errMsg });
        return;
      }

      if (msg.event === "hello") {
        this.connected = true;
        this.retry = 0;
        this.lastError = null;
        this.onConnected?.();
        return;
      }

      if (msg.event === "posted" && msg.data) {
        const post = parseJsonString<MattermostPost>(msg.data.post);
        if (!post || !post.id || !post.channel_id) {
          this.logger?.warn?.("Ignoring malformed Mattermost posted event");
          return;
        }
        const mentions = parseJsonString<string[]>(msg.data.mentions) ?? undefined;
        const postedEvent: MattermostPostedEvent = {
          post,
          channelType: String(msg.data.channel_type ?? ""),
          channelName: typeof msg.data.channel_name === "string" ? msg.data.channel_name : undefined,
          channelDisplayName:
            typeof msg.data.channel_display_name === "string" ? msg.data.channel_display_name : undefined,
          senderName: typeof msg.data.sender_name === "string" ? msg.data.sender_name : undefined,
          mentions,
        };
        Promise.resolve(this.onPosted(postedEvent)).catch((err) => {
          this.logger?.error?.("Unhandled error in Mattermost posted handler", {
            postId: post.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    };

    ws.onerror = () => {
      if (this.stopped || this.ws !== ws) return;
      this.lastError = "websocket error";
    };

    ws.onclose = (evt) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.connected = false;
      this.clearHeartbeat();
      if (this.stopped) return;

      const expBackoff = Math.min(this.maxBackoffMs, 1000 * 2 ** Math.min(this.retry, 10));
      const baseDelay = this.authFailed ? Math.max(expBackoff, WS_AUTH_FAIL_BACKOFF_MS) : expBackoff;
      const jitter = 0.8 + this.random() * 0.4; // +/- 20% jitter
      const waitMs = Math.round(baseDelay * jitter);
      this.retry += 1;
      this.reconnectAttempts += 1;
      if (!this.authFailed) {
        this.lastError = `disconnected (${evt?.code ?? "unknown"}); retrying in ${Math.round(waitMs / 1000)}s`;
      }
      this.logger?.warn?.("Mattermost WebSocket closed; scheduling reconnect", {
        code: evt?.code,
        waitMs,
        attempt: this.reconnectAttempts,
      });

      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, waitMs);
    };

    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws) return;
      if (ws.readyState !== WS_OPEN) return;
      if (Date.now() - this.lastSeenMs > this.silenceTimeoutMs) {
        this.lastError = "websocket silence timeout";
        ws.close(4000, "silence timeout");
        return;
      }
      ws.send(JSON.stringify({ seq: this.seq++, action: "ping" }));
    }, this.heartbeatIntervalMs);
  }

  close(): void {
    this.stopped = true;
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const active = this.ws;
    this.ws = null;
    this.connected = false;
    try {
      active?.close(1000, "plugin shutdown");
    } catch {
      // ignore close errors on teardown
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
