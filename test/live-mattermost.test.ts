import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import { MattermostClient } from "../src/mattermost-client.js";
import { MattermostWsClient } from "../src/mattermost-ws.js";
import { createMattermostPlugin } from "../src/worker.js";
import type { MattermostPostedEvent } from "../src/types.js";

const MATTERMOST_URL = process.env.MATTERMOST_URL || "https://chat.valuaid.app";
const MATTERMOST_TOKEN = process.env.MATTERMOST_TOKEN || "";
const MATTERMOST_TEST_CHANNEL_ID = process.env.MATTERMOST_TEST_CHANNEL_ID || "";
const HAS_LIVE_ENV = Boolean(MATTERMOST_TOKEN && MATTERMOST_TEST_CHANNEL_ID);

describe.skipIf(!HAS_LIVE_ENV)("live Mattermost integration (chat.valuaid.app)", () => {
  it("connects via REST + WebSocket, posts, reacts, replies in thread, and cleans up", async () => {
    const client = new MattermostClient(MATTERMOST_URL, MATTERMOST_TOKEN);
    const me = await client.getMe();
    expect(me.id).toBeTruthy();
    expect(me.username).toBeTruthy();

    const receivedPosts: MattermostPostedEvent[] = [];
    let wsConnected = false;

    const ws = new MattermostWsClient({
      baseUrl: MATTERMOST_URL,
      token: MATTERMOST_TOKEN,
      onConnected: () => {
        wsConnected = true;
      },
      onPosted: (evt) => {
        receivedPosts.push(evt);
      },
    });

    const createdPostIds: string[] = [];
    try {
      ws.connect();
      await waitFor(() => wsConnected, 10_000, "WebSocket hello");

      const rootPost = await client.createPost({
        channelId: MATTERMOST_TEST_CHANNEL_ID,
        message: `[paperclip-plugin-mattermost-agent live test] root ${Date.now()}`,
      });
      createdPostIds.push(rootPost.id);

      await client.addReaction(me.id, rootPost.id, "eyes");
      await client.sendTyping(MATTERMOST_TEST_CHANNEL_ID, rootPost.id);

      const replyPost = await client.createPost({
        channelId: MATTERMOST_TEST_CHANNEL_ID,
        rootId: rootPost.id,
        message: `[paperclip-plugin-mattermost-agent live test] thread reply`,
      });
      createdPostIds.push(replyPost.id);

      await waitFor(
        () => receivedPosts.some((e) => e.post.id === replyPost.id),
        10_000,
        "WebSocket posted event for reply",
      );
    } finally {
      ws.close();
      for (const postId of createdPostIds.reverse()) {
        await client.deletePost(postId).catch(() => {});
      }
    }
  });

  it("validates config and reports healthy via Paperclip plugin harness", async () => {
    const plugin = createMattermostPlugin();
    const harness = createTestHarness({ manifest, config: {} });
    await plugin.definition.setup(harness.ctx);

    const config = {
      mattermostUrl: MATTERMOST_URL,
      agents: [
        {
          agentId: "live-test-agent",
          companyId: "live-test-company",
          mattermostToken: MATTERMOST_TOKEN,
          displayName: "Live Test",
        },
      ],
    };

    const validation = await plugin.definition.onValidateConfig?.(config);
    expect(validation?.ok).toBe(true);

    await plugin.definition.onConfigChanged?.(config, { companyId: "live-test-company" });
    await waitFor(
      async () => (await plugin.definition.onHealth?.())?.status === "ok",
      10_000,
      "Plugin onHealth === ok",
    );

    await plugin.definition.onShutdown?.();
  });
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}
