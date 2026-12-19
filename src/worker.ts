import {
  definePlugin,
  runWorker,
  type PluginConfigValidationResult,
  type PluginContext,
  type PluginEvent,
  type PluginHealthDiagnostics,
} from "@paperclipai/plugin-sdk";
import { stateKey } from "./constants.js";
import { MattermostClient, normalizeMattermostUrl, type FetchLike } from "./mattermost-client.js";
import { handleMattermostPost } from "./mattermost-events.js";
import { splitMattermostMessage } from "./mattermost-format.js";
import { MattermostWsClient, type WebSocketFactory } from "./mattermost-ws.js";
import { hasEventBeenSeen, markEventSeen } from "./state-dedupe.js";
import type {
  AgentConfig,
  ChannelEntry,
  PluginRuntimeConfig,
  ResolvedAgentConfig,
  SecretRef,
  TokenInput,
} from "./types.js";

export interface WorkerTestDeps {
  webSocketFactory?: WebSocketFactory;
  fetchImpl?: FetchLike;
}

interface AgentRuntime {
  key: string;
  scopeKey: string;
  config: ResolvedAgentConfig;
  rawTokenKey: string;
  client: MattermostClient;
  ws: MattermostWsClient;
}

function isSecretRef(value: unknown): value is SecretRef {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "secret_ref" &&
    typeof (value as { secretId?: unknown }).secretId === "string" &&
    (value as { secretId: string }).secretId.trim().length > 0
  );
}

function isValidTokenInput(value: unknown): value is TokenInput {
  return (typeof value === "string" && value.trim().length > 0) || isSecretRef(value);
}

function tokenKey(token: TokenInput): string {
  return typeof token === "string" ? `lit:${token}` : `ref:${token.secretId}:${token.version ?? "latest"}`;
}

function parseAgentEntry(
  raw: unknown,
  index: number,
  defaultMattermostUrl?: string,
  fallbackCompanyId?: string,
): AgentConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`agents[${index}] must be an object`);
  }
  const entry = raw as Record<string, unknown>;
  if (typeof entry.agentId !== "string" || entry.agentId.trim().length === 0) {
    throw new Error(`agents[${index}].agentId is required`);
  }
  if (!isValidTokenInput(entry.mattermostToken)) {
    throw new Error(`agents[${index}].mattermostToken must be a non-empty string or secret_ref`);
  }

  const companyId =
    typeof entry.companyId === "string" && entry.companyId.trim().length > 0
      ? entry.companyId.trim()
      : fallbackCompanyId;
  if (!companyId) {
    throw new Error(`agents[${index}].companyId is required`);
  }

  const mmUrlRaw =
    typeof entry.mattermostUrl === "string" && entry.mattermostUrl.trim().length > 0
      ? entry.mattermostUrl
      : defaultMattermostUrl;
  if (!mmUrlRaw) {
    throw new Error(`agents[${index}].mattermostUrl (or top-level mattermostUrl) is required`);
  }
  const normalizedUrl = normalizeMattermostUrl(mmUrlRaw);

  const dmThreadMode =
    entry.dmThreadMode === "single-channel" ? "single-channel" : "per-thread";

  return {
    agentId: entry.agentId.trim(),
    companyId,
    mattermostToken: entry.mattermostToken,
    mattermostUrl: normalizedUrl,
    mattermostBotUserId:
      typeof entry.mattermostBotUserId === "string" && entry.mattermostBotUserId.trim().length > 0
        ? entry.mattermostBotUserId.trim()
        : undefined,
    mattermostBotUsername:
      typeof entry.mattermostBotUsername === "string" && entry.mattermostBotUsername.trim().length > 0
        ? entry.mattermostBotUsername.trim().replace(/^@+/, "")
        : undefined,
    displayName:
      typeof entry.displayName === "string" && entry.displayName.trim().length > 0
        ? entry.displayName.trim()
        : undefined,
    dmThreadMode,
    ignoreBots: typeof entry.ignoreBots === "boolean" ? entry.ignoreBots : true,
    sendTypingIndicator:
      typeof entry.sendTypingIndicator === "boolean" ? entry.sendTypingIndicator : true,
  };
}

export function parseConfigOrNull(
  raw: Record<string, unknown>,
  fallbackCompanyId?: string,
): PluginRuntimeConfig | null {
  if (!Array.isArray(raw.agents) || raw.agents.length === 0) {
    return null;
  }
  const defaultUrl =
    typeof raw.mattermostUrl === "string" && raw.mattermostUrl.trim().length > 0
      ? normalizeMattermostUrl(raw.mattermostUrl)
      : undefined;

  return {
    mattermostUrl: defaultUrl,
    agents: raw.agents.map((item, idx) =>
      parseAgentEntry(item, idx, defaultUrl, fallbackCompanyId),
    ),
  };
}

async function resolveToken(
  ctx: PluginContext,
  token: TokenInput,
  companyId: string,
  index: number,
): Promise<string> {
  if (typeof token === "string") return token;
  return ctx.secrets.resolve(token, {
    companyId,
    configPath: `agents[${index}].mattermostToken`,
  });
}

async function postAgentReplyToMattermost(
  ctx: PluginContext,
  runtime: AgentRuntime,
  event: PluginEvent,
): Promise<void> {
  const payload = event.payload as { commentId?: string } | undefined;
  const commentId = payload?.commentId;
  const issueId = event.entityId;
  if (!commentId || !issueId) return;

  const dedupeId = `mm-comment:${commentId}`;
  if (await hasEventBeenSeen(ctx, runtime.config.companyId, runtime.config.agentId, dedupeId)) {
    return;
  }

  const channelMap =
    ((await ctx.state.get({
      scopeKind: "company",
      scopeId: runtime.config.companyId,
      stateKey: stateKey.issueChannelMap(runtime.config.agentId),
    })) as Record<string, ChannelEntry> | null) ?? {};

  const entry = channelMap[issueId];
  if (!entry) return;

  const comments = await ctx.issues.listComments(issueId, runtime.config.companyId);
  const comment = comments.find((c) => c.id === commentId);
  if (!comment) return;

  const chunks = splitMattermostMessage(comment.body);
  for (const chunk of chunks) {
    await runtime.client.createPost({
      channelId: entry.channelId,
      rootId: entry.rootId || undefined,
      message: chunk,
    });
  }

  await markEventSeen(ctx, runtime.config.companyId, runtime.config.agentId, dedupeId);
}

export function createMattermostPlugin(deps: WorkerTestDeps = {}) {
  let currentContext: PluginContext | null = null;
  const runtimes = new Map<string, AgentRuntime>();
  const scopedConfigs = new Map<string, PluginRuntimeConfig>();

  function getFetch(): FetchLike {
    // Use Node's global fetch for outbound Mattermost calls so proactive WebSocket
    // callbacks never fail Paperclip's host-side invocation-scope check on http.fetch.
    return deps.fetchImpl ?? globalThis.fetch;
  }

  async function stopScopeRuntimes(scopeKey: string): Promise<void> {
    for (const [key, rt] of runtimes.entries()) {
      if (rt.scopeKey === scopeKey) {
        rt.ws.close();
        runtimes.delete(key);
      }
    }
  }

  async function applyScopeConfig(
    ctx: PluginContext,
    scopeKey: string,
    raw: Record<string, unknown>,
    fallbackCompanyId?: string,
  ): Promise<void> {
    const parsed = parseConfigOrNull(raw, fallbackCompanyId);
    if (!parsed) {
      scopedConfigs.delete(scopeKey);
      await stopScopeRuntimes(scopeKey);
      return;
    }

    scopedConfigs.set(scopeKey, parsed);
    const desiredKeys = new Set<string>();
    const fetchImpl = getFetch();

    for (let i = 0; i < parsed.agents.length; i++) {
      const entry = parsed.agents[i]!;
      const companyId = entry.companyId!;
      const rtKey = `${scopeKey}:${companyId}:${entry.agentId}`;
      desiredKeys.add(rtKey);

      const resolvedToken = await resolveToken(ctx, entry.mattermostToken, companyId, i);
      const client = new MattermostClient(entry.mattermostUrl!, resolvedToken, fetchImpl);
      const me = await client.getMe();

      const resolved: ResolvedAgentConfig = {
        agentId: entry.agentId,
        companyId,
        mattermostUrl: entry.mattermostUrl!,
        mattermostToken: entry.mattermostToken,
        bot: {
          userId: entry.mattermostBotUserId ?? me.id,
          username: entry.mattermostBotUsername ?? me.username,
        },
        displayName: entry.displayName,
        dmThreadMode: entry.dmThreadMode,
        ignoreBots: entry.ignoreBots,
        sendTypingIndicator: entry.sendTypingIndicator,
      };

      const existing = runtimes.get(rtKey);
      const nextTokenKey = tokenKey(entry.mattermostToken);
      const unchanged =
        existing &&
        existing.config.mattermostUrl === resolved.mattermostUrl &&
        existing.rawTokenKey === nextTokenKey &&
        existing.config.bot.userId === resolved.bot.userId &&
        existing.config.bot.username === resolved.bot.username &&
        existing.config.dmThreadMode === resolved.dmThreadMode &&
        existing.config.ignoreBots === resolved.ignoreBots &&
        existing.config.sendTypingIndicator === resolved.sendTypingIndicator;

      if (unchanged) {
        existing.config.displayName = resolved.displayName;
        continue;
      }

      if (existing) {
        existing.ws.close();
        runtimes.delete(rtKey);
      }

      const ws = new MattermostWsClient({
        baseUrl: resolved.mattermostUrl,
        token: resolvedToken,
        webSocketFactory: deps.webSocketFactory,
        logger: ctx.logger,
        onConnected: () => {
          ctx.logger.info("Connected agent to Mattermost WebSocket", {
            agentId: resolved.agentId,
            displayName: resolved.displayName,
            botUsername: resolved.bot.username,
            mattermostUrl: resolved.mattermostUrl,
          });
        },
        onPosted: async (posted) => {
          await handleMattermostPost(ctx, resolved, client, posted);
        },
      });

      const runtime: AgentRuntime = {
        key: rtKey,
        scopeKey,
        config: resolved,
        rawTokenKey: nextTokenKey,
        client,
        ws,
      };
      runtimes.set(rtKey, runtime);
      ws.connect();
    }

    for (const [key, rt] of runtimes.entries()) {
      if (rt.scopeKey === scopeKey && !desiredKeys.has(key)) {
        rt.ws.close();
        runtimes.delete(key);
      }
    }
  }

  return definePlugin({
    multiCompanyConfig: true,

    async setup(ctx) {
      currentContext = ctx;

      ctx.events.on("issue.comment.created", async (event) => {
        if (event.actorType !== "agent" || !event.actorId) return;
        for (const runtime of runtimes.values()) {
          if (
            runtime.config.agentId === event.actorId &&
            runtime.config.companyId === event.companyId
          ) {
            await postAgentReplyToMattermost(ctx, runtime, event);
          }
        }
      });

      // Do not call ctx.config.get() without a companyId during setup(): Paperclip 2026.12+
      // rejects unscoped config.get calls. Normal activation delivers config via onConfigChanged();
      // for worker restarts, fall back to re-fetching saved companyIds via ctx.config.get(companyId).
      const bootTimer = setTimeout(() => {
        if (runtimes.size > 0) return;
        void ctx.state
          .get({ scopeKind: "instance", stateKey: "configured-companies" })
          .then(async (saved) => {
            if (runtimes.size > 0 || !Array.isArray(saved)) return;
            for (const companyId of saved) {
              if (typeof companyId !== "string" || !companyId) continue;
              try {
                const companyCfg = await ctx.config.get(companyId);
                await applyScopeConfig(ctx, companyId, companyCfg, companyId);
              } catch (err) {
                ctx.logger.warn("Deferred company config load failed", {
                  companyId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          })
          .catch(() => {});
      }, 5_000);
      bootTimer.unref?.();
    },

    async onConfigChanged(newConfig, changeCtx) {
      const ctx = currentContext;
      if (!ctx) return;
      const scopeKey = changeCtx?.companyId ?? "__instance__";
      if (changeCtx?.companyId) {
        const existing =
          ((await ctx.state.get({
            scopeKind: "instance",
            stateKey: "configured-companies",
          })) as string[] | null) ?? [];
        if (!existing.includes(changeCtx.companyId)) {
          await ctx.state.set(
            { scopeKind: "instance", stateKey: "configured-companies" },
            [...existing, changeCtx.companyId],
          );
        }
      }
      await applyScopeConfig(ctx, scopeKey, newConfig, changeCtx?.companyId ?? undefined);
    },

    async onValidateConfig(config): Promise<PluginConfigValidationResult> {
      const ctx = currentContext;
      const errors: string[] = [];
      const warnings: string[] = [];

      let parsed: PluginRuntimeConfig | null;
      try {
        parsed = parseConfigOrNull(config);
      } catch (err) {
        return {
          ok: false,
          errors: [err instanceof Error ? err.message : String(err)],
        };
      }

      if (!parsed) {
        return {
          ok: false,
          errors: ["config.agents must be a non-empty array"],
        };
      }

      if (!ctx) {
        return { ok: true, warnings: ["Worker context not initialized; skipped live probe"] };
      }

      const fetchImpl = getFetch();
      for (let i = 0; i < parsed.agents.length; i++) {
        const entry = parsed.agents[i]!;
        const label = entry.displayName ?? entry.agentId;
        try {
          const token = await resolveToken(ctx, entry.mattermostToken, entry.companyId!, i);
          const client = new MattermostClient(entry.mattermostUrl!, token, fetchImpl);
          const me = await client.getMe();
          if (entry.mattermostBotUserId && entry.mattermostBotUserId !== me.id) {
            warnings.push(
              `Agent ${label}: configured mattermostBotUserId (${entry.mattermostBotUserId}) differs from token owner (${me.id})`,
            );
          }
          if (entry.mattermostBotUsername && entry.mattermostBotUsername !== me.username) {
            warnings.push(
              `Agent ${label}: configured mattermostBotUsername (${entry.mattermostBotUsername}) differs from token owner (${me.username})`,
            );
          }
        } catch (err) {
          errors.push(`Agent ${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      return {
        ok: errors.length === 0,
        ...(errors.length ? { errors } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    },

    async onHealth(): Promise<PluginHealthDiagnostics> {
      if (runtimes.size === 0) {
        return {
          status: "degraded",
          message: "No Mattermost agents configured yet.",
        };
      }

      const list = [...runtimes.values()];
      const connectedCount = list.filter((rt) => rt.ws.connected).length;
      const details = Object.fromEntries(
        list.map((rt) => [
          rt.config.agentId,
          {
            displayName: rt.config.displayName,
            botUsername: rt.config.bot.username,
            connected: rt.ws.connected,
            lastError: rt.ws.lastError,
            reconnectAttempts: rt.ws.reconnectAttempts,
          },
        ]),
      );

      if (connectedCount === list.length) {
        return {
          status: "ok",
          message: `${connectedCount}/${list.length} Mattermost agent WebSocket(s) connected.`,
          details,
        };
      }

      return {
        status: connectedCount > 0 ? "degraded" : "error",
        message: `${connectedCount}/${list.length} Mattermost agent WebSocket(s) connected.`,
        details,
      };
    },

    async onIdleDrain() {
      return runtimes.size > 0 ? "present" : "none";
    },

    async onShutdown() {
      for (const rt of runtimes.values()) {
        rt.ws.close();
      }
      runtimes.clear();
      scopedConfigs.clear();
    },
  });
}

const plugin = createMattermostPlugin();
export default plugin;

// Only auto-start worker RPC loop when launched as a Paperclip worker process, not during Vitest unit tests.
if (!process.env.VITEST) {
  runWorker(plugin, import.meta.url);
}
