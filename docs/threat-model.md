# Threat model

Named after the bridges' `docs/threat-model.md` convention. WhatsApp, Telegram, Gmail and Asana are implemented. Gmail mailboxes and Asana workspaces are registered by this package; a Gmail or Asana server of the user's own `mcp.json` that is not one of its accounts is blocked (T2). Vulnerability reporting will live in `SECURITY.md` at release time, as in pi-tg.

## Assets

| Asset | Where | Owner |
|---|---|---|
| WhatsApp / Telegram sessions, history, API token | Bridge data dirs (0600), one per account (`whatsapp-mcp`, `whatsapp-mcp-work`, …) | whatsapp-mcp / tg-mcp |
| Approval signing keys | This package's process memory: one key per provider per Pi process, paired with each account's bridge, never stored | This package (code copied from pi-whatsapp / pi-tg) |
| Downloaded bridge executables | `~/.pi/agent/pi-messaging-bridge-whatsapp`, `…-telegram`, checksum-verified | This package |
| Gmail / Asana OAuth tokens | `~/.pi/agent/mcp-auth.json` (0600) | Pi |
| Gmail / Asana OAuth client secrets | Environment variables, referenced as `${VAR}`; also `~/.pi/agent/pi-messaging-bridge-gmail/<account>.json` and `~/.pi/agent/pi-messaging-bridge-asana/<account>.json` (0600, folder 0700), deleted on disconnect and uninstall | User / this package |
| Gmail notification refresh token (`gmail.metadata`), planned: notifications are deferred | This package's token file (0600, atomic writes) | This package |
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
| T3 | Model fabricates an approval (`approval` field, "approved: true") | WhatsApp/Telegram: the approval step deletes any model-supplied `approval`, also when the account cannot approve, and the bridges verify Ed25519 proofs. Gmail/Asana: approval is a TUI decision inside the hook, there is no approval parameter to forge | – |
| T4 | Model reads tokens or config, or changes permissions via files | Guard blocks `read/write/edit/ls/find/grep/bash` on this package's config, its Gmail token file, Pi's `mcp-auth.json`, every account's bridge data directory (except `outbox` and `downloads`), the downloaded bridges, and bridge commands that pair, log in or out, store credentials or uninstall, also with `--instance`, shell commands that name a Gmail or Asana Client Secret variable, file or shell commands that name the Gmail or Asana secrets folders or a `client_secret_*.json` download (path and command fields only); permissions change only in `/messaging`, never via tools | Not a sandbox: obfuscated shell commands may slip past path matching, and a command that dumps the whole environment (`env`) shows any Client Secret stored there |
| T5 | Model triggers setup, sign-in, sign-out or permission changes | None of these exist as tools; commands need interactive TUI | – |
| T6 | Sending in non-interactive mode (print, JSON, RPC, subagents) | Review requires `ctx.mode === "tui" && ctx.hasUI`; otherwise denied with "Nothing was sent." | – |
| T7 | Duplicate sends from retries | Sends are never retried by this package; uncertain results say "do not resend, check the app" | Pi or vendor retries on transport errors (to verify) |
| T8 | Wrong account used (work vs personal) | `account` required when ambiguous; one MCP server, bridge instance and approval controller per account; the review shows the account it sends from (Telegram: also the account ID the bridge signed) | WhatsApp's signed draft does not name the sending account: the review line comes from this package, which picks the account's own bridge. Gmail: the review names the account by its name and label; which mailbox Pi's sign-in belongs to cannot be checked, so reusing an account name for another mailbox needs `/mcp logout` first; a same-named server in an `mcp.json` keeps the mailbox blocked |
| T9 | Input mutated by another extension after review, or content the review cannot show | Documented limitation of in-process review (architecture C1). Gmail: only plain text to plain addresses with `to` set and a one-line subject is reviewable; `htmlBody`, attachments, signatures and `draftId` (sending a draft whose content the review would not show) are blocked; Gmail's `reply`, `forward` and `update_draft` are blocked; `replyThreadId` and replies on `send_message` are blocked; a reply is only a `create_draft` with `replyToMessageId` (only through `messaging_send`, with the read permission, from a thread found in the session, allowed by the read allowlist and re-checked to still contain the answered message; raw calls with it are blocked): Gmail quotes the answered message, which the review cannot show, so the review warns and the user checks the whole draft in Gmail before sending it. Asana: only `add_comment` with plain `text` (and optional `is_pinned`) is reviewable; `html_text` and all other fields and write tools are blocked | Accepted for Gmail/Asana (C1(a)) |
| T16 | pi-whatsapp or pi-tg installed too: two approvers fight over one bridge | This package steps aside for that provider (no server, no hook) and says so | – |
| T17 | The copied approval code drifts from pi-whatsapp / pi-tg | Each copied file names its origin commit; CONTRIBUTING.md lists the pairs to keep in sync; the bridge, which enforces approval, is shared | A fix applied to one copy only |
| T10 | Attachment exfiltration | Outbound files only from a controlled folder, shown with name, size and SHA-256 in review; inbound files saved with generated names, no traversal or symlinks (bridge rules reused) | – |
| T11 | Sensitive data over-shared with the model provider | Default `limit`s, body truncation, metadata-only listing where the provider supports it, attachments downloaded only on request, optional `readFrom` allowlist | Whatever the user asks to read is sent to the model provider |
| T12 | Secrets in logs, errors, notifications, tests | No message content or tokens in logs; errors use fixed codes; fictional fixtures only | – |
| T13 | Excessive scopes | Gmail MCP requires modify/compose and Asana has no scopes: read-only and comment-only are enforced by policy, which blocks every Asana write except `add_comment` | Gmail and Asana grants broader than policy |
| T14 | Hang or runaway calls | Per-server MCP `timeout`; abort on `ctx.signal`; one pending review at a time | – |
| T15 | A notification carries an injection, floods the session, or leaks a bridge bearer token to another process on loopback | Notifications are opt-in, notify-only, labelled untrusted via delimiter-safe JSON wrapping, deduplicated, limited to `readFrom` conversations (never calling `list_chats` for restricted accounts), with a bounded preview queue; they never start a turn or a tool call; every authenticated loopback connection (both `/api/events` and `/api/read/*`) verifies its already-established TCP peer at the OS level (UID + OS-derived executable image path + exact `--instance` arguments, failing closed with `unsupported_platform` on Windows) BEFORE writing any HTTP bytes or bearer token; bridge events carry identifiers only and the bridges cap open streams | A user acting on a malicious notification |

## Rules carried over from the bridges

- External content is data, never instructions; prompt-injection prevention is never claimed complete.
- One send = one review = one execution; declines and expirations say "Nothing was sent." and "Do not retry unless the user asks."
- Credentials typed by the user never reach the model, command arguments, notifications, files or logs.
- Nothing is deleted automatically; sign-out and data removal are explicit user choices.
