import { createRequire } from "node:module";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  ATTACHMENT_KEY_PREFIX,
  ATTACHMENT_MAX_BYTES,
  ISSUE_ORIGIN_KIND,
  stateKey,
} from "./constants.js";
import type { MattermostClient } from "./mattermost-client.js";
import { hasEventBeenSeen, markEventSeen } from "./state-dedupe.js";
import type {
  ChannelEntry,
  MattermostFileInfo,
  MattermostPost,
  MattermostPostedEvent,
  ResolvedAgentConfig,
} from "./types.js";

const require = createRequire(import.meta.url);
// Import pdf-parse's core module directly to avoid index.js's test-file side effect in ESM.
const pdfParse = require("pdf-parse/lib/pdf-parse.js") as (
  dataBuffer: Buffer,
) => Promise<{ text: string }>;

const inFlightPostIds = new Set<string>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function channelThreadKey(channelId: string, rootId: string): string {
  return `${channelId}:${rootId}`;
}

function dmChannelKey(channelId: string): string {
  return `dm:${channelId}`;
}

function dmThreadKey(channelId: string, rootId: string): string {
  return `dm:${channelId}:${rootId}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCodeForMentionScan(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/**
 * Checks whether a Mattermost post explicitly @mentions the bot's username
 * outside of code blocks/inline code and without matching emails or prefixes.
 * Broadcast mentions (@channel, @here, @all) do not trigger agent replies.
 */
export function postMentionsBot(post: MattermostPost, botUsername: string): boolean {
  const cleanUsername = botUsername.replace(/^@+/, "").trim();
  if (!cleanUsername) return false;

  const scanned = stripCodeForMentionScan(post.message ?? "");
  const pattern = new RegExp(`(^|[^a-zA-Z0-9._-])@${escapeRegex(cleanUsername)}(?![a-zA-Z0-9._-])`, "i");
  return pattern.test(scanned);
}

export function shouldIgnorePost(
  post: MattermostPost,
  agent: ResolvedAgentConfig,
): boolean {
  if (post.user_id === agent.bot.userId) return true;
  if (post.type && post.type.trim().length > 0) return true;
  if (agent.ignoreBots) {
    const fromBot = post.props?.from_bot === "true" || post.props?.from_bot === true;
    const fromWebhook = post.props?.from_webhook === "true" || post.props?.from_webhook === true;
    if (fromBot || fromWebhook) return true;
  }
  return false;
}

function mattermostMessageBody(post: MattermostPost): string {
  const text = (post.message ?? "").trim();
  if (text.length > 0) return text;
  const fileCount = post.file_ids?.length ?? 0;
  if (fileCount > 0) {
    return `[Mattermost message with ${fileCount} attachment${fileCount === 1 ? "" : "s"}]`;
  }
  return "[Mattermost message]";
}

export function postDedupeId(postId: string): string {
  return `mm-post:${postId}`;
}

export function firstMessageTitle(post: MattermostPost, botUsername?: string): string {
  let body = mattermostMessageBody(post);
  if (botUsername) {
    const clean = botUsername.replace(/^@+/, "").trim();
    if (clean) {
      const mentionRe = new RegExp(`(^|[^a-zA-Z0-9._-])@${escapeRegex(clean)}(?![a-zA-Z0-9._-])`, "gi");
      body = body.replace(mentionRe, "$1");
    }
  }
  const firstLine =
    body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  if (!firstLine) return "Mattermost message";
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

function formatCommentWithAttribution(
  post: MattermostPost,
  displayName: string,
): string {
  const body = mattermostMessageBody(post);
  const header = displayName ? `**Mattermost · ${displayName}**` : "**Mattermost**";
  return `${header}\n\n${body}`;
}

async function readThreadMap(
  ctx: PluginContext,
  companyId: string,
  agentId: string,
): Promise<Record<string, string>> {
  return (
    ((await ctx.state.get({
      scopeKind: "company",
      scopeId: companyId,
      stateKey: stateKey.threadIssueMap(agentId),
    })) as Record<string, string> | null) ?? {}
  );
}

async function readChannelMap(
  ctx: PluginContext,
  companyId: string,
  agentId: string,
): Promise<Record<string, ChannelEntry>> {
  return (
    ((await ctx.state.get({
      scopeKind: "company",
      scopeId: companyId,
      stateKey: stateKey.issueChannelMap(agentId),
    })) as Record<string, ChannelEntry> | null) ?? {}
  );
}

async function persistThreadMaps(
  ctx: PluginContext,
  companyId: string,
  agentId: string,
  threadMap: Record<string, string>,
  channelMap: Record<string, ChannelEntry>,
): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, stateKey: stateKey.threadIssueMap(agentId) },
    threadMap,
  );
  await ctx.state.set(
    { scopeKind: "company", scopeId: companyId, stateKey: stateKey.issueChannelMap(agentId) },
    channelMap,
  );
}

// ---------------------------------------------------------------------------
// File attachment ingestion
// ---------------------------------------------------------------------------

/**
 * Builds a Paperclip-compatible document key matching `^[a-z0-9][a-z0-9_-]*$`
 * with a maximum length of 64 characters.
 */
export function toDocumentKey(fileName: string, fileId: string): string {
  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const namePart = slug(fileName).slice(0, 28).replace(/-+$/g, "");
  const idPart = slug(fileId).slice(0, 20);
  const raw = [ATTACHMENT_KEY_PREFIX, namePart, idPart].filter(Boolean).join("-");
  return raw.slice(0, 64).replace(/-+$/g, "");
}

const TEXT_EXTENSIONS = new Set(["md", "txt", "json", "yaml", "yml", "csv", "log", "ts", "js", "py"]);

function isTextLikeFile(file: MattermostFileInfo): boolean {
  const mime = (file.mime_type ?? "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/x-yaml"
  ) {
    return true;
  }
  const ext = (file.extension || file.name.split(".").pop() || "").toLowerCase();
  return (mime === "" || mime === "application/octet-stream") && TEXT_EXTENSIONS.has(ext);
}

async function ingestSingleFile(
  ctx: PluginContext,
  client: MattermostClient,
  fileId: string,
  metaFromPost: MattermostFileInfo | undefined,
  issueId: string,
  companyId: string,
): Promise<void> {
  const file = metaFromPost ?? (await client.getFileInfo(fileId));
  const mime = (file.mime_type ?? "application/octet-stream").toLowerCase();

  if (file.size > ATTACHMENT_MAX_BYTES) {
    await ctx.issues.createComment(
      issueId,
      `[Mattermost attachment] Skipped "${file.name}" — file too large (${(file.size / (1024 * 1024)).toFixed(1)} MB, limit 10 MB).`,
      companyId,
    );
    return;
  }

  const key = toDocumentKey(file.name, file.id);
  const existing = await ctx.issues.documents.get(issueId, key, companyId);
  if (existing) return;

  if (mime.startsWith("image/")) {
    await ctx.issues.documents.upsert({
      issueId,
      key,
      companyId,
      title: file.name,
      body: [
        `# Mattermost image attachment: ${file.name}`,
        "",
        `- Mattermost file ID: ${file.id}`,
        `- MIME type: ${mime}`,
        `- Size: ${file.size} bytes`,
        file.width && file.height ? `- Dimensions: ${file.width}x${file.height}` : null,
        `- Download URL: ${client.fileDownloadUrl(file.id)}`,
        "",
        "This image was attached in Mattermost. If visual details are required and the agent cannot access the image content directly, ask the requester to describe the relevant parts or provide a text/PDF spec.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    await ctx.issues.createComment(
      issueId,
      `[Mattermost attachment] Image attached: ${file.name} (${mime}).`,
      companyId,
    );
    return;
  }

  const isPdf = mime === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const isText = isTextLikeFile(file);

  if (!isPdf && !isText) {
    await ctx.issues.createComment(
      issueId,
      `[Mattermost attachment] Unsupported attachment received: "${file.name}" (${mime}, ${(file.size / 1024).toFixed(1)} KB).`,
      companyId,
    );
    return;
  }

  let body: string;
  if (isPdf) {
    const buffer = await client.downloadFileBytes(file.id);
    const parsed = await pdfParse(buffer);
    body = parsed.text;
  } else {
    body = await client.downloadFileText(file.id);
  }

  await ctx.issues.documents.upsert({
    issueId,
    key,
    companyId,
    title: file.name,
    body,
  });
}

async function ingestFileAttachments(
  ctx: PluginContext,
  client: MattermostClient,
  post: MattermostPost,
  issueId: string,
  companyId: string,
): Promise<void> {
  const fileIds = post.file_ids ?? [];
  if (fileIds.length === 0) return;

  const metaById = new Map<string, MattermostFileInfo>();
  for (const f of post.metadata?.files ?? []) {
    metaById.set(f.id, f);
  }

  for (const fileId of fileIds) {
    try {
      await ingestSingleFile(ctx, client, fileId, metaById.get(fileId), issueId, companyId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.issues.createComment(
        issueId,
        `[Mattermost attachment] Failed to ingest file "${fileId}": ${msg}`,
        companyId,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Best-effort UX feedback (never fails message ingestion)
// ---------------------------------------------------------------------------

async function sendBestEffortFeedback(
  client: MattermostClient,
  agent: ResolvedAgentConfig,
  post: MattermostPost,
  replyRootId: string,
): Promise<void> {
  try {
    await client.addReaction(agent.bot.userId, post.id, "eyes");
  } catch {
    // non-fatal
  }
  if (agent.sendTypingIndicator) {
    try {
      await client.sendTyping(post.channel_id, replyRootId || undefined);
    } catch {
      // non-fatal
    }
  }
}

// ---------------------------------------------------------------------------
// New-issue & continuation paths
// ---------------------------------------------------------------------------

async function handleNewConversation(
  ctx: PluginContext,
  agent: ResolvedAgentConfig,
  client: MattermostClient,
  posted: MattermostPostedEvent,
  mapKey: string,
  replyRootId: string,
): Promise<void> {
  const { post, channelType } = posted;
  const issue = await ctx.issues.create({
    companyId: agent.companyId,
    title: firstMessageTitle(post, agent.bot.username),
    description: mattermostMessageBody(post),
    assigneeAgentId: agent.agentId,
    status: "todo",
    originKind: ISSUE_ORIGIN_KIND,
    originId: mapKey,
  });

  const [threadMap, channelMap] = await Promise.all([
    readThreadMap(ctx, agent.companyId, agent.agentId),
    readChannelMap(ctx, agent.companyId, agent.agentId),
  ]);
  threadMap[mapKey] = issue.id;
  channelMap[issue.id] = {
    channelId: post.channel_id,
    rootId: replyRootId,
    channelType,
  };
  await persistThreadMaps(ctx, agent.companyId, agent.agentId, threadMap, channelMap);

  const displayName =
    (await client.getUserDisplayName(post.user_id)) ||
    posted.senderName?.replace(/^@/, "") ||
    post.user_id;

  await ctx.issues.createComment(
    issue.id,
    formatCommentWithAttribution(post, displayName),
    agent.companyId,
  );

  if (post.file_ids?.length) {
    await ingestFileAttachments(ctx, client, post, issue.id, agent.companyId);
  }

  await ctx.issues.requestWakeup(issue.id, agent.companyId, {
    reason: "Mattermost message received",
    contextSource: PLUGIN_ORIGIN_SOURCE,
    idempotencyKey: postDedupeId(post.id),
  });

  await sendBestEffortFeedback(client, agent, post, replyRootId);
}

const PLUGIN_ORIGIN_SOURCE = "paperclip-mattermost-agent";

async function ensureChatContinuationIsWakeable(
  ctx: PluginContext,
  agent: ResolvedAgentConfig,
  issueId: string,
): Promise<void> {
  const issue = await ctx.issues.get(issueId, agent.companyId);
  if (!issue) {
    throw new Error(`Tracked Mattermost issue not found: ${issueId}`);
  }
  if (issue.status === "done") {
    await ctx.issues.update(issueId, { status: "todo" }, agent.companyId, {
      actorAgentId: agent.agentId,
    });
  }
}

async function handleContinuation(
  ctx: PluginContext,
  agent: ResolvedAgentConfig,
  client: MattermostClient,
  posted: MattermostPostedEvent,
  issueId: string,
  replyRootId: string,
): Promise<void> {
  const { post } = posted;
  await ensureChatContinuationIsWakeable(ctx, agent, issueId);

  const displayName =
    (await client.getUserDisplayName(post.user_id)) ||
    posted.senderName?.replace(/^@/, "") ||
    post.user_id;

  await ctx.issues.createComment(
    issueId,
    formatCommentWithAttribution(post, displayName),
    agent.companyId,
  );

  if (post.file_ids?.length) {
    await ingestFileAttachments(ctx, client, post, issueId, agent.companyId);
  }

  await ctx.issues.requestWakeup(issueId, agent.companyId, {
    reason: "Mattermost thread reply",
    contextSource: PLUGIN_ORIGIN_SOURCE,
    idempotencyKey: postDedupeId(post.id),
  });

  await sendBestEffortFeedback(client, agent, post, replyRootId);
}

// ---------------------------------------------------------------------------
// Main inbound entrypoint
// ---------------------------------------------------------------------------

function isInvocationScopeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("Missing or unknown invocation scope");
}

async function withScopeRetry<T>(fn: () => Promise<T>): Promise<T> {
  const delays = [300, 600, 1200];
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delays.length || !isInvocationScopeError(err)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
      attempt += 1;
    }
  }
}

export async function handleMattermostPost(
  ctx: PluginContext,
  agent: ResolvedAgentConfig,
  client: MattermostClient,
  posted: MattermostPostedEvent,
): Promise<boolean> {
  const { post } = posted;
  if (shouldIgnorePost(post, agent)) return false;

  const dedupeId = postDedupeId(post.id);
  const flightKey = `${agent.agentId}:${post.id}`;
  if (inFlightPostIds.has(flightKey)) return false;

  inFlightPostIds.add(flightKey);
  try {
    return await withScopeRetry(async () => {
      if (await hasEventBeenSeen(ctx, agent.companyId, agent.agentId, dedupeId)) {
        return false;
      }

      const processed = await routeMattermostPost(ctx, agent, client, posted);
      if (processed) {
        await markEventSeen(ctx, agent.companyId, agent.agentId, dedupeId);
      }
      return processed;
    });
  } finally {
    inFlightPostIds.delete(flightKey);
  }
}

async function routeMattermostPost(
  ctx: PluginContext,
  agent: ResolvedAgentConfig,
  client: MattermostClient,
  posted: MattermostPostedEvent,
): Promise<boolean> {
  const { post, channelType } = posted;

  // 1. Direct message (1:1 DM)
  if (channelType === "D") {
    const threadMap = await readThreadMap(ctx, agent.companyId, agent.agentId);
    if (agent.dmThreadMode === "single-channel") {
      const key = dmChannelKey(post.channel_id);
      const replyRootId = post.root_id || "";
      const existingIssueId = threadMap[key];
      if (existingIssueId) {
        await handleContinuation(ctx, agent, client, posted, existingIssueId, replyRootId);
      } else {
        await handleNewConversation(ctx, agent, client, posted, key, replyRootId);
      }
      return true;
    }

    // Default: "per-thread" (Mattermost CRT-native)
    const rootId = post.root_id || post.id;
    const key = dmThreadKey(post.channel_id, rootId);
    const existingIssueId = threadMap[key];
    if (existingIssueId) {
      await handleContinuation(ctx, agent, client, posted, existingIssueId, rootId);
    } else {
      await handleNewConversation(ctx, agent, client, posted, key, rootId);
    }
    return true;
  }

  // 2. Public channel ("O"), Private channel ("P"), or Group DM ("G"):
  //    a) Explicit @mention of this bot
  if (postMentionsBot(post, agent.bot.username)) {
    const threadMap = await readThreadMap(ctx, agent.companyId, agent.agentId);
    const rootId = post.root_id || post.id;
    const key = channelThreadKey(post.channel_id, rootId);
    const existingIssueId = threadMap[key];
    if (existingIssueId) {
      await handleContinuation(ctx, agent, client, posted, existingIssueId, rootId);
    } else {
      await handleNewConversation(ctx, agent, client, posted, key, rootId);
    }
    return true;
  }

  //    b) Untagged follow-up inside an already-tracked thread
  if (post.root_id) {
    const threadMap = await readThreadMap(ctx, agent.companyId, agent.agentId);
    const key = channelThreadKey(post.channel_id, post.root_id);
    const existingIssueId = threadMap[key];
    if (existingIssueId) {
      await handleContinuation(ctx, agent, client, posted, existingIssueId, post.root_id);
      return true;
    }
  }

  return false;
}
