import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import { MattermostClient } from "../src/mattermost-client.js";
import {
  firstMessageTitle,
  handleMattermostPost,
  postMentionsBot,
  shouldIgnorePost,
  toDocumentKey,
} from "../src/mattermost-events.js";
import type { MattermostPostedEvent, ResolvedAgentConfig } from "../src/types.js";

const AGENT: ResolvedAgentConfig = {
  agentId: "agent-1",
  companyId: "company-1",
  mattermostUrl: "https://chat.valuaid.app",
  mattermostToken: "mm-token",
  bot: { userId: "bot-user-1", username: "stan" },
  displayName: "Stan",
  dmThreadMode: "per-thread",
  ignoreBots: true,
  sendTypingIndicator: true,
};

interface MockMattermostState {
  posts: Array<{ channel_id: string; root_id?: string; message: string }>;
  reactions: Array<{ user_id: string; post_id: string; emoji_name: string }>;
  typing: Array<{ channel_id: string; parent_id?: string }>;
  files: Record<string, { name: string; mime_type: string; content: string | Buffer }>;
}

function createMockClient(
  overrides: Partial<MockMattermostState> = {},
): { client: MattermostClient; state: MockMattermostState } {
  const state: MockMattermostState = {
    posts: [],
    reactions: [],
    typing: [],
    files: overrides.files ?? {},
  };

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/api\/v4/, "");

    if (path === "/users/user-alice") {
      return new Response(
        JSON.stringify({ id: "user-alice", username: "alice", first_name: "Alice", last_name: "Smith" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/reactions" && init?.method === "POST") {
      state.reactions.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (path === "/users/me/typing" && init?.method === "POST") {
      state.typing.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (path === "/posts" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      state.posts.push(body);
      return new Response(JSON.stringify({ id: `mm-out-${state.posts.length}`, ...body }), {
        status: 201,
      });
    }
    const infoMatch = path.match(/^\/files\/([^/]+)\/info$/);
    if (infoMatch) {
      const file = state.files[infoMatch[1]!];
      if (!file) return new Response("Not found", { status: 404 });
      const size = typeof file.content === "string" ? Buffer.byteLength(file.content) : file.content.length;
      return new Response(
        JSON.stringify({ id: infoMatch[1], name: file.name, mime_type: file.mime_type, size }),
        { status: 200 },
      );
    }
    const dlMatch = path.match(/^\/files\/([^/]+)$/);
    if (dlMatch) {
      const file = state.files[dlMatch[1]!];
      if (!file) return new Response("Not found", { status: 404 });
      return new Response(file.content, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  return {
    client: new MattermostClient("https://chat.valuaid.app", "mm-token", fetchImpl),
    state,
  };
}

describe("mattermost-events helpers", () => {
  it("matches @botUsername accurately and ignores code blocks, emails, and broadcasts", () => {
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "Hey @stan please help" }, "stan")).toBe(true);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "@STAN?" }, "stan")).toBe(true);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "email foo@stan.com" }, "stan")).toBe(false);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "@stan2 hello" }, "stan")).toBe(false);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "`@stan` in code" }, "stan")).toBe(false);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "```\n@stan\n```" }, "stan")).toBe(false);
    expect(postMentionsBot({ id: "1", user_id: "u", channel_id: "c", message: "@channel @here @all" }, "stan")).toBe(false);
  });

  it("ignores self messages, system posts, and bot/webhook posts", () => {
    expect(shouldIgnorePost({ id: "1", user_id: "bot-user-1", channel_id: "c", message: "hi" }, AGENT)).toBe(true);
    expect(shouldIgnorePost({ id: "1", user_id: "u", channel_id: "c", type: "system_join_channel", message: "joined" }, AGENT)).toBe(true);
    expect(shouldIgnorePost({ id: "1", user_id: "u", channel_id: "c", props: { from_bot: "true" }, message: "@stan" }, AGENT)).toBe(true);
    expect(shouldIgnorePost({ id: "1", user_id: "u", channel_id: "c", props: { from_webhook: "true" }, message: "@stan" }, AGENT)).toBe(true);
    expect(shouldIgnorePost({ id: "1", user_id: "u", channel_id: "c", message: "@stan" }, AGENT)).toBe(false);
  });

  it("generates valid Paperclip document keys and clean issue titles", () => {
    const key = toDocumentKey("My Very Long Spec File (v2).MD", "FILE_ID_1234567890_EXTRA");
    expect(key).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
    expect(key.length).toBeLessThanOrEqual(64);
    expect(firstMessageTitle({ id: "1", user_id: "u", channel_id: "c", message: "@stan Fix billing bug\nDetails" }, "stan")).toBe("Fix billing bug");
  });
});

describe("handleMattermostPost integration", () => {
  it("creates an issue on channel @mention, continues on untagged thread reply, and deduplicates", async () => {
    const harness = createTestHarness({ manifest });
    harness.seed({
      companies: [{ id: "company-1", name: "ValuAid" } as never],
      agents: [{ id: "agent-1", companyId: "company-1", name: "Stan", status: "idle" } as never],
    });
    const { client, state } = createMockClient();

    const mentionEvent: MattermostPostedEvent = {
      channelType: "O",
      post: {
        id: "post-root-1",
        user_id: "user-alice",
        channel_id: "chan-general",
        message: "@stan Please inspect the valuation queue",
      },
    };

    const processed1 = await handleMattermostPost(harness.ctx, AGENT, client, mentionEvent);
    expect(processed1).toBe(true);

    // Duplicate delivery is ignored
    const processedDup = await handleMattermostPost(harness.ctx, AGENT, client, mentionEvent);
    expect(processedDup).toBe(false);

    const issues = await harness.ctx.issues.list({ companyId: "company-1" });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.title).toBe("Please inspect the valuation queue");
    expect(issues[0]!.originKind).toBe("plugin:paperclip-mattermost-agent");
    expect(state.reactions).toEqual([
      { user_id: "bot-user-1", post_id: "post-root-1", emoji_name: "eyes" },
    ]);
    expect(state.typing).toEqual([
      { channel_id: "chan-general", parent_id: "post-root-1" },
    ]);

    // Mark issue done to verify continuation reopens it
    await harness.ctx.issues.update(issues[0]!.id, { status: "done" }, "company-1");

    const replyEvent: MattermostPostedEvent = {
      channelType: "O",
      post: {
        id: "post-reply-2",
        user_id: "user-alice",
        channel_id: "chan-general",
        root_id: "post-root-1",
        message: "Also check the dead-letter queue",
      },
    };
    const processedReply = await handleMattermostPost(harness.ctx, AGENT, client, replyEvent);
    expect(processedReply).toBe(true);

    const updatedIssue = await harness.ctx.issues.get(issues[0]!.id, "company-1");
    expect(updatedIssue?.status).toBe("todo");

    const comments = await harness.ctx.issues.listComments(issues[0]!.id, "company-1");
    expect(comments).toHaveLength(2);
    expect(comments[0]!.body).toContain("**Mattermost · Alice Smith**");
    expect(comments[1]!.body).toContain("Also check the dead-letter queue");

    // Unrelated untagged thread message is ignored
    const unrelated = await handleMattermostPost(harness.ctx, AGENT, client, {
      channelType: "O",
      post: {
        id: "post-other",
        user_id: "user-alice",
        channel_id: "chan-general",
        root_id: "some-other-root",
        message: "Random chatter",
      },
    });
    expect(unrelated).toBe(false);
  });

  it("supports per-thread (default) and single-channel DM modes", async () => {
    const harness = createTestHarness({ manifest });
    harness.seed({
      companies: [{ id: "company-1", name: "ValuAid" } as never],
      agents: [{ id: "agent-1", companyId: "company-1", name: "Stan", status: "idle" } as never],
    });
    const { client } = createMockClient();

    // per-thread: two top-level DMs create two separate issues
    await handleMattermostPost(harness.ctx, AGENT, client, {
      channelType: "D",
      post: { id: "dm-1", user_id: "user-alice", channel_id: "dm-chan", message: "First topic" },
    });
    await handleMattermostPost(harness.ctx, AGENT, client, {
      channelType: "D",
      post: { id: "dm-2", user_id: "user-alice", channel_id: "dm-chan", message: "Second topic" },
    });
    let issues = await harness.ctx.issues.list({ companyId: "company-1" });
    expect(issues).toHaveLength(2);

    // single-channel: two top-level DMs in another DM channel map to the same issue
    const singleAgent: ResolvedAgentConfig = { ...AGENT, agentId: "agent-2", dmThreadMode: "single-channel" };
    await handleMattermostPost(harness.ctx, singleAgent, client, {
      channelType: "D",
      post: { id: "dm-3", user_id: "user-alice", channel_id: "dm-chan-2", message: "Topic A" },
    });
    await handleMattermostPost(harness.ctx, singleAgent, client, {
      channelType: "D",
      post: { id: "dm-4", user_id: "user-alice", channel_id: "dm-chan-2", message: "Topic B" },
    });
    issues = await harness.ctx.issues.list({ companyId: "company-1", assigneeAgentId: "agent-2" });
    expect(issues).toHaveLength(1);
    const comments = await harness.ctx.issues.listComments(issues[0]!.id, "company-1");
    expect(comments).toHaveLength(2);
  });

  it("ingests text, image metadata, and handles oversized/unsupported attachments", async () => {
    const harness = createTestHarness({ manifest });
    harness.seed({
      companies: [{ id: "company-1", name: "ValuAid" } as never],
      agents: [{ id: "agent-1", companyId: "company-1", name: "Stan", status: "idle" } as never],
    });
    const { client } = createMockClient({
      files: {
        "f-md": { name: "notes.md", mime_type: "application/octet-stream", content: "# Notes\nHello" },
        "f-img": { name: "shot.png", mime_type: "image/png", content: Buffer.from("pngbytes") },
        "f-bin": { name: "archive.zip", mime_type: "application/zip", content: Buffer.from("zip") },
      },
    });

    await handleMattermostPost(harness.ctx, AGENT, client, {
      channelType: "O",
      post: {
        id: "post-files-1",
        user_id: "user-alice",
        channel_id: "chan-1",
        message: "@stan check these files",
        file_ids: ["f-md", "f-img", "f-bin", "f-big"],
        metadata: {
          files: [
            { id: "f-md", name: "notes.md", mime_type: "application/octet-stream", size: 13 },
            { id: "f-img", name: "shot.png", mime_type: "image/png", size: 8, width: 800, height: 600 },
            { id: "f-bin", name: "archive.zip", mime_type: "application/zip", size: 3 },
            { id: "f-big", name: "huge.bin", mime_type: "application/octet-stream", size: 12 * 1024 * 1024 },
          ],
        },
      },
    });

    const issues = await harness.ctx.issues.list({ companyId: "company-1" });
    expect(issues).toHaveLength(1);
    const docs = await harness.ctx.issues.documents.list(issues[0]!.id, "company-1");
    expect(docs.map((d) => d.title).sort()).toEqual(["notes.md", "shot.png"]);

    const comments = await harness.ctx.issues.listComments(issues[0]!.id, "company-1");
    const bodies = comments.map((c) => c.body).join("\n");
    expect(bodies).toContain("Image attached: shot.png");
    expect(bodies).toContain("Unsupported attachment received: \"archive.zip\"");
    expect(bodies).toContain("Skipped \"huge.bin\" — file too large");
  });

  it("retries transient 'Missing or unknown invocation scope' errors", async () => {
    const harness = createTestHarness({ manifest });
    harness.seed({
      companies: [{ id: "company-1", name: "ValuAid" } as never],
      agents: [{ id: "agent-1", companyId: "company-1", name: "Stan", status: "idle" } as never],
    });
    const { client } = createMockClient();

    const originalGet = harness.ctx.state.get.bind(harness.ctx.state);
    let failures = 0;
    harness.ctx.state.get = async (input) => {
      if (failures < 2) {
        failures += 1;
        throw new Error("Missing or unknown invocation scope");
      }
      return originalGet(input);
    };

    const processed = await handleMattermostPost(harness.ctx, AGENT, client, {
      channelType: "D",
      post: { id: "dm-retry-1", user_id: "user-alice", channel_id: "dm-chan", message: "retry test" },
    });
    expect(processed).toBe(true);
    expect(failures).toBe(2);
  });
});
