import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import { stateKey } from "../src/constants.js";
import type { WebSocketLike } from "../src/mattermost-ws.js";
import { createMattermostPlugin } from "../src/worker.js";

class HarnessMockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe("Mattermost plugin worker", () => {
  it("starts gracefully unconfigured, validates config, connects WebSockets, and relays agent replies", async () => {
    const sockets: HarnessMockWebSocket[] = [];
    const postedToMattermost: Array<{ channel_id: string; root_id?: string; message: string }> = [];

    const plugin = createMattermostPlugin({
      webSocketFactory: (url) => {
        const ws = new HarnessMockWebSocket(url);
        sockets.push(ws);
        // Simulate immediate open + hello
        queueMicrotask(() => {
          ws.onopen?.({});
          ws.onmessage?.({ data: JSON.stringify({ event: "hello" }) });
        });
        return ws;
      },
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname.replace(/^\/api\/v4/, "");
        if (path === "/users/me") {
          return new Response(JSON.stringify({ id: "bot-1", username: "stan" }), { status: 200 });
        }
        if (path === "/posts" && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          postedToMattermost.push(body);
          return new Response(JSON.stringify({ id: `mm-reply-${postedToMattermost.length}`, ...body }), {
            status: 201,
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const harness = createTestHarness({ manifest, config: {} });
    await plugin.definition.setup(harness.ctx);

    // Unconfigured health & idle drain
    expect((await plugin.definition.onHealth?.())?.status).toBe("degraded");
    expect(await plugin.definition.onIdleDrain?.(new AbortController().signal)).toBe("none");

    // Validation catches missing agents
    const badValidation = await plugin.definition.onValidateConfig?.({});
    expect(badValidation?.ok).toBe(false);

    // Apply valid config
    const validConfig = {
      mattermostUrl: "https://chat.valuaid.app",
      agents: [
        {
          agentId: "agent-1",
          companyId: "company-1",
          mattermostToken: "mm-pat-token",
          displayName: "Stan",
        },
      ],
    };
    const goodValidation = await plugin.definition.onValidateConfig?.(validConfig);
    expect(goodValidation?.ok).toBe(true);

    await plugin.definition.onConfigChanged?.(validConfig, { companyId: "company-1" });
    await new Promise((r) => setTimeout(r, 10));

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://chat.valuaid.app/api/v4/websocket");
    expect((await plugin.definition.onHealth?.())?.status).toBe("ok");
    expect(await plugin.definition.onIdleDrain?.(new AbortController().signal)).toBe("present");

    // Seed an issue + channel map + agent comment and emit issue.comment.created
    await harness.ctx.state.set(
      {
        scopeKind: "company",
        scopeId: "company-1",
        stateKey: stateKey.issueChannelMap("agent-1"),
      },
      {
        "issue-1": { channelId: "chan-1", rootId: "root-1", channelType: "O" },
      },
    );
    harness.seed({
      issues: [
        {
          id: "issue-1",
          companyId: "company-1",
          title: "Test",
          status: "in_progress",
        } as never,
      ],
      issueComments: [
        {
          id: "comment-1",
          issueId: "issue-1",
          companyId: "company-1",
          body: "**Done!** Check [this](https://valuaid.app).",
        } as never,
      ],
    });

    await harness.emit(
      "issue.comment.created",
      { commentId: "comment-1" },
      {
        companyId: "company-1",
        entityId: "issue-1",
        actorType: "agent",
        actorId: "agent-1",
      },
    );

    // Replayed comment event is deduplicated
    await harness.emit(
      "issue.comment.created",
      { commentId: "comment-1" },
      {
        companyId: "company-1",
        entityId: "issue-1",
        actorType: "agent",
        actorId: "agent-1",
      },
    );

    expect(postedToMattermost).toHaveLength(1);
    expect(postedToMattermost[0]).toEqual({
      channel_id: "chan-1",
      root_id: "root-1",
      message: "**Done!** Check [this](https://valuaid.app).",
    });

    await plugin.definition.onShutdown?.();
    expect(await plugin.definition.onIdleDrain?.(new AbortController().signal)).toBe("none");
  });
});
