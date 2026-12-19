# @valuaid/paperclip-plugin-mattermost-agent

Connect one or more [Paperclip](https://paperclip.dev) agents to Mattermost. Each configured agent connects over Mattermost's outbound WebSocket API (`/api/v4/websocket`) — no inbound webhook port or public callback URL is required — and answers `@mentions`, tracked thread replies, and DMs across public channels, private channels, group messages, and direct messages.

Rebased from `@cartage/paperclip-plugin-slack-agent` onto Mattermost API v4 and `@paperclipai/plugin-sdk@^2026.1214.0`.

## Features

- **Multi-agent in one plugin**: Configure one or more Paperclip agents in `agents[]`, each with its own Mattermost Bot Account token or Personal Access Token (plaintext or Paperclip `secret_ref`).
- **Auto-discovered bot identity**: Automatically resolves `botUserId` and `botUsername` via `GET /api/v4/users/me` on startup.
- **Outbound WebSocket transport**: Connects to `wss://<host>/api/v4/websocket` with `authentication_challenge`, 30s ping heartbeat, 90s silence watchdog, and exponential backoff with jitter.
- **Native GFM & safe chunking**: Preserves Mattermost GitHub-Flavored Markdown and splits responses exceeding 15,000 characters into sequential thread posts without breaking fenced code blocks.
- **CRT-friendly DM threading**: Defaults to `"per-thread"` (`dmThreadMode`), with `"single-channel"` also supported.
- **File attachment ingestion**: Downloads `post.file_ids` up to 10 MB — text/Markdown/JSON/YAML/CSV and PDFs are attached as Paperclip issue documents; images are recorded with metadata.
- **Deduplication & retry safety**: Tracks processed Mattermost post IDs (`mm-post:<id>`) and Paperclip comment IDs (`mm-comment:<id>`) only after side effects commit.

## Install

### Option A: From npm (once published)

```bash
curl -X POST "$PAPERCLIP_URL/api/plugins/install" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "packageName": "@valuaid/paperclip-plugin-mattermost-agent", "version": "0.1.0" }'
```

### Option B: From a local directory on the Paperclip host/container

Build the package and copy `package.json`, `dist/`, and production `node_modules/` to the Paperclip host (e.g., `/paperclip/plugins/paperclip-plugin-mattermost-agent`), then install with `isLocalPath: true`:

```bash
pnpm build
curl -X POST "$PAPERCLIP_URL/api/plugins/install" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "packageName": "/paperclip/plugins/paperclip-plugin-mattermost-agent", "isLocalPath": true }'
```

## Mattermost Setup (`chat.valuaid.app`)

1. **Bot Account (recommended)**: Enable Bot Accounts in Mattermost **System Console → Integrations → Bot Accounts → Enable Bot Account Creation: `true`**, create a bot per agent (e.g., `@paperclip-agent`), copy its **Token**, and invite the bot to the channels/teams it should participate in.
2. **Alternative (Personal Access Token)**: If bot account creation is disabled, enable **Personal Access Tokens** in System Console and generate a token for a dedicated Mattermost user account.

## Configure

Set `mattermostUrl` and the `agents` array via the Paperclip plugin settings UI or config API:

```bash
curl -X PUT "$PAPERCLIP_URL/api/plugins/$PLUGIN_ID/config" \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "mattermostUrl": "https://chat.valuaid.app",
    "agents": [{
      "agentId": "<paperclip-agent-id>",
      "companyId": "<paperclip-company-id>",
      "mattermostToken": "<bot-or-pat-token>",
      "displayName": "Stan",
      "dmThreadMode": "per-thread",
      "ignoreBots": true,
      "sendTypingIndicator": true
    }]
  }'
```

| Field | Required | Description |
|---|---|---|
| `mattermostUrl` | Yes (top-level or per-agent) | Base Mattermost URL (e.g. `https://chat.valuaid.app`) |
| `agents[].agentId` | Yes | Paperclip agent UUID |
| `agents[].companyId` | Yes (instance config) | Paperclip company UUID |
| `agents[].mattermostToken` | Yes | Mattermost Bot token or PAT (string or `{ "type": "secret_ref", "secretId": "..." }`) |
| `agents[].mattermostBotUserId` | No | Optional override (auto-discovered via `/api/v4/users/me`) |
| `agents[].mattermostBotUsername` | No | Optional override (auto-discovered via `/api/v4/users/me`) |
| `agents[].displayName` | No | Optional label for logs |
| `agents[].dmThreadMode` | No | `"per-thread"` (default, Mattermost CRT-native) or `"single-channel"` |
| `agents[].ignoreBots` | No | Ignore bot/webhook posts (`true` by default) |
| `agents[].sendTypingIndicator` | No | Send typing indicator on inbound messages (`true` by default) |

## Development & Testing

```bash
pnpm typecheck
pnpm test
pnpm build
```

### Live Integration Tests against `chat.valuaid.app`

```bash
MATTERMOST_URL=https://chat.valuaid.app \
MATTERMOST_TOKEN="<bot-or-pat-token>" \
MATTERMOST_TEST_CHANNEL_ID="<channel-id>" \
pnpm test:live
```

## License

MIT
