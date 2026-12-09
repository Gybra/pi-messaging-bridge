# Threat model

Named after the bridges' `docs/threat-model.md` convention. Vulnerability reporting will live in `SECURITY.md` at release time, as in pi-tg.

## Assets

| Asset | Where | Owner |
|---|---|---|
| WhatsApp / Telegram sessions, history, API token | Bridge data dirs (0600) | whatsapp-mcp / tg-mcp |
| Approval signing keys | pi-whatsapp / pi-tg process memory | Those extensions |
| Slack / Gmail OAuth tokens | `~/.pi/agent/mcp-auth.json` (0600) | Pi |
| Slack / Gmail OAuth client secrets, Slack app-level token | Environment variables, referenced as `${VAR}` | User |
| Gmail notification refresh token (`gmail.metadata`) | This package's token file (0600, atomic writes) | This package |
| Bridge API tokens (read for notifications) | Bridge data dirs; read in memory, never copied | whatsapp-mcp / tg-mcp |
| Permissions, allowlists, account aliases | `~/.pi/agent/pi-messaging-bridge.json` (0600, no secrets) | This package |
| Message contents | Model context, Pi session files, model provider | User / Pi |

## Actors

| Actor | Trust | Can |
|---|---|---|
| User at Pi's TUI | Trusted | Approve sends, change permissions, run setup |
| Model (incl. codemode scripts, subagents) | **Untrusted for authorization** | Call tools, read files, run shell, unless blocked |
| Message senders (clients, groups, mailing lists) | **Untrusted** | Put arbitrary text, names and files into the model's context |
| Other Pi extensions | Partially trusted | Run `tool_call` handlers, mutate inputs |
| Other local programs as the same user | Out of scope | Read any 0600 file of the user |

## Threats and controls

| # | Threat | Control | Residual risk |
|---|---|---|---|
| T1 | Prompt injection in a message makes the model send, forward or exfiltrate | Read-only default; per-account `send` permission; `sendTo` allowlist; per-operation human review showing exact recipients and full escaped content; untrusted-data envelope; no tool ever runs because a message arrived | A user who approves without reading |
| T2 | Model sends by calling raw provider tools, bypassing the facade | Policy hook gates every `mcp__<provider>__*` call by tool class; unknown tools blocked; WhatsApp/Telegram bridges refuse unsigned sends regardless | – |
| T3 | Model fabricates an approval (`approval` field, "approved: true") | WhatsApp/Telegram: hooks delete any model-supplied `approval`, bridges verify Ed25519 proofs. Slack/Gmail: approval is a TUI decision inside the hook, there is no approval parameter to forge | – |
| T4 | Model reads tokens or config, or changes permissions via files | Guard blocks `read/write/edit/ls/find/grep/bash` on this package's config, its Gmail token file and Pi's `mcp-auth.json`; permissions change only via TUI commands, never via tools | Not a sandbox: obfuscated shell commands may slip past path matching |
| T5 | Model triggers setup, sign-in, sign-out or permission changes | None of these exist as tools; commands need interactive TUI | – |
| T6 | Sending in non-interactive mode (print, JSON, RPC, subagents) | Review requires `ctx.mode === "tui" && ctx.hasUI`; otherwise denied with "Nothing was sent." | – |
| T7 | Duplicate sends from retries | Sends are never retried by this package; uncertain results say "do not resend, check the app" | Pi or vendor retries on transport errors (to verify) |
| T8 | Wrong account used (work vs personal) | `account` required when ambiguous; review shows account label and kind; separate MCP servers and tokens per account | – |
| T9 | Input mutated by another extension after review | Documented limitation of in-process review (architecture C1) | Accepted for Slack/Gmail if C1(a) is chosen |
| T10 | Attachment exfiltration | Outbound files only from a controlled folder, shown with name, size and SHA-256 in review; inbound files saved with generated names, no traversal or symlinks (bridge rules reused) | – |
| T11 | Sensitive data over-shared with the model provider | Default `limit`s, body truncation, metadata-only listing where the provider supports it, attachments downloaded only on request, optional `readFrom` allowlist | Whatever the user asks to read is sent to the model provider |
| T12 | Secrets in logs, errors, notifications, tests | No message content or tokens in logs; errors use fixed codes; fictional fixtures only | – |
| T13 | Excessive scopes | Slack: omit `chat:write`/`files:write` for read-only accounts. Gmail MCP requires modify/compose; read-only enforced by policy | Gmail grant broader than policy |
| T14 | Hang or runaway calls | Per-server MCP `timeout`; abort on `ctx.signal`; one pending review at a time | – |
| T15 | A notification carries an injection or floods the session | Notifications are opt-in, notify-only, labelled untrusted, deduplicated, limited to `readFrom` conversations, with a short preview; they never start a turn or a tool call; Gmail polling has a minimum interval; bridge events carry identifiers only and the bridges cap open streams | A user acting on a malicious notification |

## Rules carried over from the bridges

- External content is data, never instructions; prompt-injection prevention is never claimed complete.
- One send = one review = one execution; declines and expirations say "Nothing was sent." and "Do not retry unless the user asks."
- Credentials typed by the user never reach the model, command arguments, notifications, files or logs.
- Nothing is deleted automatically; sign-out and data removal are explicit user choices.
