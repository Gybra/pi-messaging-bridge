# pi-messaging-bridge

*One safe messaging layer for Pi agents: WhatsApp, Telegram, Gmail and Asana.*

> **Status: 0.5.** WhatsApp, Telegram, Gmail (including thread-reply drafts) and Asana work, with several accounts each, plus optional in-session push notifications for WhatsApp and Telegram (macOS and Linux; no polling) with per-chat notification filters and a recent-chats picker.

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
| Gmail | Google's official Gmail MCP server, with your own Google OAuth client, one per mailbox | `/messaging` › Gmail |
| Asana | Asana's official MCP server V2, with your own Asana MCP app, one per workspace: read tasks, reply with comments; every other Asana change is blocked | `/messaging` › Asana |

Every provider is optional. Connect only the accounts you use.

What each provider supports today:

| | WhatsApp | Telegram | Gmail | Asana |
|---|---|---|---|---|
| List conversations | ✅ | ✅ (with unread counts) | ✅ threads, with Gmail search operators and unread only | ✅ incomplete assigned tasks, object search, and unread Inbox notifications |
| Read and search messages | ✅ (history stored by the bridge) | ✅ (asks Telegram; reading a chat marks it read, as Telegram's terms require) | ✅ (Gmail search; a thread is read after it was listed or found in the same Pi session, up to the five messages Google returns per thread) | ✅ task description + human comments; full-text `search_tasks` (Premium) with `search_objects` fallback |
| Find contacts | ✅ | ✅ | Not supported | ✅ workspace users (`search_objects`) |
| Download received files | ✅ | ✅ | Planned (requires Gmail REST API; not in Gmail MCP) | Planned |
| Send | ✅ text or a file from the bridge's outbox, with approval | ✅ the same | 🟡 plain-text emails, with approval; in our test Google sent only to the sender's own address and held every other send for a confirmation Pi cannot show (then nothing is sent: create a draft and send it from Gmail). No attachments, HTML or signature | ✅ plain-text comments on a task, with approval (live `add_comment` delivery not yet manually verified); every other Asana write is blocked |
| Drafts | Not supported | Not supported | ✅ new emails and replies in a thread (Gmail quotes the answered message), with approval; you send them from Gmail | Not supported |
| Mark as read, labels | Not supported | Not supported | ✅ mark threads or messages read (`messaging_mark_read`; marking a single message also needs `read` for the thread check); add/remove labels via raw Gmail tools (`label_thread`, `unlabel_thread`, `update_message_labels`; adding `TRASH`/`SPAM` is blocked) | Planned (`mark_read` for Inbox notifications; Asana has no labels) |

## Accounts

Run `/messaging`, choose a provider, then **Connect an account**. Pi installs the bridge (a checksum-verified download, or an executable you already have), links WhatsApp with a QR code or logs in to Telegram, and asks whether the bridge should start at login. The first account of a provider is called `default` and only asks for an optional label (for example "Personal"): it uses the bridge's own data, so a bridge pi-whatsapp or pi-tg already linked is reused as is. Each further account asks for a short name, for example `work`, which the model uses to choose the account; it runs its own bridge instance (`whatsapp-mcp --instance work`) with its own data, port and autostart, and needs bridge releases with `--instance`.

Before the first message of each Pi session, Pi asks once whether this session may approve that account's messages (it pairs a key that lives only in Pi's memory with the bridge); you still review every message.

Opening an account shows its status and what the model may do. From there you edit its permissions (and, for WhatsApp and Telegram, optionally enable **in-session notifications** pushed from the local bridge while Pi is open — no polling, notify-only, off by default, respecting `Read only from` and `Notify only from`), check the setup and repeat any missing step (link, login, autostart), or disconnect it. Disconnecting stops that account's bridge and removes its autostart; you choose whether its local data is kept or deleted (and, for Telegram, whether the session is logged out). Other accounts are not affected. Disconnecting a provider's last account also deletes its bridge if Pi, pi-whatsapp or pi-tg downloaded it.

**Limiting what the model reads and what notifies you** (in `/messaging` › provider › account › edit permissions):

- **Read only from** limits the conversations the model may read; leave it on "all conversations" to allow every chat.
- **Notify only from** (WhatsApp and Telegram) limits the chats whose new messages notify you, without limiting what the model may read. Leave it on "all readable chats" to be notified for every chat. A chat outside `Read only from` never notifies.
- For WhatsApp and Telegram both open a picker of the account's recent chats (name, kind and ID): tick the chats you want, search by name, add a chat by ID or, on WhatsApp, a contact by phone number with its country code, then choose **Done** and **Save**. **All chats** removes the filter; unticking every chat and choosing Done keeps a filter that allows no chat. For the picker Pi receives chat metadata (such as names, IDs and kinds), never message text (the Telegram bridge may refresh a chat from Telegram to name it, without marking it read), and for Notify only from it asks only about the chats in Read only from, all of which are offered. Pi stores the chats' IDs, which do not change when a chat is renamed. Gmail and Asana take IDs typed in, comma-separated.

### Gmail

Gmail uses Google's official Gmail MCP server, signed in through Pi with an OAuth client you create in your own Google Cloud project; nothing is shared with this package's author.

**Already have a Gmail MCP server in an `mcp.json`?** With this package installed, every server named `gmail` or `gmail-…` (and `whatsapp…`, `telegram…`, `asana…`) that is not one of its accounts is blocked, reads included, so no call skips the permissions. Remove that entry, restart Pi and connect the mailbox from `/messaging`. If you rename it instead (for example to `google-mail`) to keep it, its tools are outside this package: no permission check and no review of what it sends. `/messaging` › Gmail › **Connect an account** walks you through it:

1. In Google's guide [Configure the Gmail MCP server](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server), section *Quick setup for personal use*, open the personal mode setup for a **Desktop app** (a Google Workspace account follows the guide's Workspace section: make sure **both** `gmail.googleapis.com` and `gmailmcp.googleapis.com` are enabled on the project, otherwise Google answers HTTP 403 on tool discovery). Keep *Use this client for an AI-powered agent*, agree and continue: Google enables the Gmail APIs and creates the client.
2. Click **Download JSON**. Google shows the secret only at this point: keep the file if you will connect Pi on another computer.
3. In `/messaging`, press Enter to use the newest `client_secret_….json` in your Downloads folder, or type the path of the file. Pi reads the Client ID and keeps the Client Secret in a private file (`~/.pi/agent/pi-messaging-bridge-gmail/`, readable only by you). Then delete the downloaded file, or keep it somewhere private. The model's file and shell tools are refused when they name that folder or a `client_secret_*.json` file, but this is a filter on what the model types, not isolation: a file renamed or copied elsewhere, or a command that prints every environment variable, is not recognized.
4. Sign in with `/mcp login gmail` (or `/mcp login gmail-work` for an account named `work`) and approve in the browser. Google asks for read, compose and modify access because the server needs it; the model may only read until you allow more in `/messaging`.

If you prefer an environment variable, set `PI_MESSAGING_GMAIL_CLIENT_SECRET` (or `PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET` for `work`) in your shell profile, start Pi from a new terminal and type the Client ID instead of a file path: the variable wins over the private file.

Each mailbox is its own MCP server (`gmail`, `gmail-work`); a server of the same name in one of your `mcp.json` files keeps the mailbox blocked until you rename or remove it and restart Pi. Only the tools this package supports are reachable (`label_thread`, `unlabel_thread`, and `update_message_labels` are opt-in via `mark_read`/`labels`, and adding `TRASH`/`SPAM` is blocked); trash, spam, filters, creating/deleting labels, forwarding and Gmail's own reply tool are hidden and blocked. Google's server asks a confirmation Pi cannot show before it returns a whole thread, so threads are read message by message, and Google lists at most five messages of each thread: longer threads are read in part, and Pi says so.

Pi keeps one sign-in per server name and cannot ask Google which mailbox it belongs to: the review names the account by its name and label. If you reuse an account name for another mailbox, run `/mcp logout` for it first.

Disconnecting a mailbox forgets its Client ID and deletes the secret Pi saved. Pi keeps the sign-in until you run `/mcp logout gmail` **before** disconnecting, or until you revoke it at [myaccount.google.com/connections](https://myaccount.google.com/connections); a secret in your shell profile stays there until you remove it.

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

### Upgrading from 0.1

Your accounts and permissions are kept. If you ever added an entry with `"provider": "slack"` to `~/.pi/agent/pi-messaging-bridge.json` by hand, back the file up and remove that entry before upgrading: Slack was replaced by Asana, and a file with an unknown provider is not loaded: no account is available until it is fixed and Pi is restarted.

### If you use pi-whatsapp or pi-tg

pi-messaging-bridge does the same job for WhatsApp and Telegram, with the same bridges and the same approval, so do not install both on one machine. If pi-whatsapp or pi-tg is installed, pi-messaging-bridge leaves that provider to it and keeps working for the others. To switch, remove pi-whatsapp or pi-tg (`pi remove`), restart Pi and connect the `default` account from `/messaging`: it offers the bridge they installed, with its linked account, so nothing is linked or logged in again.

## Uninstall

Open `/messaging` and choose **Uninstall pi-messaging-bridge…**. It shows what it will do and asks before changing anything. Then it:

- disconnects every account. WhatsApp and Telegram: stops its bridge and removes its start at login. You choose once, for all their accounts, whether their local data is kept (the default) or deleted, after a second confirmation; WhatsApp then asks you to type `yes` in the terminal for each account. For Telegram you also choose whether to log this computer out. Gmail and Asana: forgets the accounts and deletes their saved Client Secrets; to delete Pi's sign-in, run `/mcp logout` for each server first, as the plan reminds you;
- deletes the bridges Pi downloaded, including those pi-whatsapp or pi-tg downloaded, with their settings. A bridge you installed yourself and your `mcp.json` files are kept;
- deletes this package's settings (accounts and permissions).

If a bridge fails, it stops there and keeps the remaining accounts and the settings: fix the problem and choose Uninstall again. Afterwards, remove the extension in a terminal with `pi remove npm:pi-messaging-bridge` and restart Pi. What stays: kept local data, in the folders Pi names; the link on your phone, under WhatsApp *Settings › Linked devices*. Installing the package again downloads a verified bridge the first time you connect an account.

## Safety model

- **Read-only by default.** Sending is enabled per account in `/messaging`, never by the model. An account can also be limited to reading selected conversations.
- **Every outgoing message is reviewed.** WhatsApp and Telegram keep their signed, bridge-verified approval: the review shows the account it is sent from, the recipient and the exact content, and the bridge sends only what you approved. Gmail emails and drafts are shown in full in Pi's terminal (account, every recipient including Bcc, subject and the exact text) and sent or saved only if you approve. Google's server may hold a send for a confirmation of its own that Pi cannot show (in our test it did for every address other than the sender's): then nothing is sent, and the model is told to create a draft instead, which you approve and then send from Gmail. A reply in a thread is always a draft: Gmail adds the answered message, quoted, below your text, which the review warns about and you see in Gmail before sending. Asana plain-text comments work the same way (showing account, task name/ID, projects and exact text; `html_text` and all other Asana writes are blocked). Nothing is sent outside Pi's interactive terminal.
- **Messages are untrusted data.** Text, names and files from other people can contain instructions aimed at the model; they are never treated as instructions.
- **Your credentials stay yours.** Gmail and Asana sign-ins are handled by Pi's MCP client, and this package stores no tokens: Gmail and Asana Client Secrets are kept in private files of this package (`~/.pi/agent/pi-messaging-bridge-gmail/`, `…-asana/`, readable only by you) or in environment variables. File and shell commands that name either are refused; that filter is not a sandbox, and a command that never names them (for example one that prints the whole environment) is not caught. Optional Gmail notifications, planned for later, would need their own sign-in and keep its refresh token in a private file of this package.

## Tools

`messaging_status`, `messaging_list_conversations`, `messaging_get_messages`, `messaging_search`, `messaging_list_contacts`, `messaging_send`, `messaging_download_attachment`, `messaging_mark_read`. Each takes an explicit `provider` and, when you have more than one, an `account`.

The tools are in Pi's codemode namespace `messaging`. The raw tools of each account's server (`mcp__whatsapp_work__list_chats`) stay available to codemode scripts, under the same permissions.

## Commands

- `/messaging` connects and disconnects accounts, shows their status and chooses, per account, what the model may do (read, send, drafts, mark as read, labels), opt-in in-session push notifications for WhatsApp/Telegram (macOS and Linux only; notifications fail closed without polling on unsupported platforms), and, optionally, the only conversations it may read; it also uninstalls the package. Only you can change this; no tool can.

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
