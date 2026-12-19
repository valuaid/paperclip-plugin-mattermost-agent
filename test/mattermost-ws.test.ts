import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MattermostWsClient,
  toMattermostWebSocketUrl,
  type WebSocketLike,
} from "../src/mattermost-ws.js";
import type { MattermostPostedEvent } from "../src/types.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3; // CLOSED
    this.closedWith = { code, reason };
    this.onclose?.({ code, reason });
  }

  triggerOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  triggerMessage(payload: unknown): void {
    this.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
  }
}

describe("mattermost-ws", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("derives ws:// and wss:// WebSocket URLs", () => {
    expect(toMattermostWebSocketUrl("https://chat.valuaid.app/")).toBe(
      "wss://chat.valuaid.app/api/v4/websocket",
    );
    expect(toMattermostWebSocketUrl("http://localhost:8065")).toBe(
      "ws://localhost:8065/api/v4/websocket",
    );
  });

  it("authenticates on open, transitions on hello, and parses posted events", async () => {
    const sockets: MockWebSocket[] = [];
    const postedEvents: MattermostPostedEvent[] = [];
    let connectedCalls = 0;

    const client = new MattermostWsClient({
      baseUrl: "https://chat.valuaid.app",
      token: "secret-token",
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onConnected: () => {
        connectedCalls += 1;
      },
      onPosted: (evt) => {
        postedEvents.push(evt);
      },
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://chat.valuaid.app/api/v4/websocket");

    sockets[0]!.triggerOpen();
    expect(sockets[0]!.sent).toHaveLength(1);
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({
      seq: 1,
      action: "authentication_challenge",
      data: { token: "secret-token" },
    });

    sockets[0]!.triggerMessage({ event: "hello", data: { server_version: "11.7.16" } });
    expect(client.connected).toBe(true);
    expect(client.lastError).toBeNull();
    expect(connectedCalls).toBe(1);

    sockets[0]!.triggerMessage({
      event: "posted",
      data: {
        channel_type: "O",
        channel_name: "town-square",
        sender_name: "@alice",
        post: JSON.stringify({
          id: "post-1",
          user_id: "user-1",
          channel_id: "chan-1",
          message: "@bot hello",
        }),
        mentions: JSON.stringify(["bot-user-id"]),
      },
    });

    // Malformed posted payload should be ignored without crashing
    sockets[0]!.triggerMessage({
      event: "posted",
      data: { channel_type: "O", post: "{invalid-json" },
    });

    expect(postedEvents).toHaveLength(1);
    expect(postedEvents[0]!.post.id).toBe("post-1");
    expect(postedEvents[0]!.channelType).toBe("O");
    expect(postedEvents[0]!.mentions).toEqual(["bot-user-id"]);

    client.close();
    expect(client.connected).toBe(false);
  });

  it("sends ping heartbeats and reconnects after silence timeout", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];

    const client = new MattermostWsClient({
      baseUrl: "https://chat.valuaid.app",
      token: "tok",
      heartbeatIntervalMs: 1000,
      silenceTimeoutMs: 2500,
      random: () => 0.5, // jitter = 1.0
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onPosted: () => {},
    });

    client.connect();
    sockets[0]!.triggerOpen();
    sockets[0]!.triggerMessage({ event: "hello" });

    // At 1s: sends ping
    vi.advanceTimersByTime(1000);
    expect(sockets[0]!.sent).toHaveLength(2);
    expect(JSON.parse(sockets[0]!.sent[1]!)).toMatchObject({ action: "ping" });

    // Advance past silence timeout (2.5s) -> closes socket and schedules reconnect (1s)
    vi.advanceTimersByTime(2000);
    expect(sockets[0]!.closedWith?.code).toBe(4000);
    expect(client.connected).toBe(false);

    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    client.close();
  });

  it("records auth failure and stops reconnecting when closed", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];

    const client = new MattermostWsClient({
      baseUrl: "https://chat.valuaid.app",
      token: "bad-token",
      random: () => 0.5,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onPosted: () => {},
    });

    client.connect();
    sockets[0]!.triggerOpen();
    sockets[0]!.triggerMessage({
      status: "FAIL",
      error: { message: "Invalid session" },
    });
    expect(client.lastError).toBe("Invalid session");

    client.close();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);
  });
});
