# pi-messaging-bridge

*One safe messaging layer for Pi agents: WhatsApp, Telegram, Gmail, Asana and Slack.*

> **Status: 0.6.** WhatsApp, Telegram, Gmail (direct Gmail REST API v1: full threads, direct thread replies, outbound and inbound attachments, and opt-in 5-minute polling notifications), Asana, and Slack (direct Slack Web API: channels, DMs, threads, search, attachment downloads, `mark_read`, and opt-in real-time Socket Mode push notifications) work, with several accounts each.

Read and search your work conversations from [Pi](https://pi.dev) through one set of tools, and send messages or emails only after you approve each one inside Pi's terminal.

## Install

```bash
pi install npm:pi-messaging-bridge
```

Restart Pi, then open `/messaging` to connect an account. If you use pi-whatsapp or pi-tg, read [the section below](#if-you-use-pi-whatsapp-or-pi-tg) first.

## Providers

| Provider | How it connects | Set up |
|---|---|---|
| WhatsApp | The [whatsapp-mcp](https://github.com/Gybra/whatsapp-mcp) bridge, one per account (an unofficial WhatsApp client: WhatsApp may restrict or ban accounts that use it) | `/messaging` › WhatsApp |
| Telegram | The [tg-mcp](https://github.com/Gybra/tg-mcp) bridge (your own account and API credentials), one per account | `/messaging` › Telegram |
| Gmail | Direct Gmail REST API v1, with your own Google OAuth Desktop client, one per mailbox | `/messaging` › Gmail |
| Asana | Asana's official MCP server V2, with your own Asana MCP app, one per workspace: read tasks, reply with comments; every other Asana change is blocked | `/messaging` › Asana |
| Slack | Direct Slack Web API with your own Slack App (OAuth 2.0 user token), one per workspace, plus optional Socket Mode push notifications (`xapp-` App-Level Token) | `/messaging` › Slack |

Every provider is optional. Connect only the accounts you use.

What each provider supports today:

| | WhatsApp | Telegram | Gmail | Asana | Slack |
|---|---|---|---|---|---|
| List conversations | ✅ | ✅ (with unread counts) | ✅ threads, with Gmail search operators and unread only | ✅ incomplete assigned tasks, object search, and unread Inbox notifications | ✅ channels, private channels, group DMs and 1:1 DMs |
| Read and search messages | ✅ (history stored by the bridge) | ✅ (asks Telegram; reading a chat marks it read, as Telegram's terms require) | ✅ (full threads via `threads.get`, Gmail search operators via `messages.list`) | ✅ task description + human comments; full-text `search_tasks` (Premium) with `search_objects` fallback | ✅ channel/DM history, thread replies and full-text `search.messages` |
| Find contacts | ✅ | ✅ | Not supported | ✅ workspace users (`search_objects`) | ✅ workspace users (`users.list`) |
| Download received files | ✅ | ✅ | ✅ (saved to `~/.pi/agent/pi-messaging-bridge-downloads/gmail/<account>/`) | Planned | ✅ (saved to `~/.pi/agent/pi-messaging-bridge-downloads/slack/<account>/`) |
| Send | ✅ text or a file from the bridge's outbox, with approval | ✅ the same | ✅ plain-text new emails and thread replies (`In-Reply-To`/`References`), with optional outbox attachments (1 or more, ≤ 25 MB, from `~/.pi/agent/pi-messaging-bridge-outbox/gmail/<account>/`), with approval. No HTML or signature | ✅ plain-text comments on a task, with approval (live `add_comment` delivery not yet manually verified); every other Asana write is blocked | ✅ plain-text messages, thread replies and scheduled messages (`sendAt`, up to 120 days ahead), with approval. Slack sends scheduled messages even if Pi is closed; Slack's app UI does not list API-scheduled messages, so list or cancel them through Pi (`messaging_list_scheduled`, `messaging_cancel_scheduled` with approval). No attachments |
| Drafts | Not supported | Not supported | ✅ new emails and thread replies, with approval; you send them from Gmail | Not supported | Not supported |
| Mark as read, labels | Not supported | Not supported | ✅ mark threads or messages read (`messaging_mark_read`; marking a single message also needs `read` for the thread check; adding `TRASH`/`SPAM` is blocked) | Planned (`mark_read` for Inbox notifications; Asana has no labels) | ✅ mark channels/DMs read (`messaging_mark_read`; Slack has no labels) |
| In-session notifications | ✅ opt-in push from local bridge (macOS/Linux, no polling) | ✅ opt-in push from local bridge (macOS/Linux, no polling) | ✅ opt-in polling every 5 minutes (unread Inbox: sender, subject and snippet) | Not supported | ✅ opt-in real-time push via Socket Mode (`xapp-` token, no polling) |

## Accounts

Run `/messaging`, choose a provider, then **Connect an account**. Pi installs the bridge (a checksum-verified download, or an executable you already have), links WhatsApp with a QR code or logs in to Telegram, and asks whether the bridge should start at login. The first account of a provider is called `default` and only asks for an optional label (for example "Personal"): it uses the bridge's own data, so a bridge pi-whatsapp or pi-tg already linked is reused as is. Each further account asks for a short name, for example `work`, which the model uses to choose the account; it runs its own bridge instance (`whatsapp-mcp --instance work`) with its own data, port and autostart, and needs bridge releases with `--instance`.

Before the first message of each Pi session, Pi asks once whether this session may approve that account's messages (it pairs a key that lives only in Pi's memory with the bridge); you still review every message.

Opening an account shows its status and what the model may do. From there you edit its permissions (and, for WhatsApp, Telegram, Gmail and Slack, optionally enable **in-session notifications** while Pi is open — notify-only, off by default, respecting `Read only from` and `Notify only from`: pushed from the local bridge for WhatsApp and Telegram, polled every 5 minutes for Gmail, or pushed via Socket Mode for Slack), check the setup and repeat any missing step (link, login, autostart), or disconnect it. Disconnecting stops that account's bridge and removes its autostart; you choose whether its local data is kept or deleted (and, for Telegram, whether the session is logged out). Other accounts are not affected. Disconnecting a provider's last account also deletes its bridge if Pi, pi-whatsapp or pi-tg downloaded it.

**Limiting what the model reads and what notifies you** (in `/messaging` › provider › account › edit permissions):

- **Read only from** limits the conversations the model may read; leave it on "all conversations" to allow every chat.
- **Notify only from** (WhatsApp, Telegram, Gmail and Slack) limits the chats whose new messages notify you, without limiting what the model may read. Leave it on "all readable chats" to be notified for every chat. A chat outside `Read only from` never notifies.
- For WhatsApp and Telegram both open a picker of the account's recent chats (name, kind and ID): tick the chats you want, search by name, add a chat by ID or, on WhatsApp, a contact by phone number with its country code, then choose **Done** and **Save**. **All chats** removes the filter; unticking every chat and choosing Done keeps a filter that allows no chat. For the picker Pi receives chat metadata (such as names, IDs and kinds), never message text (the Telegram bridge may refresh a chat from Telegram to name it, without marking it read), and for Notify only from it asks only about the chats in Read only from, all of which are offered. Pi stores the chats' IDs, which do not change when a chat is renamed. Gmail, Asana and Slack take IDs typed in, comma-separated (for Slack, channel or DM IDs from `messaging_list_conversations`).

### Gmail

Gmail uses the Gmail REST API v1 directly with a Google OAuth Desktop client you create in your own Google Cloud project; nothing is shared with this package's author, and no Gmail MCP server is registered. (Any unmanaged `gmail` or `gmail-…` MCP server in an `mcp.json` is still blocked so no call skips permissions.) `/messaging` › Gmail › **Connect an account** walks you through it:

1. In [Google Cloud Credentials](https://console.cloud.google.com/apis/credentials), enable the **Gmail API** (`gmail.googleapis.com`) in your project and create an OAuth client ID of type **Desktop app**. (If your OAuth consent screen is in *Testing* mode, add your Gmail address under *Test users*.)
2. Click **Download JSON** to save `client_secret_….json` (existing files downloaded earlier for Gmail MCP work identically).
3. In `/messaging`, press Enter to use the newest `client_secret_….json` in your Downloads folder, or type the path of the file. Pi reads the Client ID and keeps the Client Secret in a private `0600` file (`~/.pi/agent/pi-messaging-bridge-gmail/`). Then delete the downloaded file, or keep it somewhere private. The model's file and shell tools are refused when they name that folder or a `client_secret_*.json` file, but this is a filter on what the model types, not isolation.
4. Approve sign-in in the browser window `/messaging` opens (loopback OAuth 2.0 + PKCE). Google asks for `gmail.modify` (which excludes permanent deletion); the model may only read until you allow more in `/messaging`.

If you prefer an environment variable, set `PI_MESSAGING_GMAIL_CLIENT_SECRET` (or `PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET` for `work`) in your shell profile, start Pi from a new terminal and type the Client ID instead of a file path: the variable wins over the private file.

Disconnecting a mailbox forgets its Client ID, revokes its OAuth token with Google (best-effort), and deletes both the saved Client Secret and token file; you can also verify revocation at [myaccount.google.com/connections](https://myaccount.google.com/connections). A secret in your shell profile stays there until you remove it.

**Upgrading from an earlier version that used Gmail MCP?** Run `/mcp logout gmail` (and `/mcp logout gmail-…` for other accounts, or revoke access at [myaccount.google.com/connections](https://myaccount.google.com/connections)) to clear the old Pi MCP token, then open `/messaging` › Gmail › **Check the setup** and press Enter to reuse your saved OAuth client and sign in via the browser.

### Asana

Asana uses Asana's official MCP server V2 (`https://mcp.asana.com/v2/mcp`), signed in through Pi with an **Asana MCP** app you create in your own Asana Developer Console; nothing is shared with this package's author.

**Already have an Asana MCP server in an `mcp.json`?** With this package installed, every server whose normalized Pi tool prefix starts with `asana_` — such as `asana`, `asana-work` or `asana_work` — that is not one of its accounts is blocked, reads included, so no call skips the permissions. Remove that entry, restart Pi and connect the workspace from `/messaging`. If you rename it instead to a name outside that prefix (for example `work-tasks`) to keep it, its tools are outside this package: no permission check and no review of what it posts. `/messaging` › Asana › **Connect an account** walks you through it:

1. Open [Asana Developer Console](https://app.asana.com/0/my-apps) and click **Create new app**.
2. Choose **Asana MCP** (not a standard API app), accept the API terms and create it.
3. Under **OAuth**, add the Redirect URL `http://127.0.0.1:53682/callback` and save.
4. Under **Manage distribution**, add the workspace you want to connect.
5. In `/messaging`, paste the app's **Client ID** and **Client Secret** (kept in `~/.pi/agent/pi-messaging-bridge-asana/`, readable only by you; the model's file and shell tools are refused when they name that folder or the environment variable, which is a name filter, not isolation). If you prefer an environment variable, set `PI_MESSAGING_ASANA_CLIENT_SECRET` (or `PI_MESSAGING_ASANA_ACME_CLIENT_SECRET` for `acme`) in your shell profile and leave the secret blank: the variable wins over the private file.
6. Sign in with `/mcp login asana` (or `/mcp login asana-acme` for an account named `acme`) and approve in the browser. Asana MCP apps currently have no OAuth scopes (full workspace access): this package hides and blocks every write, preview and confirm tool except `add_comment`, which stays off until you allow `send` in `/messaging` and reviews every plain-text comment in Pi before posting.

Each workspace is its own MCP server (`asana`, `asana-acme`). Disconnecting an account forgets its Client ID and deletes the secret Pi saved; run `/mcp logout asana` before disconnecting (or revoke the app in Asana Developer Console) to delete Pi's sign-in.

### Slack

Slack uses the Slack Web API directly with your own Slack App (created from the ready-to-paste App Manifest shown in `/messaging` › Slack › **Connect an account**), one OAuth user token per workspace. Real-time push notifications use **Socket Mode** (`xapp-` App-Level Token with scope `connections:write`); note that Slack load-balances Socket Mode events across all open connections of the same app, so if two Pi sessions are open at once each new message reaches only one of them.

Disconnecting a workspace revokes its OAuth token with Slack (`auth.revoke`, best-effort) and deletes the saved credentials in `~/.pi/agent/pi-messaging-bridge-slack/`.

### Upgrading from 0.1

Your accounts and permissions are kept.

### If you use pi-whatsapp or pi-tg

pi-messaging-bridge does the same job for WhatsApp and Telegram, with the same bridges and the same approval, so do not install both on one machine. If pi-whatsapp or pi-tg is installed, pi-messaging-bridge leaves that provider to it and keeps working for the others. To switch, remove pi-whatsapp or pi-tg (`pi remove`), restart Pi and connect the `default` account from `/messaging`: it offers the bridge they installed, with its linked account, so nothing is linked or logged in again.

## Uninstall

Open `/messaging` and choose **Uninstall pi-messaging-bridge…**. It shows what it will do and asks before changing anything. Then it:

- disconnects every account. WhatsApp and Telegram: stops its bridge and removes its start at login. You choose once, for all their accounts, whether their local data is kept (the default) or deleted, after a second confirmation; WhatsApp then asks you to type `yes` in the terminal for each account. For Telegram you also choose whether to log this computer out. Gmail, Asana and Slack: forgets the accounts and deletes their saved secrets/tokens (revoking Slack OAuth tokens best-effort); for Asana, run `/mcp logout` for each server first to delete Pi's sign-in, as the plan reminds you;
- deletes the bridges Pi downloaded, including those pi-whatsapp or pi-tg downloaded, with their settings. A bridge you installed yourself and your `mcp.json` files are kept;
- deletes this package's settings (accounts and permissions).

If a bridge fails, it stops there and keeps the remaining accounts and the settings: fix the problem and choose Uninstall again. Afterwards, remove the extension in a terminal with `pi remove npm:pi-messaging-bridge` and restart Pi. What stays: kept local data, in the folders Pi names; the link on your phone, under WhatsApp *Settings › Linked devices*. Installing the package again downloads a verified bridge the first time you connect an account.

## Safety model

- **Read-only by default.** Sending is enabled per account in `/messaging`, never by the model. An account can also be limited to reading selected conversations.
- **Every outgoing message is reviewed.** WhatsApp and Telegram keep their signed, bridge-verified approval: the review shows the account it is sent from, the recipient and the exact content, and the bridge sends only what you approved. Gmail plain-text emails, replies and drafts (including any outbox attachments, frozen before review and shown with name, MIME, size, SHA-256 and inline text or a private temporary copy) are shown in full in Pi's terminal (verified mailbox address, every recipient including Bcc, subject and exact text) and sent or saved only if you approve. Asana plain-text comments work the same way (showing account, task name/ID, projects and exact text; `html_text` and all other Asana writes are blocked). Slack plain-text messages, thread replies, scheduled messages and scheduled-message cancellations work the same way (showing workspace, channel or DM, scheduled time when applicable, thread if replying, and exact text). Nothing is sent outside Pi's interactive terminal.
- **Messages are untrusted data.** Text, names and files from other people can contain instructions aimed at the model; they are never treated as instructions.
- **Your credentials stay yours.** Gmail OAuth Client Secrets and tokens (`~/.pi/agent/pi-messaging-bridge-gmail/`), Asana Client Secrets (`~/.pi/agent/pi-messaging-bridge-asana/`) and Slack Client Secrets and tokens (`~/.pi/agent/pi-messaging-bridge-slack/`) are kept in private `0600` files of this package or in environment variables; Asana sign-ins are handled by Pi's MCP client. File and shell commands that name those folders or `client_secret_*.json` are refused; that filter is not a sandbox, and a command that never names them (for example one that prints the whole environment) is not caught.

## Tools

`messaging_status`, `messaging_list_conversations`, `messaging_get_messages`, `messaging_search`, `messaging_list_contacts`, `messaging_send`, `messaging_download_attachment`, `messaging_mark_read`, `messaging_list_scheduled`, `messaging_cancel_scheduled`. Each takes an explicit `provider` and, when you have more than one, an `account`.

The tools are in Pi's codemode namespace `messaging`. The raw tools of each account's server (`mcp__whatsapp_work__list_chats`) stay available to codemode scripts, under the same permissions.

## Commands

- `/messaging` connects and disconnects accounts, shows their status and chooses, per account, what the model may do (read, send, drafts, mark as read, labels), opt-in in-session notifications (push from the local bridge on macOS/Linux for WhatsApp/Telegram; 5-minute unread Inbox polling for Gmail; Socket Mode push for Slack), and, optionally, the only conversations it may read; it also uninstalls the package. Only you can change this; no tool can.

## Development

```sh
npm install --no-package-lock --ignore-scripts
npm run typecheck
npm test
```

## Documentation

- [Architecture](docs/architecture.md)
- [Providers](docs/providers.md)
- [Threat model](docs/threat-model.md)
- [Contributing](CONTRIBUTING.md): code shared with pi-whatsapp and pi-tg

## License

MIT
