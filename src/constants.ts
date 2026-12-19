export const PLUGIN_ID = "paperclip-mattermost-agent";
export const PLUGIN_VERSION = "0.1.0";
export const ISSUE_ORIGIN_KIND = `plugin:${PLUGIN_ID}` as const;

export const ATTACHMENT_KEY_PREFIX = "mm-attachment";
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_POST_LENGTH = 15_000; // Safe margin below Mattermost default 16,383 MaxPostSize
export const SEEN_EVENT_IDS_CAP = 1000;

export const WS_HEARTBEAT_INTERVAL_MS = 30_000;
export const WS_SILENCE_TIMEOUT_MS = 90_000;
export const WS_MAX_BACKOFF_MS = 60_000;
export const WS_AUTH_FAIL_BACKOFF_MS = 15_000;

// State keys namespaced by agentId so multiple agents share one plugin instance cleanly.
export const stateKey = {
  threadIssueMap: (agentId: string) => `${agentId}:thread-issue-map`,
  issueChannelMap: (agentId: string) => `${agentId}:issue-channel-map`,
  seenEventIds: (agentId: string) => `${agentId}:seen-event-ids`,
};
