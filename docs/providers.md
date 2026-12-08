# Providers

Scope: **WhatsApp, Telegram, Slack, Gmail**. No other provider is analyzed or planned.

Legend: ✅ supported and reliable today · 🟡 technically possible, not supported by the chosen backend yet · ❌ not available.

## Comparative matrix

| | WhatsApp | Telegram | Slack | Gmail |
|---|---|---|---|---|
| Backend (MVP) | whatsapp-mcp, one instance per account, managed by this package | tg-mcp, one instance per account, managed by this package | Official Slack MCP server | Official Gmail MCP server |
| API kind | Unofficial (whatsmeow, multi-device) | Official MTProto API, third-party client (gotd) | Official | Official |
| Identity | Personal account, linked device | Personal account (user session) | User token of the user's own internal Slack app | User's Google account, user's own OAuth client |
| Auth | QR pairing | QR or phone + code + 2FA, user's `api_id`/`api_hash` | OAuth 2.0 (confidential client, PKCE available) | OAuth 2.0 (Personal mode or Internal/External client) |
| Session persistence | Bridge SQLite (0600) | Bridge SQLite (0600) | Pi `mcp-auth.json` (0600), auto-refresh | Pi `mcp-auth.json` (0600), auto-refresh |
| Multi-account | ❌ one account per bridge install | ❌ one account per bridge install | ✅ one MCP server per workspace | ✅ one MCP server per mailbox |
| History | ✅ local store, from link time + WhatsApp history sync | ✅ full server history | ✅ channels, DMs, threads the user can see | ✅ full mailbox |
| New-message notifications | Push from the bridge (events protocol v1) | Push from the bridge (events protocol v1) | Socket Mode push (app-level token) | Poll `history.list` every 5 min (own sign-in, metadata scope) |
| Search | ✅ substring over local store | ✅ server-side, per chat or global | ✅ `search:read.*` (user token only) | ✅ Gmail query syntax (`search_threads`) |
| Unread | ❌ not tracked | ✅ `unread_count` per chat | ❌ not in MCP server | ✅ `is:unread` / `UNREAD` label |
| Mark as read | ❌ | 🟡 implicit when reading latest messages (Telegram ToS) | ❌ not in MCP server (`conversations.mark` exists in Web API) | ✅ remove `UNREAD` via `update_message_labels` |
| Threads | ❌ (quoted replies not exposed) | 🟡 `reply_to_message_id` read; forum topics read-only | ✅ read thread, reply in thread | ✅ native threads |
| Send / reply | ✅ text, file, voice; signed approval | ✅ text, file, voice; signed approval; no reply-to | ✅ send, reply in thread, schedule, draft | ✅ send, reply, forward, drafts |
| Attachments in | ✅ `download_media` to private folder | ✅ `download_media` | ✅ read files (`files:read`) | ❌ download not in MCP server (metadata only) |
| Attachments out | ✅ from `outbox/`, frozen bytes | ✅ from `outbox/`, frozen bytes | ✅ two-step upload | ✅ `attachments` field, 25 MB total |
| Labels / organisation | ❌ | 🟡 archived flag only | ❌ (not modelled) | ✅ labels, filters, trash, spam |
| Main limits | Passkey-locked accounts unsupported; device unlinked after long offline | Forum groups not sendable; ToS §1.5 on AI | Workspace admin must approve app; Markdown output | Some MCP tools "rolling out"; no attachment download |
| Suspension risk | **High** (unofficial client, ToS) | Low–medium (own credentials; abuse → API ban) | Low (official, internal app) | Low (official) |
| Dependency licenses | MIT + MPL-2.0 + GPL-3.0 (binary, separate process) | MIT | none (remote service) | none (remote service) |
| Integration complexity | **Low** (already built) | **Low** (already built) | Low–medium (app setup, OAuth, normalization of Markdown) | Medium (Cloud project, OAuth client, verification rules) |
| Infrastructure cost | None (local daemon) | None (local daemon) | None (free API; paid Slack plan not required for MCP) | None (free API quota) |
| Library maintenance | whatsmeow very active | gotd/td very active | Slack-operated | Google-operated |

## WhatsApp

- **Libraries:** whatsmeow (Go, MPL-2.0) is the de-facto multi-device implementation, also used by mautrix-whatsapp. The only official alternative, the WhatsApp Business Cloud API, works for business numbers and template-limited outbound messaging, not personal chats.
- **Access:** personal account as a linked device. No bot option for personal chats.
- **Auth and sessions:** QR or phone-number linking in Pi (`/messaging` › WhatsApp); keys in `whatsapp.db`. WhatsApp may unlink a device that stays offline; the bridge reports it and never deletes data.
- **History:** whatever WhatsApp syncs at link time plus everything received while the daemon runs. Search is local only: messages received while the daemon was down may be missing until WhatsApp resyncs.
- **Real time:** the daemon receives in real time and exposes it as the `GET /api/events` stream (events protocol v1, Gybra/whatsapp-mcp#3). Bridge releases without it answer `404`: notifications stay off and Pi tells the user to update the bridge. There is no polling fallback.
- **Send:** text, file, voice; each one reviewed and signed (approval protocol v1).
- **Risk:** account restriction or ban by WhatsApp. Must be stated in the README, as whatsapp-mcp does.
- **Reliable today:** read, search, download, approved send, several accounts (one bridge instance each, `--instance`). **Not supported:** unread, mark read, quoted reply.

## Telegram

Two different products must stay separate:

| | Account messaging (tg-mcp) | Bot notifications (pi-telegram-notifier) |
|---|---|---|
| Identity | The user's own account | A bot created with BotFather |
| Reads | All chats the user sees | Nothing (pairing only) |
| Sends | Any chat, each approved | Only the paired private chat, automatically at agent end |
| In this package | **Provider** `telegram` | **Not a provider.** Stays a separate package; a future "notify" sink is a different capability |

- **Libraries:** gotd/td (Go, MIT) used by tg-mcp; mautrix-telegram uses a vendored gotd fork. TDLib (BSL-1.0, C++) and GramJS (archived) were rejected.
- **Auth:** QR or phone + code + 2FA; user-owned `api_id`/`api_hash`; secrets go only to the bridge's stdin.
- **History and search:** live server queries, cache fallback labelled `source: cache`.
- **Unread / read:** `unread_count` available; reading the latest messages marks the chat read (Telegram ToS: no "ghost mode"). Channel reads include a labelled sponsored message.
- **Limits:** no sending into forum groups; no implicit account mutations (join, react, forward, schedule).
- **Reliable today:** read, search, download, approved send, unread counts, several accounts (one bridge instance each, `--instance`). **Not supported:** explicit mark-read, reply-to.

## Slack

### Token types

| | User token (`xoxp-`) | Bot token (`xoxb-`) |
|---|---|---|
| Acts as | The installing user | The app's bot user |
| Sees | Everything the user can see, including DMs | Only channels the bot was invited to; no user DMs |
| `search.messages` | ✅ (`search:read`, or granular `search:read.public/private/im/mpim`) | ❌ |
| Posting | As the user | As the bot (`chat:write`) |
| Slack MCP server | **User token only** | Not used by MCP |
| Fit for "read my work conversations" | ✅ | ❌ |

### Backend choice

1. **Slack MCP server (MVP).** The user creates an **internal** Slack app (client ID/secret, redirect `http://127.0.0.1:<port>/callback`), adds the user scopes below, and the workspace admin approves it if required. Pi signs in and refreshes the token. One MCP server per workspace (`slack-<team>`) gives multi-workspace support.
2. **`@slack/web-api` (fallback).** Needed only for `conversations.mark` (mark read) or if the MCP server is not allowed in a workspace. Requires our own OAuth loopback flow and token storage.

### Minimum user scopes (MCP server)

| Capability | Scopes |
|---|---|
| Search messages | `search:read.public`, `search:read.private`, `search:read.im`, `search:read.mpim` |
| List conversations | `channels:read`, `groups:read`, `im:read`, `mpim:read` |
| Read history and threads | `channels:history`, `groups:history`, `im:history`, `mpim:history` |
| Users | `users:read` (`users:read.email` optional) |
| Files | `files:read` (download), `files:write` (upload) |
| Send / reply | `chat:write` (only when sending is enabled) |

Read-only installs omit `chat:write` and `files:write`: the permission is then enforced by Slack itself, not only by this package.

- **Limits:** rate tiers per tool (search: special; history: Tier 3); non-Marketplace *distributed* apps have stricter history limits, internal apps do not; Markdown results need light parsing for normalization; Enterprise Grid org-level tokens not considered.
- **Risk:** low. The app is official and visible to workspace admins (audit logs).
- **Reliable today:** search, list, history, threads, send/reply, files. **Not supported in MCP:** mark read, unread counts.

## Gmail

- **Libraries:** official REST API; Node client `@googleapis/gmail` (Apache-2.0) + `google-auth-library`. The `googleapis` monolith (246 MB) is rejected.
- **Backend (MVP):** official Gmail MCP server, one Pi MCP server per mailbox (`gmail-<label>`). Account kind (`personal` / `work`) is user-declared metadata in our config, used for display and policy (for example "work only").
- **OAuth options:**

| Client setup | Verification | Refresh token lifetime | Fit |
|---|---|---|---|
| Personal mode client (Google Cloud "Personal mode onboarding") | None | Long-lived | ✅ personal `@gmail.com`, single user |
| Internal app (Workspace org) | None | Long-lived | ✅ work accounts, if the admin allows |
| External, "Testing" | None (test users only) | **7 days** | ❌ re-login weekly |
| External, "In production", public | Restricted-scope verification + possibly CASA assessment | Long-lived | Only for a future hosted/public client; avoided by "bring your own client" |

- **Scopes required by the MCP server:** `gmail.readonly`, `gmail.compose`, `gmail.modify` (all **restricted**), `gmail.settings.basic` only for filters. There is no read-only install path through the MCP server: the read-only default must be enforced by this package. With the SDK fallback a true read-only grant (`gmail.readonly`) is possible.
- **Offline access:** Google documents that Web clients need `access_type=offline` or the `offline_access` scope to avoid hourly re-sign-in. Whether Pi's OAuth client requests it is an **open check**.
- **Model fit:** Gmail is not a chat. Conversation = **thread**, message = **email**, participants = From/To/Cc/Bcc, plus subject, labels, drafts. The common model keeps these as Gmail-specific fields instead of flattening them.
- **Limits:** 25 MB total attachments per send; no attachment download in the MCP server (fallback needed: `users.messages.attachments.get`); some MCP tools are still rolling out; quota 250 units/user/second (REST).
- **Distribution:** any future public OAuth client would require Google verification. Keeping "each user brings their own client" avoids it and matches the tg-mcp rule that API credentials belong to each user.
- **Reliable today:** search, read message/thread, drafts, send, reply, forward, labels, unread/read. **Not supported in MCP:** attachment download.
