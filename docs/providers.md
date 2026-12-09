# Providers

Scope: **WhatsApp, Telegram, Gmail, Asana**. No other provider is analyzed or planned. Slack was replaced by Asana, which the maintainer uses.

Legend: ✅ supported and reliable today · 🟡 technically possible, not supported by the chosen backend yet · ❌ not available. For Gmail and the planned Asana provider the marks describe the vendor's MCP server, not what this package exposes (see the README); the Asana column is unverified until the read-only test S6.

## Comparative matrix

| | WhatsApp | Telegram | Gmail | Asana (planned, unverified) |
|---|---|---|---|---|
| Backend (MVP) | whatsapp-mcp, one instance per account, managed by this package | tg-mcp, one instance per account, managed by this package | Official Gmail MCP server | Official Asana MCP server (V2) |
| API kind | Unofficial (whatsmeow, multi-device) | Official MTProto API, third-party client (gotd) | Official | Official |
| Identity | Personal account, linked device | Personal account (user session) | User's Google account, user's own OAuth client | User's Asana account, user's own MCP app |
| Auth | QR pairing | QR or phone + code + 2FA, user's `api_id`/`api_hash` | OAuth 2.0 (Personal mode or Internal/External client) | OAuth 2.0 (pre-registered MCP app) |
| Session persistence | Bridge SQLite (0600) | Bridge SQLite (0600) | Pi `mcp-auth.json` (0600), auto-refresh | Pi `mcp-auth.json` (0600), auto-refresh |
| Multi-account | ✅ one bridge instance per account (`--instance`) | ✅ one bridge instance per account (`--instance`) | ✅ one MCP server per mailbox | ✅ one MCP server per workspace |
| History | ✅ local store, from link time + WhatsApp history sync | ✅ full server history | ✅ full mailbox | ✅ task description and comments |
| New-message notifications (not in this package yet: planned) | The bridge pushes events (events protocol v1); Pi does not show them yet | The bridge pushes events (events protocol v1); Pi does not show them yet | Planned: poll `history.list` every 5 min (own sign-in, metadata scope); not part of the Gmail MCP server | None |
| Search | ✅ substring over local store | ✅ server-side, per chat or global | ✅ Gmail query syntax (`search_threads`) | ✅ `search_tasks` (Premium) or `search_objects` |
| Unread | ❌ not tracked | ✅ `unread_count` per chat | ✅ `is:unread` / `UNREAD` label | 🟡 inbox notifications (to verify) |
| Mark as read | ❌ | 🟡 implicit when reading latest messages (Telegram ToS) | ✅ remove `UNREAD` via `update_message_labels` | ❌ |
| Threads | ❌ (quoted replies not exposed) | 🟡 `reply_to_message_id` read; forum topics read-only | ✅ native threads | ❌ (comments are flat) |
| Send / reply | ✅ text, file, voice; signed approval | ✅ text, file, voice; signed approval; no reply-to | ✅ send, reply, forward, drafts | ✅ any write, including comments (no scopes). Planned package policy: comments only, each reviewed; every other write blocked |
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
- **Reliable today:** search, read one message, drafts, send, reply, forward, labels, unread/read. **Not usable from Pi:** `get_thread`, which requires an MCP confirmation (form elicitation, error -32021) that Pi does not support, in every format; `send_message` and `create_draft` ask for none (S2). **Not supported in MCP:** attachment download.
- **This package (0.2):** threads from `search_threads` (which lists up to five message IDs per thread, with `messageCount`) and messages from `get_message`; a thread is read with the IDs found for that mailbox in the same Pi process, and a partial thread is reported as such. Every email is new: replies in a thread (`replyToMessageId`, `replyThreadId`) are blocked, because Gmail quotes the answered message (including parts `PLAIN_TEXT` does not show), which the review could not show exactly. A thread-only reply may come once `replyThreadId` alone is verified. Sends and drafts are plain text only (`to` required, plain addresses, no `htmlBody`, attachments, signature or `draftId`), each one reviewed. Labels, mark as read, attachments, `reply`, `forward` and `update_draft` are not supported yet: hidden and blocked.

## Asana

- **Backend (MVP):** official Asana MCP server V2 (`https://mcp.asana.com/v2/mcp`), one Pi MCP server per workspace (`asana-<alias>`): Asana tokens are scoped to one workspace.
- **Auth:** OAuth through Pi with the user's own pre-registered Asana MCP app (no dynamic client registration), redirect `http://127.0.0.1:<port>/callback`, client secret in an environment variable.
- **Scopes:** none. The token reaches every tool the user could use, including creating, editing, completing and deleting tasks: read-only and comment-only are enforced by this package, which blocks every Asana write except `add_comment`.
- **Model fit:** Asana is not a chat. Conversation = **task**, messages = its description and comments (stories); the task's assignee, due date, completion and projects stay in `extra`. The inbox comes from `get_my_tasks` and `get_notifications`; a task list from `get_tasks`.
- **Search:** `search_tasks` (Asana Premium) or `search_objects` (names).
- **Send:** a comment on a task (`add_comment`), reviewed with the workspace, the task, its projects and the exact text.
- **To verify in S6 (read-only):** tool names and outputs, token refresh after an hour and a Pi restart, whether `get_notifications` gives unread state, whether write tools expect MCP elicitation.
- **Not supported:** attachments, notifications in Pi, any other write.
