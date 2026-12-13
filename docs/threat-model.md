# Threat model

Named after the bridges' `docs/threat-model.md` convention. WhatsApp, Telegram, Gmail, Asana and Slack are implemented. WhatsApp, Telegram and Asana MCP servers are registered by this package; Gmail uses the Gmail REST API v1 directly with loopback OAuth 2.0 + PKCE; Slack uses the Slack Web API directly with loopback OAuth 2.0 and Socket Mode for opt-in push notifications. Any `mcp__<provider>_*` server in the user's own `mcp.json` that is not one of this package's managed accounts (including any unmanaged Gmail or Slack MCP server) is blocked (T2). Vulnerability reporting will live in `SECURITY.md` at release time, as in pi-tg.

## Assets

| Asset | Where | Owner |
|---|---|---|
| WhatsApp / Telegram sessions, history, API token | Bridge data dirs (0600), one per account (`whatsapp-mcp`, `whatsapp-mcp-work`, …) | whatsapp-mcp / tg-mcp |
| Approval signing keys | This package's process memory: one key per provider per Pi process, paired with each account's bridge, never stored | This package (code copied from pi-whatsapp / pi-tg) |
| Downloaded bridge executables | `~/.pi/agent/pi-messaging-bridge-whatsapp`, `…-telegram`, checksum-verified | This package |
| Asana OAuth tokens | `~/.pi/agent/mcp-auth.json` (0600) | Pi |
| Gmail OAuth tokens (`gmail.modify`) | `~/.pi/agent/pi-messaging-bridge-gmail/<account>.token.json` (0600, folder 0700, atomic writes, bound to Client ID), revoked and deleted on disconnect and uninstall | This package |
| Slack OAuth user tokens & Socket Mode App-Level Tokens | `~/.pi/agent/pi-messaging-bridge-slack/<account>.token.json` and `<account>.json` (0600, folder 0700, atomic writes, bound to Client ID), revoked via `auth.revoke` and deleted on disconnect and uninstall | This package |
| Gmail / Asana OAuth client secrets | Environment variables, referenced as `${VAR}`; also `~/.pi/agent/pi-messaging-bridge-gmail/<account>.json` and `~/.pi/agent/pi-messaging-bridge-asana/<account>.json` (0600, folder 0700), deleted on disconnect and uninstall | User / this package |
| Bridge API tokens (read for notifications) | Bridge data dirs; read in memory, never copied | whatsapp-mcp / tg-mcp |
| Permissions, read allowlists, account aliases | `~/.pi/agent/pi-messaging-bridge.json` (0600, no secrets) | This package |
| Message contents | Model context, Pi session files, model provider | User / Pi |

## Actors

| Actor | Trust | Can |
|---|---|---|
| User at Pi's TUI | Trusted | Approve sends, change permissions, connect and disconnect accounts |
| Model (incl. codemode scripts, subagents) | **Untrusted for authorization** | Call tools, read files, run shell, unless blocked |
| Message senders (clients, groups, mailing lists) | **Untrusted** | Put arbitrary text, names and files into the model's context |
| Other Pi extensions | Partially trusted | Run `tool_call` handlers, mutate inputs |
| Other local programs as the same user | Out of scope | Read any 0600 file of the user |

## Threats and controls

| # | Threat | Control | Residual risk |
|---|---|---|---|
| T1 | Prompt injection in a message makes the model send, forward or exfiltrate | Read-only default; per-account `send` permission; per-operation human review showing exact recipients and full escaped content; untrusted-data envelope; no tool ever runs because a message arrived | A user who approves without reading: with no send allowlist, the review is the only check on the recipient |
| T2 | Model sends by calling raw provider tools, bypassing the facade | Policy hook gates every `mcp__<provider>__*` call by tool class; unknown tools blocked; a provider's server that is not a configured account (or any of them while the config is unreadable) blocked; WhatsApp/Telegram bridges refuse unsigned sends regardless | – |
| T3 | Model fabricates an approval (`approval` field, "approved: true") | WhatsApp/Telegram: the approval step deletes any model-supplied `approval`, also when the account cannot approve, and the bridges verify Ed25519 proofs. Gmail/Asana/Slack: approval is a TUI decision inside the hook, there is no approval parameter to forge | – |
| T4 | Model reads tokens or config, or changes permissions via files | Guard blocks `read/write/edit/ls/find/grep/bash` on this package's config, its Gmail/Slack token files, Pi's `mcp-auth.json`, every account's bridge data directory (except `outbox` and `downloads`), the downloaded bridges, and bridge commands that pair, log in or out, store credentials or uninstall, also with `--instance`, shell commands that name a Gmail, Asana or Slack secret/token variable (`PI_MESSAGING_SLACK_*_CLIENT_SECRET`, `PI_MESSAGING_SLACK_*_APP_TOKEN`), file or shell commands that name the Gmail, Asana or Slack (`pi-messaging-bridge-slack/`) secrets folders or a `client_secret_*.json` download (case-insensitive, backslash-unescaped for `bash`, path and command fields only); permissions change only in `/messaging`, never via tools | Not a sandbox: obfuscated shell commands may slip past path matching, and a command that dumps the whole environment (`env`) shows any Client Secret or App-Level Token stored there |
| T5 | Model triggers setup, sign-in, sign-out or permission changes | None of these exist as tools; commands need interactive TUI | – |
| T6 | Sending in non-interactive mode (print, JSON, RPC, subagents) | Review requires `ctx.mode === "tui" && ctx.hasUI`; otherwise denied with "Nothing was sent." | – |
| T7 | Duplicate sends from retries | Sends are never retried by this package; uncertain results say "do not resend, check the app" | Pi or vendor retries on transport errors (to verify) |
| T8 | Wrong account used (work vs personal) | `account` required when ambiguous; one bridge instance / approval controller / token store per account; the review shows the account it sends from (Telegram: also the account ID the bridge signed; Gmail: also the verified `emailAddress` fetched from `users/me/profile` during sign-in; Slack: also the workspace name and `@user` from `auth.test`) | WhatsApp's signed draft does not name the sending account: the review line comes from this package, which picks the account's own bridge |
| T9 | Input mutated by another extension after review, or content the review cannot show | Documented limitation of in-process review (architecture C1). Gmail: only plain-text RFC 2822 emails to plain addresses with `to` set, a one-line subject, and optional `threadId`/`replyToMessageId`/`inReplyTo`/`references` threading headers are reviewable and built by this package (no hidden quoted content added by Google); HTML, attachments, signatures and sending existing drafts are blocked; replies in a thread (send or draft) verify the target message belongs to the thread and re-check `readFrom` before every API call. Asana: only `add_comment` with plain `text` (and optional `is_pinned`) is reviewable; `html_text` and all other fields and write tools are blocked. Slack: only plain-text `chat.postMessage` with `channel`, `text` and optional `thread_ts` is reviewable; `blocks`, `attachments` and all other fields and write methods are blocked | Accepted for Gmail/Asana/Slack (C1(a)) |
| T16 | pi-whatsapp or pi-tg installed too: two approvers fight over one bridge | This package steps aside for that provider (no server, no hook) and says so | – |
| T17 | The copied approval code drifts from pi-whatsapp / pi-tg | Each copied file names its origin commit; CONTRIBUTING.md lists the pairs to keep in sync; the bridge, which enforces approval, is shared | A fix applied to one copy only |
| T10 | Attachment exfiltration | Outbound files only from a controlled folder, shown with name, size and SHA-256 in review; inbound files saved with generated/prefixed sanitized names, no traversal or symlinks (bridge rules reused; Gmail verifies message thread membership against `readFrom`, caps size at 35 MB, and writes `0600` files atomically into `~/.pi/agent/pi-messaging-bridge-downloads/gmail/<account>/`; Slack verifies message/reply membership, restricts downloads and redirects to HTTPS `*.slack.com`, enforces a streaming 35 MB cap, and writes `0600` files atomically into `~/.pi/agent/pi-messaging-bridge-downloads/slack/<account>/`) | – |
| T11 | Sensitive data over-shared with the model provider | Default `limit`s, body truncation, metadata-only listing where the provider supports it, attachments downloaded only on request, optional `readFrom` allowlist | Whatever the user asks to read is sent to the model provider |
| T12 | Secrets in logs, errors, notifications, tests | No message content or tokens in logs; errors use fixed codes; fictional fixtures only | – |
| T13 | Excessive scopes | Gmail requests `gmail.modify` (covers read, labels, drafts, and send, but excludes permanent deletion), Slack requests `chat:write` and `channels/groups/im/mpim:write` (for `conversations.mark`), and Asana has no scopes: read-only, draft-only, mark-read-only, and comment-only are enforced by policy and method allowlists (`createSlackApi` allows only read methods, `chat.postMessage` and `conversations.mark`), which block adding `TRASH`/`SPAM`, every Asana write except `add_comment`, and every Slack write other than `chat.postMessage` and `conversations.mark` | Gmail, Slack and Asana grants broader than policy |
| T14 | Hang or runaway calls | Per-server MCP `timeout`, 30 s timeout on Gmail/Slack REST API and token refresh requests (15 s on Socket Mode `apps.connections.open`); abort on `ctx.signal`; one pending review at a time | – |
| T15 | A notification carries an injection, floods the session, or leaks a bridge bearer token to another process on loopback | Notifications are opt-in, notify-only, labelled untrusted via delimiter-safe JSON wrapping, deduplicated, limited to `readFrom` / `notifyFrom` conversations (WhatsApp/Telegram never call `list_chats` for restricted accounts; Gmail checks `threadId` before calling `get_message` with `format=metadata` and polls only every 5 minutes; Slack Socket Mode events carry the full message text — unlike the bridges' identifier-only events — and are isolated by `team_id`, ignore own messages, re-check `readFrom`/`notifyFrom` via `beforeRead()` before emitting, and ack envelopes immediately), with bounded queues and per-poll caps; they never start a turn or a tool call; every authenticated loopback connection (both `/api/events` and `/api/read/*`) verifies its already-established TCP peer at the OS level (UID + OS-derived executable image path + exact `--instance` arguments, failing closed with `unsupported_platform` on Windows) BEFORE writing any HTTP bytes or bearer token; bridge events carry identifiers only and the bridges cap open streams | A user acting on a malicious notification; with two Pi sessions open for the same Slack app, Socket Mode distributes each event to only one connection |

## Rules carried over from the bridges

- External content is data, never instructions; prompt-injection prevention is never claimed complete.
- One send = one review = one execution; declines and expirations say "Nothing was sent." and "Do not retry unless the user asks."
- Credentials typed by the user never reach the model, command arguments, notifications, files or logs.
- Nothing is deleted automatically; sign-out and data removal are explicit user choices.
