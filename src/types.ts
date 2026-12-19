export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number | "latest";
}

export type TokenInput = string | SecretRef;

export type DmThreadMode = "per-thread" | "single-channel";

export interface AgentConfig {
  agentId: string;
  companyId?: string;
  mattermostToken: TokenInput;
  mattermostUrl?: string;
  mattermostBotUserId?: string;
  mattermostBotUsername?: string;
  displayName?: string;
  dmThreadMode: DmThreadMode;
  ignoreBots: boolean;
  sendTypingIndicator: boolean;
}

export interface PluginRuntimeConfig {
  mattermostUrl?: string;
  agents: AgentConfig[];
}

export interface ResolvedBotIdentity {
  userId: string;
  username: string;
}

export interface ResolvedAgentConfig {
  agentId: string;
  companyId: string;
  mattermostUrl: string;
  mattermostToken: TokenInput;
  bot: ResolvedBotIdentity;
  displayName?: string;
  dmThreadMode: DmThreadMode;
  ignoreBots: boolean;
  sendTypingIndicator: boolean;
}

/**
 * Mattermost channel types:
 * - "D": Direct message
 * - "G": Group message (multi-user DM)
 * - "O": Open (public) channel
 * - "P": Private channel
 */
export type MattermostChannelType = "D" | "G" | "O" | "P" | (string & {});

export interface ChannelEntry {
  channelId: string;
  rootId: string;
  channelType?: MattermostChannelType;
}

export interface MattermostUser {
  id: string;
  username: string;
  first_name?: string;
  last_name?: string;
  nickname?: string;
  is_bot?: boolean;
}

export interface MattermostFileInfo {
  id: string;
  name: string;
  extension?: string;
  size: number;
  mime_type?: string;
  width?: number;
  height?: number;
}

export interface MattermostPost {
  id: string;
  create_at?: number;
  update_at?: number;
  user_id: string;
  channel_id: string;
  root_id?: string;
  message?: string;
  type?: string;
  props?: Record<string, unknown>;
  file_ids?: string[];
  metadata?: {
    files?: MattermostFileInfo[];
  };
}

export interface MattermostPostedEvent {
  post: MattermostPost;
  channelType: MattermostChannelType;
  channelName?: string;
  channelDisplayName?: string;
  senderName?: string;
  mentions?: string[];
}
