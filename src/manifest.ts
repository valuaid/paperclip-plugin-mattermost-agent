import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { PLUGIN_ID, PLUGIN_VERSION } from "./constants.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Mattermost Agent",
  description:
    "Connect one or more Paperclip agents to Mattermost via outbound WebSocket — @mention or DM to create issues and get replies.",
  author: "ValuAid",
  categories: ["automation", "connector"],
  capabilities: [
    "issues.read",
    "issues.create",
    "issues.update",
    "issues.wakeup",
    "issue.comments.read",
    "issue.comments.create",
    "issue.documents.read",
    "issue.documents.write",
    "plugin.state.read",
    "plugin.state.write",
    "http.outbound",
    "events.subscribe",
    "activity.log.write",
    "agents.read",
    "secrets.read-ref",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      mattermostUrl: {
        type: "string",
        title: "Default Mattermost URL",
        description:
          "Base URL of your Mattermost server (e.g. https://chat.valuaid.app). Can be overridden per agent.",
      },
      agents: {
        type: "array",
        title: "Agents",
        description:
          "One entry per Mattermost bot / Paperclip agent pair. Connects outbound via Mattermost WebSocket API.",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            agentId: {
              type: "string",
              title: "Agent ID",
              description: "The Paperclip agent UUID.",
            },
            companyId: {
              type: "string",
              title: "Company ID",
              description:
                "The Paperclip company UUID this agent belongs to (optional when configured per company).",
            },
            mattermostToken: {
              format: "secret-ref",
              title: "Mattermost Token",
              description:
                "Mattermost Bot Account token or Personal Access Token (plain string or Paperclip secret_ref).",
            },
            mattermostUrl: {
              type: "string",
              title: "Mattermost URL Override",
              description:
                "Optional Mattermost server URL override for this agent (defaults to top-level mattermostUrl).",
            },
            mattermostBotUserId: {
              type: "string",
              title: "Mattermost Bot User ID",
              description:
                "Optional override. Auto-discovered from /api/v4/users/me on startup.",
            },
            mattermostBotUsername: {
              type: "string",
              title: "Mattermost Bot Username",
              description:
                "Optional override (without @). Auto-discovered from /api/v4/users/me on startup.",
            },
            displayName: {
              type: "string",
              title: "Display Name",
              description: "Optional human-readable label for logs (e.g. 'Stan').",
            },
            dmThreadMode: {
              type: "string",
              enum: ["per-thread", "single-channel"],
              default: "per-thread",
              title: "DM Threading Mode",
              description:
                "per-thread (default): each top-level DM creates an issue and replies in-thread. single-channel: one persistent issue per DM channel.",
            },
            ignoreBots: {
              type: "boolean",
              default: true,
              title: "Ignore Bot & Webhook Posts",
              description:
                "Ignore posts from other bots or incoming webhooks to prevent infinite loops.",
            },
            sendTypingIndicator: {
              type: "boolean",
              default: true,
              title: "Send Typing Indicator",
              description:
                "Emit Mattermost typing indicator while processing an inbound message.",
            },
          },
          required: ["agentId", "mattermostToken"],
        },
      },
    },
    required: ["agents"],
  },
};

export default manifest;
