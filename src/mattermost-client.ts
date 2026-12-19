import type { MattermostFileInfo, MattermostPost, MattermostUser } from "./types.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class MattermostApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;

  constructor(method: string, path: string, status: number, bodyText: string) {
    super(`Mattermost ${method} ${path} failed (${status}): ${bodyText.slice(0, 200)}`);
    this.name = "MattermostApiError";
    this.method = method;
    this.path = path;
    this.status = status;
  }
}

export function normalizeMattermostUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Mattermost URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Mattermost URL must use http or https: "${rawUrl}"`);
  }
  return trimmed;
}

const USER_CACHE_TTL_MS = 5 * 60_000;
const USER_CACHE_MAX_ENTRIES = 500;

export class MattermostClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly userCache = new Map<string, { name: string; expiresAt: number }>();

  constructor(baseUrl: string, token: string, fetchImpl: FetchLike = globalThis.fetch) {
    this.baseUrl = normalizeMattermostUrl(baseUrl);
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v4${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MattermostApiError(method, path, res.status, text);
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async getMe(): Promise<MattermostUser> {
    return this.requestJson<MattermostUser>("GET", "/users/me");
  }

  async getUser(userId: string): Promise<MattermostUser> {
    return this.requestJson<MattermostUser>("GET", `/users/${encodeURIComponent(userId)}`);
  }

  async getUserDisplayName(userId: string): Promise<string> {
    if (!userId) return "Unknown";
    const now = Date.now();
    const cached = this.userCache.get(userId);
    if (cached && cached.expiresAt > now) {
      return cached.name;
    }

    try {
      const user = await this.getUser(userId);
      const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
      const name = fullName || user.nickname || user.username || userId;
      if (this.userCache.size >= USER_CACHE_MAX_ENTRIES) {
        const oldestKey = this.userCache.keys().next().value;
        if (oldestKey) this.userCache.delete(oldestKey);
      }
      this.userCache.set(userId, { name, expiresAt: now + USER_CACHE_TTL_MS });
      return name;
    } catch {
      return userId;
    }
  }

  async createPost(input: {
    channelId: string;
    message: string;
    rootId?: string;
  }): Promise<MattermostPost> {
    const payload: Record<string, unknown> = {
      channel_id: input.channelId,
      message: input.message,
    };
    if (input.rootId) {
      payload.root_id = input.rootId;
    }
    return this.requestJson<MattermostPost>("POST", "/posts", payload);
  }

  async deletePost(postId: string): Promise<void> {
    await this.requestJson<unknown>("DELETE", `/posts/${encodeURIComponent(postId)}`);
  }

  async addReaction(userId: string, postId: string, emojiName: string): Promise<void> {
    await this.requestJson<unknown>("POST", "/reactions", {
      user_id: userId,
      post_id: postId,
      emoji_name: emojiName,
    });
  }

  async sendTyping(channelId: string, parentId?: string): Promise<void> {
    await this.requestJson<unknown>("POST", "/users/me/typing", {
      channel_id: channelId,
      ...(parentId ? { parent_id: parentId } : {}),
    });
  }

  async getFileInfo(fileId: string): Promise<MattermostFileInfo> {
    return this.requestJson<MattermostFileInfo>("GET", `/files/${encodeURIComponent(fileId)}/info`);
  }

  fileDownloadUrl(fileId: string): string {
    return `${this.baseUrl}/api/v4/files/${encodeURIComponent(fileId)}`;
  }

  async downloadFileBytes(fileId: string): Promise<Buffer> {
    const res = await this.fetchImpl(this.fileDownloadUrl(fileId), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MattermostApiError("GET", `/files/${fileId}`, res.status, text);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async downloadFileText(fileId: string): Promise<string> {
    const res = await this.fetchImpl(this.fileDownloadUrl(fileId), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new MattermostApiError("GET", `/files/${fileId}`, res.status, text);
    }
    return res.text();
  }
}
