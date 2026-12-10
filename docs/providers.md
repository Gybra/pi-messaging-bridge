# Providers

Scope: **WhatsApp, Telegram, Gmail, Asana**. No other provider is analyzed or planned. Slack was replaced by Asana, which the maintainer uses.

Legend: ✅ supported and reliable today · 🟡 technically possible, not supported by the chosen backend yet · ❌ not available. For Gmail and Asana the marks describe the vendor's MCP server, not what this package exposes (see the README); Asana's read tools were verified by read-only spike S6, while live `add_comment` elicitation and long-lived token refresh are still to verify manually.

## Comparative matrix

| | WhatsApp | Telegram | Gmail | Asana |
|---|---|---|---|---|
| Backend (MVP) | whatsapp-mcp, one instance per account, managed by this package | tg-mcp, one instance per account, managed by this package | Official Gmail MCP server | Official Asana MCP server (V2) |
| API kind | Unofficial (whatsmeow, multi-device) | Official MTProto API, third-party client (gotd) | Official | Official |
| Identity | Personal account, linked device | Personal account (user session) | User's Google account, user's own OAuth client | User's Asana account, user's own MCP app |
| Auth | QR pairing | QR or phone + code + 2FA, user's `api_id`/`api_hash` | OAuth 2.0 (Personal mode or Internal/External client) | OAuth 2.0 (pre-registered MCP app) |
| Session persistence | Bridge SQLite (0600) | Bridge SQLite (0600) | Pi `mcp-auth.json` (0600), auto-refresh | Pi `mcp-auth.json` (0600), auto-refresh |
| Multi-account | ✅ one bridge instance per account (`--instance`) | ✅ one bridge instance per account (`--instance`) | ✅ one MCP server per mailbox | ✅ one MCP server per workspace |
| History | ✅ local store, from link time + WhatsApp history sync | ✅ full server history | ✅ full mailbox | ✅ task description and comments |
| New-message notifications | ✅ opt-in in-session push (`GET /api/events`, notify-only, no polling) | ✅ opt-in in-session push (`GET /api/events`, notify-only, no polling; previews via `get_chat` never mark chats read) | Planned: poll `history.list` every 5 min (own sign-in, metadata scope); not part of the Gmail MCP server | None |
| Search | ✅ substring over local store | ✅ server-side, per chat or global | ✅ Gmail query syntax (`search_threads`) | ✅ `search_tasks` (Premium) or `search_objects` |
| Unread | ❌ not tracked | ✅ `unread_count` per chat | ✅ `is:unread` / `UNREAD` label | ✅ Inbox notifications (`get_notifications`, `is_read`) |
| Mark as read | ❌ | 🟡 implicit when reading latest messages (Telegram ToS) | ✅ remove `UNREAD` via `update_message_labels` | ❌ |
| Threads | ❌ (quoted replies not exposed) | 🟡 `reply_to_message_id` read; forum topics read-only | ✅ native threads | ❌ (comments are flat) |
| Send / reply | ✅ text, file, voice; signed approval | ✅ text, file, voice; signed approval; no reply-to | 🟡 send (S7: only to the sender's own address; other addresses needed form elicitation); ✅ drafts, including replies in a thread | ✅ any write, including comments (no scopes). Package policy: comments only, each reviewed; every other write blocked |
| Attachments in | ✅ `download_media` to private folder | ✅ `download_media` | ❌ download not in MCP server (metadata only) | 🟡 later |
| Attachments out | ✅ from `outbox/`, frozen bytes | ✅ from `outbox/`, frozen bytes | ✅ `attachments` field, 25 MB total | ❌ |
| Labels / organisation | ❌ | 🟡 archived flag only | ✅ labels, filters, trash, spam | ❌ (projects, sections and tags read as task data) |
| Main limits | Passkey-locked accounts unsupported; device unlinked after long offline | Forum groups not sendable; ToS §1.5 on AI | Some MCP tools "rolling out"; no attachment download | No scopes: every write must be blocked by this package; search needs Premium |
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

- **Libraries:** official REST API; Node client `@googleapis/gmail` (Apache-2.0) + `google-auth-library`. The `googleapis` monolith (246 MB) is rejected.
- **Backend:** official Gmail MCP server (`https://gmailmcp.googleapis.com/mcp/v1`), one Pi MCP server per mailbox (`gmail`, `gmail-<account>`), registered by this package with the account's Client ID and its secret: `${PI_MESSAGING_GMAIL[_<ACCOUNT>]_CLIENT_SECRET}` when that variable is set, otherwise the secret imported from Google's downloaded client file, kept with its Client ID in a private file and passed as a literal in Pi's in-memory registration.
- **OAuth options:**

| Client setup | Verification | Refresh token lifetime | Fit |
|---|---|---|---|
| Personal mode client (Google Cloud "Personal mode onboarding") | None | Long-lived | ✅ personal `@gmail.com`, single user |
| Internal app (Workspace org) | None | Long-lived | ✅ work accounts, if the admin allows |
| External, "Testing" | None (test users only) | **7 days** | ❌ re-login weekly |
| External, "In production", public | Restricted-scope verification + possibly CASA assessment | Long-lived | Only for a future hosted/public client; avoided by "bring your own client" |

- **Scopes required by the MCP server:** `gmail.readonly`, `gmail.compose`, `gmail.modify` (all **restricted**), `gmail.settings.basic` only for filters. There is no read-only install path through the MCP server: the read-only default must be enforced by this package. With the SDK fallback a true read-only grant (`gmail.readonly`) is possible.
- **Offline access:** Google documents that Web clients need `access_type=offline` or the `offline_access` scope to avoid hourly re-sign-in. A Desktop (Personal mode) client signed in through Pi worked for reads, a draft and a send (S2, 2026-12-09); that the sign-in survives one hour and a Pi restart is **still being checked**.
- **Model fit:** Gmail is not a chat. Conversation = **thread**, message = **email**, participants = From/To/Cc/Bcc, plus subject, labels, drafts. The common model keeps these as Gmail-specific fields instead of flattening them.
- **Limits:** 25 MB total attachments per send; no attachment download in the MCP server (fallback needed: `users.messages.attachments.get`); some MCP tools are still rolling out; quota 250 units/user/second (REST).
- **Distribution:** any future public OAuth client would require Google verification. Keeping "each user brings their own client" avoids it and matches the tg-mcp rule that API credentials belong to each user.
- **Reliable today:** search, read one message, drafts, send, reply, forward, labels, unread/read. **Not usable from Pi:** `get_thread`, which requires an MCP confirmation (form elicitation, error -32021) that Pi does not support, in every format; `create_draft` asks for none (S2); `send_message` asked for none to the sender's own address and for form elicitation to another address (S7, one personal account; Google's policies may differ). **Not supported in MCP:** attachment download.
- **This package (0.2+):** threads from `search_threads` (which lists up to five message IDs per thread, with `messageCount`) and messages from `get_message`; a thread is read with the IDs found for that mailbox in the same Pi process, and a partial thread is reported as such. Since 0.4, a reply in a thread is a draft only (`create_draft` with `replyToMessageId`, by default the newest known message of a thread found in the session, after checking with `METADATA_ONLY` that it still belongs to that thread; quoting needs the read permission and goes through `messaging_send` only): Gmail quotes the answered message below the text, so the review warns and the user sends the draft from Gmail. `replyThreadId` and replies on `send_message` stay blocked. A send Google holds for elicitation is reported with the advice to create a draft. Sends and drafts are plain text only (`to` required, plain addresses, no `htmlBody`, attachments, signature or `draftId`), each one reviewed. `mark_read` (`messaging_mark_read`, removing `UNREAD` via `unlabel_thread` for a thread, or `update_message_labels` for a single message which also needs `read` for the thread-membership check) and `labels` (`label_thread`, `unlabel_thread`, `update_message_labels`, blocking `TRASH`/`SPAM` additions; removing `UNREAD` alongside other labels requires both `mark_read` and `labels`) are opt-in per account. Attachments, `reply`, `forward`, `update_draft`, `trash_*`, `*_spam`, creating/deleting labels and filters remain hidden and blocked.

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
