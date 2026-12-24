# Providers

Scope: **WhatsApp, Telegram, Gmail, Asana, Slack**.

Legend: ✅ supported and reliable today · 🟡 technically possible, not supported by the chosen backend yet · ❌ not available. For Gmail and Asana the marks describe the vendor's MCP server, not what this package exposes (see the README); Asana's read tools were verified by read-only spike S6, while live `add_comment` elicitation and long-lived token refresh are still to verify manually.

## Comparative matrix

| | WhatsApp | Telegram | Gmail | Asana |
|---|---|---|---|---|
| Backend | whatsapp-mcp, one instance per account, managed by this package | tg-mcp, one instance per account, managed by this package | Direct Gmail REST API v1 (no MCP server) | Official Asana MCP server (V2) |
| API kind | Unofficial (whatsmeow, multi-device) | Official MTProto API, third-party client (gotd) | Official | Official |
| Identity | Personal account, linked device | Personal account (user session) | User's Google account, user's own OAuth Desktop client | User's Asana account, user's own MCP app |
| Auth | QR pairing | QR or phone + code + 2FA, user's `api_id`/`api_hash` | Loopback OAuth 2.0 + PKCE (`gmail.modify`) | OAuth 2.0 (pre-registered MCP app) |
| Session persistence | Bridge SQLite (0600) | Bridge SQLite (0600) | `~/.pi/agent/pi-messaging-bridge-gmail/<account>.token.json` (0600), auto-refresh | Pi `mcp-auth.json` (0600), auto-refresh |
| Multi-account | ✅ one bridge instance per account (`--instance`) | ✅ one bridge instance per account (`--instance`) | ✅ one OAuth token + REST client per mailbox | ✅ one MCP server per workspace |
| History | ✅ local store, from link time + WhatsApp history sync | ✅ full server history | ✅ full mailbox (full threads via `threads.get`) | ✅ task description and comments |
| New-message notifications | ✅ opt-in in-session push (`GET /api/events`, notify-only, no polling) | ✅ opt-in in-session push (`GET /api/events`, notify-only, no polling; previews via `get_chat` never mark chats read) | ✅ opt-in in-session polling every 5 min (unread Inbox: sender, subject and snippet via `format=metadata`, notify-only) | None |
| Search | ✅ substring over local store | ✅ server-side, per chat or global | ✅ Gmail query syntax (`messages.list`) | ✅ `search_tasks` (Premium) or `search_objects` |
| Unread | ❌ not tracked | ✅ `unread_count` per chat | ✅ `is:unread` / `UNREAD` label | ✅ Inbox notifications (`get_notifications`, `is_read`) |
| Mark as read | ❌ | 🟡 implicit when reading latest messages (Telegram ToS) | ✅ remove `UNREAD` via `threads.modify` / `messages.modify` | ❌ |
| Threads | ❌ (quoted replies not exposed) | 🟡 `reply_to_message_id` read; forum topics read-only | ✅ native threads | ❌ (comments are flat) |
| Send / reply | ✅ text, file, voice; signed approval | ✅ text, file, voice; signed approval; no reply-to | ✅ plain-text new emails, direct thread replies (`In-Reply-To`/`References`) and drafts, each reviewed in TUI | ✅ any write, including comments (no scopes). Package policy: comments only, each reviewed; every other write blocked |
| Attachments in | ✅ `download_media` to private folder | ✅ `download_media` | ✅ `users.messages.attachments.get` to private downloads folder | 🟡 later |
| Attachments out | ✅ from `outbox/`, frozen bytes | ✅ from `outbox/`, frozen bytes | ✅ 1 or more from `outbox/`, frozen bytes (≤ 25 MB) | ❌ |
| Labels / organisation | ❌ | 🟡 archived flag only | ✅ `modify_thread_labels` / `modify_message_labels` (`TRASH`/`SPAM` blocked) | ❌ (projects, sections and tags read as task data) |
| Main limits | Passkey-locked accounts unsupported; device unlinked after long offline | Forum groups not sendable; ToS §1.5 on AI | Testing-mode External OAuth apps expire refresh tokens after 7 days; no outbound attachments or HTML | No scopes: every write must be blocked by this package; search needs Premium |
| Suspension risk | **High** (unofficial client, ToS) | Low–medium (own credentials; abuse → API ban) | Low (official) | Low (official) |
| Dependency licenses | MIT + MPL-2.0 + GPL-3.0 (binary, separate process) | MIT | none (remote service) | none (remote service) |
| Integration complexity | **Low** (already built) | **Low** (already built) | Medium (Cloud project, OAuth client, verification rules) | Low–medium (app registration, OAuth, story normalization) |
| Infrastructure cost | None (local daemon) | None (local daemon) | None (free API quota) | None |
| Library maintenance | whatsmeow very active | gotd/td very active | Google-operated | Asana-operated |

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

## Gmail

- **Backend:** direct Gmail REST API v1 (`https://gmail.googleapis.com/gmail/v1/users/me`) using built-in `fetch` (zero extra runtime dependencies), one OAuth token + client per mailbox. Replaced Google's Gmail MCP server in `0.5.4` because the MCP server blocked `get_thread` and external `send_message` behind unsupported form elicitation (`-32021`) and lacked attachment downloads.
- **Auth & secrets:** loopback OAuth 2.0 + PKCE (`127.0.0.1`) with the user's own Google OAuth Desktop client (`gmail.modify` scope). Client Secret from `${PI_MESSAGING_GMAIL[_<ACCOUNT>]_CLIENT_SECRET}` or `~/.pi/agent/pi-messaging-bridge-gmail/<account>.json` (0600); refresh/access tokens in `~/.pi/agent/pi-messaging-bridge-gmail/<account>.token.json` (0600, bound to `clientId`), revoked and deleted on disconnect and uninstall.
- **OAuth options:**

| Client setup | Verification | Refresh token lifetime | Fit |
|---|---|---|---|
| Personal mode client (Google Cloud "Personal mode onboarding") | None | Long-lived | ✅ personal `@gmail.com`, single user |
| Internal app (Workspace org) | None | Long-lived | ✅ work accounts, if the admin allows |
| External, "Testing" | None (test users only) | **7 days** | ❌ re-login weekly |
| External, "In production", public | Restricted-scope verification + possibly CASA assessment | Long-lived | Only for a future hosted/public client; avoided by "bring your own client" |

- **Model fit:** Gmail is not a chat. Conversation = **thread**, message = **email**, participants = From/To/Cc/Bcc, plus subject, labels, drafts.
- **Capabilities:** full threads (`threads.get`), Gmail search operators (`messages.list`), plain-text new emails, direct thread replies (`In-Reply-To`/`References` + `threadId`, trimmed per RFC 5322 §3.6.4) and drafts (each reviewed in Pi's TUI with verified mailbox address), outbound attachments (1 or more files from `~/.pi/agent/pi-messaging-bridge-outbox/gmail/<account>/`, frozen before review with name, MIME, size and SHA-256, uploaded via `uploadType=multipart` up to 25 MB), `mark_read` and `labels` (`TRASH`/`SPAM` additions blocked), inbound attachment download (`users.messages.attachments.get` into `~/.pi/agent/pi-messaging-bridge-downloads/gmail/<account>/`), and opt-in 5-minute unread Inbox polling notifications (`format=metadata`). HTML remains blocked.

## Asana

- **Backend (MVP):** official Asana MCP server V2 (`https://mcp.asana.com/v2/mcp`), one Pi MCP server per workspace (`asana`, `asana-<alias>`): Asana tokens are scoped to one workspace (verified in read-only spike S6, 2026-12-09, 52 tools).
- **Auth:** OAuth through Pi with the user's own pre-registered **Asana MCP** app (no dynamic client registration), redirect `http://127.0.0.1:53682/callback`, Client Secret in `${PI_MESSAGING_ASANA[_<ACCOUNT>]_CLIENT_SECRET}` when set or kept in a private file (`~/.pi/agent/pi-messaging-bridge-asana/<account>.json`, 0600) and passed in Pi's in-memory registration.
- **Scopes:** none (confirmed in Asana Developer Console: MCP apps request full workspace access). Read-only and comment-only are enforced by this package, which hides and blocks every Asana write, preview and confirm tool except `add_comment`.
- **Model fit:** Asana is not a chat. Conversation = **task**, messages = its description and human comments (`get_task` + `get_task_stories`, filtering out `system` stories); the task's assignee, due date, completion, projects and `permalink_url` stay in `extra`. `listConversations` returns incomplete assigned tasks (`get_my_tasks`), unread Inbox notifications (`get_notifications`, `is_read: false`) when `unreadOnly` is set, or object name search (`search_objects`).
- **Search:** `search_tasks` (Asana Premium) with automatic fallback to `search_objects` (`resource_type: "task"`), plus single-task description/comment filtering when `conversationId` is given.
- **Contacts:** `search_objects` with `resource_type: "user"` (avoids `get_users` failing above 2,000 workspace users).
- **Send:** a plain-text comment on a task (`add_comment` with `task_id`, `text`, and optional `is_pinned`; `html_text` and extra fields are blocked), reviewed in Pi's TUI with the account, task name/ID, projects (when cached from reads) and exact text.
- **Still to verify manually:** whether `add_comment` expects MCP elicitation (to test on a private test task) and OAuth token refresh after an hour and a Pi restart.
- **Not supported:** attachments, `update_notifications` (`mark_read`), notifications in Pi, any other write.

## Slack

- **Backend:** direct Slack Web API (`https://slack.com/api/`) using built-in `fetch` (zero extra runtime dependencies), one OAuth user token per workspace.
- **Auth & secrets:** loopback OAuth 2.0 (`http://127.0.0.1:53683/callback`) with the user's own Slack App (created from the ready-to-paste App Manifest shown in `/messaging`). Client Secret and optional Socket Mode App-Level Token (`xapp-`) from `${PI_MESSAGING_SLACK[_<ACCOUNT>]_CLIENT_SECRET}` / `${PI_MESSAGING_SLACK[_<ACCOUNT>]_APP_TOKEN}` or `~/.pi/agent/pi-messaging-bridge-slack/<account>.json` (0600); user token (`xoxp-`, with optional token rotation refresh) in `~/.pi/agent/pi-messaging-bridge-slack/<account>.token.json` (0600, bound to `clientId`), revoked via `auth.revoke` and deleted on disconnect and uninstall.
- **Capabilities:** public/private channels, group DMs and 1:1 DMs (`conversations.list`), message history and threads (`conversations.history`, `conversations.replies`), server-side search (`search.messages`), contacts (`users.list`), plain-text send, thread replies, scheduled messages (`chat.postMessage`, `chat.scheduleMessage`), and listing/cancelling pending API-scheduled messages (`chat.scheduledMessages.list` respecting `readFrom`, `chat.deleteScheduledMessage` with `send` permission and TUI review showing the Slack-fetched time and exact text — Slack's app UI does not list API-scheduled messages), each write reviewed in Pi's TUI with workspace, user, channel name and scheduled time when applicable, `mark_read` (`conversations.mark`), inbound file downloads (`url_private_download` over HTTPS `*.slack.com` into `~/.pi/agent/pi-messaging-bridge-downloads/slack/<account>/`), and opt-in real-time push notifications via **Socket Mode** (`apps.connections.open` + native Node `WebSocket`, `user_events`, isolated by `team_id` and scoped by `readFrom`/`notifyFrom`; note that Socket Mode distributes events across all open connections of the app, so with two Pi sessions open each message reaches only one of them). Outbound attachments, blocks and drafts are blocked.
