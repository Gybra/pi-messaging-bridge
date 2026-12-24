# Architecture

## 1. Intent

Give Pi agents one consistent, safe way to read, search and, with human approval, send across **WhatsApp, Telegram, Gmail and Asana**, for software-delivery work: find client requirements, unanswered requests, status updates and task discussions, and send results of implementation, review and QA.

**Not** a messaging client, not an inbox UI, not an autonomous agent that replies.

**Status:** WhatsApp and Telegram are implemented (0.1), Gmail in 0.2 (verified by test S2), Asana in 0.3 (verified by read-only spike S6), opt-in in-session push notifications for WhatsApp and Telegram plus Gmail thread-reply drafts in 0.4, and per-chat notification filtering with a recent-chats picker in 0.5.

### Goals

- Unified tools with explicit `provider` + `account` + conversation identifiers.
- Every provider optional and independently installable; zero providers configured is a valid state.
- Read-only by default; sending is opt-in per account, and every send is reviewed by the user.
- Reuse the WhatsApp and Telegram bridges and their approval protocol unchanged.
- Official APIs for Gmail and Asana.
- No new infrastructure: no Matrix, homeserver, database server, Docker or mandatory daemon.

### Non-goals

- Re-implementing WhatsApp/Telegram connectivity or approval.
- Auto-reply, autonomous sending, or anything running while Pi is closed (see §9).
- Merging pi-telegram-notifier (bot notifications) into this package.
- Hosting a shared OAuth client for Gmail or Asana.

## 2. Overview

```mermaid
flowchart TB
  subgraph Pi["Pi process (one session)"]
    Model[Model / codemode scripts / subagents]
    subgraph PMB["pi-messaging-bridge"]
      Tools["Facade tools messaging_*<br/>(namespace: messaging)"]
      Registry[Provider registry<br/>whatsapp · telegram · gmail · asana]
      Policy["Policy hook (tool_call)<br/>permissions · read allowlist · read-only"]
      Review["Gmail/Asana send review (TUI)"]
      Setup["/messaging menu<br/>provider › accounts › connect · disconnect · status · permissions"]
      Approve["WhatsApp/Telegram approval + signing<br/>(ported from pi-whatsapp / pi-tg)"]
      Guard[Guard: config + Pi mcp-auth.json]
      Config[(pi-messaging-bridge.json<br/>0600, no secrets)]
    end
    MCP[Pi built-in MCP client<br/>OAuth, token refresh]
  end
  Model --> Tools
  Model -. raw provider tools via codemode .-> MCP
  Tools --> Registry -->|ctx.executeTool mcp__*| MCP
  Policy -. gates every mcp__ call .-> MCP
  Approve -. gates WhatsApp/Telegram sends .-> MCP
  Review -. part of Policy for Gmail/Asana .-> MCP
  MCP -->|stdio| WA["whatsapp-mcp --instance … → daemon → WhatsApp (one per account)"]
  MCP -->|stdio| TG["tg-mcp --instance … → daemon → Telegram (one per account)"]
  MCP -->|Streamable HTTP + OAuth| GM["gmailmcp.googleapis.com (one server per mailbox)"]
  MCP -->|Streamable HTTP + OAuth| AS["mcp.asana.com (one server per workspace)"]
```

Two layers, deliberately separable:

1. **Policy and setup layer (required).** Installs, signs in and removes accounts of all four providers from one `/messaging` menu, registers one MCP server per account, enforces permissions and allowlists on *every* provider tool call (whether it comes from a facade tool, a codemode script or a subagent), reviews Gmail sends and Asana comments, guards credentials.
2. **Facade layer (thin).** Eight `messaging_*` tools that translate a uniform request into the provider's MCP tool, normalize the result and wrap message content as untrusted data. It has no privileges of its own: its calls pass through layer 1 like any other call.

If the facade turns out not to earn its keep, layer 1 alone is still a complete, minimal product.

## 3. Source layout

```
extensions/index.ts            Pi entry: wires hooks, commands, tools
src/
├── config.ts                  Load/save/validate own config (0600, atomic, exact keys)
├── registry.ts                Static provider list, account discovery, capability resolution
├── policy.ts                  tool_call classification → allow / block / review
├── review.ts                  Gmail/Asana send review screen (escaping rules from pi-tg)
├── guard.ts                   Blocks model file/shell access to config and Pi's mcp-auth.json
├── tools.ts                   messaging_* tool definitions (schemas, exposure, namespace)
├── envelope.ts                Untrusted-content wrapping, size limits
├── errors.ts                  Normalized error codes → guidance
├── menu.ts                    /messaging menu: provider › accounts › connect, disconnect, status, permissions
├── bridges/                   Ported from pi-whatsapp / pi-tg (MIT, same author), parameterized by account
│   ├── whatsapp/              install, bridge-cli, bridge-client, protocol, approval, review, link-view, uninstall
│   └── telegram/              same, with login-view and wizard
├── providers/
│   ├── whatsapp/index.ts      Maps facade ↔ mcp__whatsapp__* (whatsapp-mcp schemas)
│   ├── telegram/index.ts      Maps facade ↔ mcp__telegram__*
│   ├── gmail/index.ts         Maps facade ↔ mcp__gmail_<acct>__*
│   └── asana/index.ts         Maps facade ↔ mcp__asana_<acct>__*: tasks as conversations, comments as messages
└── types/
    ├── messaging.ts           Account, Conversation, Message, Participant, Attachment, results
    ├── provider.ts            Provider, Capability, ToolClass
    └── config.ts              Config schema types
test/                          node --test, fake ctx.executeTool, fictional fixtures
```

No `src/providers/<p>/` directory contains network code in the MVP: each is a mapping table plus normalization.

## 4. Provider backends

| Provider | MVP backend | Owner of setup / auth / approval | Fallback |
|---|---|---|---|
| WhatsApp | whatsapp-mcp, one instance per account, registered by **this package** (`whatsapp`, `whatsapp-<alias>`) | This package: `/messaging` › WhatsApp (install, QR or phone link, autostart, unlink, uninstall), signed approval verified by the bridge | none needed |
| Telegram | tg-mcp, one instance per account, registered by **this package** (`telegram`, `telegram-<alias>`) | This package: `/messaging` › Telegram (install, app credentials, login, logout, uninstall), signed approval verified by the bridge | none needed |
| Gmail | Official Gmail MCP server, registered by **this package** per mailbox | This package: `/messaging` › Gmail, Pi OAuth, review in policy hook | `@googleapis/gmail` provider, only if the read-only MCP test (S2) shows a gap that matters (D8) |
| Asana | Official Asana MCP server (V2), registered by **this package** per workspace | This package: `/messaging` › Asana, Pi OAuth with the user's own Asana MCP app, review in policy hook; the only write is a comment on a task | Asana REST API, only if the read-only MCP test (S6) shows a gap that matters (D8) |

Why MCP first for Gmail and Asana:

- Zero runtime dependencies (the AGENTS.md package rule), no token handling in our code: Pi stores and refreshes tokens in its own 0600 `mcp-auth.json`.
- Same integration style as WhatsApp/Telegram: one mechanism (`mcp__*` tools + `tool_call` hooks) for all four.
- Vendor-operated, so API changes are absorbed by the vendor.

Its costs are recorded in §12 (gaps, Markdown output, admin approval, rollout status) and must be verified with throwaway spikes before the Gmail and Asana providers are built.

### Accounts, installation and coexistence (D9–D11)

- **One menu.** `/messaging` › provider › connected accounts › connect a new account, or on an account: status, permissions, disconnect. It replaces `/messaging-status` and `/messaging-permissions`; nothing in it is a model-callable tool.
- **WhatsApp and Telegram are absorbed (D9).** The install, link/login, pairing, signed approval and uninstall code of pi-whatsapp and pi-tg is copied into `src/bridges/` and parameterized by account. The bridges and their approval protocol are unchanged and shared: the per-session Ed25519 key, `pair-pi`, drafts and proofs work exactly as in pi-whatsapp/pi-tg. pi-whatsapp and pi-tg stay maintained and keep working on their own; the price is two copies of the Pi-side approval code, so a fix there is applied in both places (the enforcing side, the bridge, is single).
- **Several accounts per provider (D10).** whatsapp-mcp and tg-mcp take `--instance <alias>`: its own data directory, loopback port, autostart service and MCP server. Without the flag a bridge behaves exactly as before, which is what keeps pi-whatsapp and pi-tg working unchanged. The account without an instance is `default`.
- **Never both on one machine, never blocking the others (D11).** At `session_start` this package checks whether pi-whatsapp or pi-tg is loaded (its commands, such as `whatsapp-setup`, appear in `pi.getCommands()`). If so it steps aside for that provider only: it registers no WhatsApp/Telegram server, installs no hook for it and shows one notice ("WhatsApp is managed by pi-whatsapp: remove it to manage WhatsApp here"). The other providers keep working, and pi-whatsapp/pi-tg are never blocked or modified. When the user switches over, the existing bridge, data and login become the `default` account (bridge path read from `pi-whatsapp.json` / `pi-tg.json` if present, otherwise reinstalled); nothing is linked or logged in again. Pairing is per Pi session anyway, so there is no key to migrate.

Status per account: `connected`, `not running`, `needs link/login`, `not installed`; for Gmail/Asana `needs sign-in` when Pi has no token.

## 5. Provider interface and capabilities

```ts
// src/types/provider.ts (sketch)
export type ProviderId = "whatsapp" | "telegram" | "gmail" | "asana";

export type Capability =
  | "conversations" | "history" | "threads" | "search" | "contacts" | "unread"
  | "mark_read" | "download" | "send" | "reply" | "draft" | "attach" | "labels";

export type Operation = "read" | "send" | "draft" | "mark_read" | "labels";  // permission units

export type ToolClass = { operation: Operation; conversationArg?: string; recipientArgs?: string[] };

export interface Provider {
  id: ProviderId;
  /** Accounts visible right now (configured + MCP server connected / tools present). */
  accounts(pi: ExtensionAPI): AccountRef[];
  /** What this backend can do; independent of the user's permissions. */
  capabilities: ReadonlySet<Capability>;
  /** Every raw MCP tool name of this provider → its permission class. Unknown names are blocked. */
  toolClasses: Readonly<Record<string, ToolClass>>;
  // Facade operations: present only when the capability exists.
  listConversations?(call: Call, q: ConversationQuery): Promise<Page<Conversation>>;
  getMessages?(call: Call, q: MessageQuery): Promise<Page<Message>>;
  search?(call: Call, q: SearchQuery): Promise<Page<Message>>;
  listContacts?(call: Call, q: ContactQuery): Promise<Page<Participant>>;
  send?(call: Call, req: SendRequest): Promise<SendReceipt>;
  downloadAttachment?(call: Call, ref: AttachmentRef): Promise<DownloadedFile>;
  markRead?(call: Call, ref: ConversationRef): Promise<void>;
}

/** ctx.executeTool bound to one MCP server; returns structuredContent or parsed text. */
type Call = (tool: string, args: Record<string, unknown>) => Promise<unknown>;
```

- **Registry:** a static array of the four providers. No dynamic plugin loading (nobody asked for third-party providers).
- **Capability detection = backend capabilities ∩ user permissions ∩ account availability.** A facade call whose provider lacks the capability returns `unsupported` with what the provider *can* do (for example "WhatsApp has no unread state; use messaging_get_messages with `after`"). No provider is forced to fake a feature.
- **Lifecycle:** providers are stateless adapters. Connections belong to Pi's MCP client (connect at session start, reconnect on next call); the WhatsApp/Telegram daemons belong to their CLIs. This package only registers/unregisters Gmail/Asana servers on `session_start` from its config and on setup/removal.

### Capability matrix (MVP backends)

| Capability | WhatsApp | Telegram | Gmail | Asana |
|---|---|---|---|---|
| conversations | ✅ | ✅ | ✅ threads/labels | ✅ tasks |
| history | ✅ | ✅ | ✅ | ✅ description + comments |
| threads | – | – | ✅ | – |
| search | ✅ | ✅ | ✅ | ✅ |
| contacts | ✅ | ✅ | – (participants from mail) | ✅ (`search_objects`) |
| unread | – | ✅ | ✅ | ✅ (`get_notifications`) |
| mark_read | – | – (implicit) | ✅ | – |
| download | ✅ | ✅ | later | later |
| send / reply | ✅ / – | ✅ / – | ✅ / ✅ | ✅ comment / – |
| draft | – | – | ✅ | – |
| attach (outbound) | ✅ outbox | ✅ outbox | ✅ outbox (1+) | – |
| labels | – | – | ✅ (raw tools) | – |

## 6. Common data model and identifiers

Identifiers are always explicit and never parsed from one string:

| Field | WhatsApp | Telegram | Gmail | Asana |
|---|---|---|---|---|
| `provider` | `whatsapp` | `telegram` | `gmail` | `asana` |
| `account` | `default` (bridge without `--instance`) or alias = instance name | `default` or alias = instance name | configured alias, e.g. `work`, `personal` | configured alias, e.g. `acme` (workspace GID kept in config) |
| `conversationId` | chat JID | `user:/chat:/channel:<id>` | thread ID | task GID |
| `messageId` | message ID (+ chat JID) | message ID (+ chat ID) | message ID | story (comment) GID; the task description is the task GID |
| `threadId` | – | – | = conversationId | – |

`account` may be omitted only when the provider has exactly one available account; otherwise the tool fails with `ambiguous_account` and lists the choices. The MCP server name is derived from it (`whatsapp`, `whatsapp-work`, `gmail-work`, `asana-acme`) so two accounts never share a session or a token.

```ts
// src/types/messaging.ts (sketch)
type AccountRef = { provider: ProviderId; account: string };
type Account = AccountRef & { label: string; kind?: "personal" | "work"; workspace?: string; status: "available" | "needs_sign_in" | "unavailable"; capabilities: Capability[]; permissions: Operation[] };
type Conversation = AccountRef & { id: string; kind: "direct" | "group" | "channel" | "email_thread" | "task" | "self"; name: string; unreadCount?: number; lastActivity?: string; extra?: Record<string, unknown> };
type Participant = { id: string; name?: string; handle?: string; email?: string };
type Message = AccountRef & {
  conversationId: string; id: string; threadId?: string;
  from: Participant; to?: Participant[]; cc?: Participant[];   // email only
  subject?: string; text: string; sentAt: string; outgoing: boolean;
  attachments: AttachmentRef[]; labels?: string[]; extra?: Record<string, unknown>;
};
type AttachmentRef = AccountRef & { conversationId: string; messageId: string; id?: string; name?: string; mime?: string; size?: number };
type Page<T> = { items: T[]; nextCursor?: string; source: "live" | "cache"; notes?: string[] };
```

Gmail keeps its nature: a conversation is an email thread, recipients and subject are first-class, labels are not chats. Provider-only data (Telegram `sponsored`, `marked_read`; Gmail `viewUrl`; Asana assignee, due date, completion and projects) stays in `extra` rather than being dropped or generalized.

## 7. Tool surface

Eight facade tools, merging the indicative list where operations are the same thing:

| Tool | Replaces | Operation (permission) |
|---|---|---|
| `messaging_status` | `list_providers`, `provider_status` | – (no message content) |
| `messaging_list_conversations` | `list_chats`, `get_unread` (`unreadOnly: true`) | read |
| `messaging_get_messages` | `get_messages`, thread reading (`threadId`) | read |
| `messaging_search` | `search_messages` (provider-native query syntax, documented per provider) | read |
| `messaging_list_contacts` | `list_contacts` | read |
| `messaging_send` | `send_message`, `reply` (`replyTo`), `send_attachment` (`attachment`), drafts (`mode: "draft"`) | send / draft |
| `messaging_download_attachment` | `download_attachment` | read |
| `messaging_mark_read` | `mark_as_read` | mark_read |

```ts
messaging_search({ provider: "whatsapp", query: "deploy produzione", limit: 20 });
messaging_send({ provider: "telegram", conversationId: "user:123", text: "Implementazione completata." });
messaging_send({ provider: "gmail", account: "work", to: ["client@example.com"], subject: "Release 2.3", text: "…", mode: "draft" });
```

Naming follows Pi's `snake_case` tool convention; the prefix avoids collisions with `mcp__*` names.

**Exposure (proposal):** `exposure: "codemode"` with `namespace: { name: "messaging", description, instructions }`, the same way pi-whatsapp and pi-tg expose their servers. Zero tool declarations in the model context; codemode scripts can fan out one search to several providers in parallel and filter the result before it reaches the model. Selective exposure: tools that no available account may use (for example `messaging_send` while every account is read-only, `messaging_mark_read` with no Gmail) are re-registered with `exposure: "hidden"` and restored when permissions change.

Provider-specific operations that do not belong in the common model (Gmail labels and filters, Asana projects) stay reachable as the provider's raw MCP tools through codemode, still gated by the policy hook (§8). Raw tools we do not support are hidden through `toolExposure` when we register the Gmail/Asana servers (for example Gmail `trash_*`, `*_spam`, `create_filter`; every Asana write tool except `add_comment`).

## 8. Security integration (details in [threat-model.md](threat-model.md))

```mermaid
sequenceDiagram
  participant M as Model
  participant F as messaging_send
  participant P as Policy hook (this package)
  participant A as pi-whatsapp / pi-tg hook
  participant R as Review (this package)
  participant S as MCP server
  M->>F: send {provider, account, conversationId, text}
  F->>S: ctx.executeTool(mcp__SERVER__send…), a nested call
  Note over P,A: every tool_call handler runs on the nested call
  P->>P: classify tool, check permission (+ read allowlist)
  alt WhatsApp / Telegram
    A->>A: bridge draft → full review → Ed25519 proof
    A->>S: input.approval = proof
    S->>S: bridge verifies proof, sends once
  else Gmail / Asana
    P->>R: show exact recipients, account, body, attachments
    R-->>P: Approve / Cancel (default)
    P->>S: allowed call runs once, never retried
  end
  S-->>F: receipt or "Nothing was sent."
  F-->>M: normalized result
```

- **Single enforcement point.** The policy hook classifies every `mcp__whatsapp__*`, `mcp__telegram__*`, `mcp__gmail_*__*`, `mcp__asana_*__*` call with the provider's `toolClasses` table. Unknown tools of these servers are blocked (fail closed). Asana grants no OAuth scopes, so every Asana tool is reachable: the table classifies `add_comment` as `send` and blocks every other Asana write for every permission. The facade gets no bypass: it calls the same tools.
- **Read-only default.** New accounts get `read` only. `send`, `draft`, `mark_read`, `labels` are granted per account in the `/messaging` menu (TUI only, never by a tool).
- **Recipients.** There is no send allowlist: with `send` enabled the model may propose a message to any conversation, and the review that shows the recipient is the check (the user found a list of allowed recipients impractical for replies).
- **Read allowlist.** Optional `readFrom` per account. When it is set, raw read tools of that account are blocked and reads must go through the facade, which filters results.
- **Approval.** WhatsApp/Telegram: unchanged signed protocol (the bridge freezes account, recipient, text and file bytes), run by this package's copy of the pi-whatsapp/pi-tg approval code: one session key per provider and Pi process, kept in memory and paired with each account's bridge on first use, and one approval controller per account, so a draft is always prepared, reviewed and signed against that account's own bridge. Gmail/Asana: per-operation review in the TUI with the same escaping rules as pi-tg (`⟨U+…⟩` for control/invisible characters, Cancel default, full content, no model summary), interactive mode only, one at a time, never retried. The review shows the **account** (label plus workspace for Asana; for Gmail the account's name and label, since neither Pi nor the Gmail MCP server tells which mailbox signed in), **every recipient** (to, cc, bcc; for Asana the task and its projects), the subject and the **exact text** that will be sent. The approval covers exactly those values for that one call: any difference is a new call and a new review, and an approval is never reused.
- **The MCP server's own confirmations.** Pi declares no MCP elicitation support, so a server cannot ask the user to confirm through Pi; our review is the only confirmation. S2 found that Gmail's `create_draft` needs none and `get_thread` always does (so threads are read message by message). S7 (2026-12-09, one personal account) observed that `send_message` needed none only to the sender's own address and form elicitation (-32021) for another address; Google's policies can differ per account, so this is an observation, not a guarantee. A refused send sends nothing and the model is told to create a draft instead, and a reply in a thread is a `create_draft` with `replyToMessageId` (threaded with `In-Reply-To`/`References`, the answered message quoted below). `send_message` with `replyThreadId` alone threads only in the sender's mailbox, without those headers. Asana is checked in S6.
- **Untrusted content.** Facade results wrap message text and names in an explicit untrusted-data envelope and truncate long bodies; tool descriptions repeat that content is data, not instructions.

## 9. New-message notifications

Pi constraint: `ctx.executeTool` exists only inside a running tool (`extensions.md`, ExtensionToolContext). A background notifier therefore **cannot** reach the MCP tools through Pi; each notification source talks to its backend directly. No polling is used except for Gmail.

### Sources

| Provider | Source | Traffic | How it connects |
|---|---|---|---|
| WhatsApp | Push: whatsapp-mcp `GET /api/events` (events protocol v1, NDJSON over the loopback API; macOS and Linux only) | Local only | Bridge path from this package's config, port from the instance's private data dir (`8080` for default, `api-port` for named instances), per-connection OS peer identity verification (UID + executable image + instance args) and unauthenticated guard preflight before any bearer token is written |
| Telegram | Push: tg-mcp `GET /api/events` (same protocol, Telegram identifiers; macOS and Linux only) | Local only | Same (`api_port` from the instance's private `config.json`, defaulting to `8081` for default) |
| Asana | **None.** Not planned | – | – |
| Gmail | **Deferred.** Later: poll `users.history.list` every 5 min (minimum 2) with `format=metadata` | Google | Needs direct API access (D8) |

The bridges' event stream (events protocol v1, documented in each bridge's `docs/events-protocol-v1.md`):

- First line: current connection state; then `state` on every change, `message` with the chat and message identifiers and whether it is the user's own, `ping` every 25 s.
- No message text, names or files: the notifier reads the preview through the bridge's read route only when it shows a notification.
- No replay: after connecting or reconnecting, the notifier does one best-effort catch-up read (latest message per chat across up to 20 chats, scoped to `get_chat` for `readFrom` allowlists and `list_chats` otherwise, never `list_messages` so Telegram chats stay unread). Catch-up recovers the latest incoming message per chat received while disconnected, including messages that arrived after notifications were turned on but before the first stream was established (best effort: only when the bridge's timestamp falls in a later clock second than the notifier's start, compared against the local clock); earlier messages in the same chat or messages superseded by an outgoing reply are still available via on-demand reads. A client that falls behind is disconnected by the bridge and does the same.
- At most 4 streams per bridge; the stream ends when the bridge stops.
- A bridge without the route (older release) answers `404`: notifications for that provider stay off and `/messaging` reports that the bridge binary must be updated externally before running Check the setup. On platforms where loopback peer identity cannot be verified (such as Windows), notifications stay off with `not supported on this platform` and no automatic retries. There is no polling fallback.

### Rules

- Opt-in per account in the `/messaging` menu; off by default.
- Notify only: a notification is a `pi.sendMessage` custom entry (provider, account, conversation, sender, short preview) labelled untrusted. It never starts a turn, never calls a tool, never replies.
- Dedup by `(provider, account, conversationId, messageId)`; conversations outside `readFrom`, or outside the optional per-account `notifyFrom` (notifications only; reads are not limited by it), are dropped, and catch-up reads only that scope with `get_chat`; the user's own messages are ignored.
- Started on `session_start`, stopped on `session_shutdown`; no timers or sockets in the extension factory (Pi rule). Nothing runs while Pi is closed; the bridges keep storing messages and on-demand reads catch up.
- A poll that is still running skips the next tick; failures are not retried before the next tick; a source that keeps failing is reported once in `/messaging`, not on every tick.

### Modes

| Mode | Runs when | Mechanism |
|---|---|---|
| In-session notifications | Pi is running | As above |
| Out-of-session triggers | Pi not running | Out of scope; would need a persistent supervisor, a separate project |
| Multi-agent workflows | Pi is running | Existing pi-subagents use the same facade tools; subagents in non-interactive mode cannot send (approval needs the TUI) |
| Human approval of sensitive operations | Always | The send path |

## 10. Conflicts with the inherited AGENTS.md

AGENTS.md was copied faithfully from pi-tg; these rules conflicted with the requested scope. C1 was resolved by an approved amendment; the others are handled without changing the rules.

| # | Rule (as copied) | Conflict | Proposal |
|---|---|---|---|
| C1 | "…without explicit, per-operation human approval **verified by the bridge**" and "this package never sends messages itself" | Gmail/Asana have no bridge; enforcement would live in this package's `tool_call` hook (in-process, weaker than an Ed25519-verifying daemon). | **Decided: (a).** AGENTS.md amended: Gmail/Asana approval is enforced by this package's review in the TUI. Rejected: (b) Go bridges `gmail-mcp`/`asana-mcp`; (c) draft-only. |
| C2 | "No autonomous sending, **monitoring, polling** or auto-reply features" | Event-driven phase (new-message notifications, triggers). | **Decided:** AGENTS.md amended here and in whatsapp-mcp/tg-mcp: opt-in, in-session, notify-only; push from the bridges, polling only for Gmail every few minutes. |
| C3 | "No dashboards, … **queues or orchestration layers**" | "Asynchronous processing", "multi-agent workflow integration". | Satisfied without new layers: subagents reuse the tools; no queue. |
| C4 | "Never commit **planning documents** (design specs, implementation plans)" | Requested roadmap, implementation plan and research documents. | Planning documents stay local and untracked; roadmap merged into the plan. Architecture, providers and threat model are tracked product docs. |
| C5 | Login secrets "passed only to the bridge's standard input" | Gmail/Asana OAuth client secrets must be given to Pi's MCP client. | **Decided:** environment variable on every OS, referenced as `${VAR}` in the registration; for Gmail and Asana also a private file of this package (`pi-messaging-bridge-gmail/<account>.json`, `…-asana/<account>.json`, 0600 in a 0700 folder) because editing a shell profile and restarting Pi was the step most users would fail (D5). Never in `mcp.json`, settings, notices or logs. |

## 11. Alternatives considered

| Alternative | Why not |
|---|---|
| Confluo-style Matrix hub (Synapse + mautrix) | Explicitly excluded; adds server, DB, Docker, AGPL bridges, second identity layer. |
| Shared library used by pi-whatsapp, pi-tg and this package | One copy of the Pi-side approval code, but pi-whatsapp/pi-tg would change and depend on a new package. **Rejected by D9**: they stay untouched; this package copies the code instead. The `approver_id` conflict is avoided by D11 (never both on one machine). |
| Pointing to `/whatsapp-setup` / `/telegram-setup` only (no absorption) | Smallest, but not one plugin for all four providers and no multi-account. Replaced by D9/D10. |
| Calling the bridges' loopback REST API directly | Needs the bridge token, duplicates signing, same `approver_id` conflict. |
| SDK-first Gmail/Asana providers | More code, runtime deps, own OAuth and token storage; kept as fallback for MCP gaps. |
| Policy-only package (no facade) | Smallest option and fully viable, but no uniform IDs or cross-provider calls, which is the stated goal. Kept as layer 1, so the facade can be dropped cheaply. |
| Directly declared tools (`exposure: "direct"`) | 8 tool schemas in every request; codemode keeps context cost at zero and matches existing packages. Open decision D3. |

## 12. Risks and known limitations

| Risk / limit | Impact | Mitigation |
|---|---|---|
| Nested `ctx.executeTool` and the pi-whatsapp/pi-tg approval hooks | **Verified** (Pi 1.8.0, faux model, fake MCP server): nested calls run every `tool_call` handler, carry `parentToolCallId`, and input added by a handler (`approval`) reaches the MCP server; the real pi-whatsapp hook runs on a nested `mcp__whatsapp__send_message` | – |
| Handler order between the policy hook and the WhatsApp/Telegram approval hook | Both live in this package now: policy runs first, so a draft policy would block is never reviewed | Single `tool_call` handler: guard, policy, then approval |
| Copied approval code drifts from pi-whatsapp/pi-tg | A security fix applied to one copy only | D9 accepted cost; each copied file names its origin and commit, CONTRIBUTING lists the pairs to keep in sync |
| pi-whatsapp/pi-tg installed together with this package | Two approvers on one bridge | D11: this package steps aside for that provider and says so |
| Another extension mutating `event.input` after the Gmail/Asana review | What is sent could differ from what was reviewed | Cannot be fully prevented in-process: documented limit of C1(a); option C1(b) removes it |
| Asana MCP: pre-registered app, OAuth through Pi's client, tool names and output not verified yet; no scopes, so every write tool is reachable | Setup or mapping may differ; a missed write tool would be callable | S6 read-only test before building; the policy blocks every Asana write except `add_comment`, unknown tools fail closed |
| Gmail MCP: tools still rolling out, offline access with Pi's OAuth flow, no attachment download | Hourly re-sign-in or missing features | Resolved in 0.5.4+ by moving Gmail to direct REST API v1 (`src/gmail/`) |
| Gmail/Asana write tools may expect MCP elicitation, which Pi does not support | A send could fail, or the server could skip a confirmation we rely on | Our review is the confirmation either way; S2/S6 check tool annotations and server capabilities before sends are built |
| Gmail MCP scopes are all restricted and include modify/compose | Read-only only by policy, not by grant | Document; SDK fallback with `gmail.readonly` for strict read-only accounts |
| WhatsApp unofficial client | Account restriction | Unchanged from pi-whatsapp; README warning |
| Notifications and instances need bridge releases with events protocol v1 and `--instance` | Older installed bridges give no notifications and only the `default` account | `/messaging` reports the unsupported `/api/events` route; updating the bridge binary externally and running "Check the setup" reconnects notifications without polling |
| Two Gmail sign-ins (MCP for tools, own for notifications) | Confusing setup | D8 open point |
| Ports of instances | A port chosen for an instance can later be taken by another program | Instance ports are allocated by the bridge from a range away from the defaults and the ephemeral range, skipping ports in use and ports of other instances; a busy port is reported by `start` with the fix |
| Prompt injection through message content | Model misled | Envelope, read-only default, per-account `send` permission, human review of every message; never claimed complete |

## 13. Testing strategy

- `node --test` + `tsc --noEmit`, same CI matrix as pi-tg (ubuntu/macos/windows × Node 22.19/24), `npm pack --dry-run --json` check.
- **Policy tables:** every known raw tool of every provider has a class; unknown names are blocked; read-only accounts block every write class; the read allowlist, when set, enforced on reads.
- **Facade mapping:** a fake `ctx.executeTool` records calls and returns fixtures shaped like the bridges' Go structs and the vendors' documented schemas, with fictional identifiers only.
- **Review:** escaping (control, bidi, zero-width), Cancel default, non-TUI denial, one-at-a-time, no retry after uncertain result.
- **Config/guard:** exact-keys validation, 0600 atomic writes, blocked model access to config and `mcp-auth.json` (paths spelled with `~`, `$HOME`, `\`).
- **No secret leakage:** errors and status lines never contain tokens, client secrets or message text; bridge events carry only identifiers, and the opt-in WhatsApp/Telegram notifications may show a short message preview (inside the untrusted-data envelope) but never credentials.
- **Manual verification** (maintainer-approved, real accounts): Telegram Saved Messages only, Gmail to self, an Asana comment on a private test task; recorded in a `docs/manual-verification.md` like the bridges.

## 14. Complexity estimate

| Part | Size | Notes |
|---|---|---|
| Core (config, registry, policy, guard, envelope, errors, tools) | ~700 LOC + tests | Pure logic, highly testable |
| WhatsApp + Telegram providers | ~250 LOC + fixtures | Mapping only |
| Absorbed WhatsApp/Telegram setup and approval (D9) | ~2,500 LOC copied + per-account parameters, + their tests | Mostly copy; the menu is new |
| `--instance` in whatsapp-mcp and tg-mcp (D10) | ~150 Go LOC each + tests | Data dir, port, service names, child process arguments |
| Gmail provider + setup + review | ~400 LOC | OAuth via Pi; setup wizard is most of it |
| Asana provider + setup + review | ~400 LOC | Normalizing stories into comments is the uncertain part |
| SDK fallbacks (if needed) | +300–500 LOC each, + deps | Only after spikes show a need |

## 15. Decisions

| # | Decision | Recommendation |
|---|---|---|
| D1 | Package name | **Decided:** `pi-messaging-bridge` (folder renamed from `pi-messagging-bridge`) |
| D2 | C1: Gmail/Asana approval model | **Decided:** (a) in-process review in the TUI |
| D3 | Facade exposure | **Decided:** `codemode` |
| D4 | New-message notifications | **Decided:** push from whatsapp-mcp/tg-mcp (events protocol v1, released in v0.2.0); Gmail polled every 5 min; none for Asana |
| D5 | Client secret storage | **Decided:** environment variable on every OS; **amended 2026-12-09 for Gmail and Asana:** or a private file of this package (`pi-messaging-bridge-gmail/<account>.json`, `pi-messaging-bridge-asana/<account>.json`, 0600 in a 0700 folder) passed to Pi in the in-memory registration; the variable wins when set |
| D6 | Gmail: Personal-mode client for `@gmail.com`, Internal client for Workspace; accept that the MCP server's scopes include modify/compose | **Decided:** yes; SDK read-only fallback only if asked |
| D7 | Asana replaces Slack, which the maintainer does not use | **Decided:** the user's own Asana MCP app, one account per workspace; the only write is a comment on a task, after review |
| D9 | WhatsApp/Telegram setup, login, approval, uninstall | **Decided:** absorbed into this package (code copied from pi-whatsapp/pi-tg); pi-whatsapp and pi-tg stay maintained and unchanged |
| D10 | Several WhatsApp/Telegram accounts | **Decided:** `--instance <alias>` in whatsapp-mcp and tg-mcp; without it the bridges behave as today |
| D11 | Coexistence with pi-whatsapp/pi-tg | **Decided:** not on the same machine; this package detects them and steps aside for that provider only, without blocking them |
| D8 | Direct REST adapters for Gmail or Asana | **Decided (updated in 0.5.4+):** Gmail moved from the official MCP server to a direct REST API v1 client (`src/gmail/`) with loopback OAuth 2.0 + PKCE after S2/S7 showed the Gmail MCP server blocked `get_thread` and external `send_message` behind unsupported form elicitation (`-32021`) and lacked attachment downloads and notifications. Asana remains on its official MCP server V2. |
