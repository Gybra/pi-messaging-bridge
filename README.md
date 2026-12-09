# pi-messaging-bridge

*One safe messaging layer for Pi agents: WhatsApp and Telegram today, Gmail and Asana next.*

> **Status: 0.1.** WhatsApp and Telegram work, with several accounts each. Gmail and Asana are planned.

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
| Gmail | Google's official Gmail MCP server, with your own Google OAuth client | planned |
| Asana | Asana's official MCP server, with your own Asana app: read tasks, reply with comments; every other Asana change is blocked | planned |

Every provider is optional. Connect only the accounts you use.

What each provider supports today:

| | WhatsApp | Telegram |
|---|---|---|
| List conversations | ✅ | ✅ (with unread counts) |
| Read and search messages | ✅ (history stored by the bridge) | ✅ (asks Telegram; reading a chat marks it read, as Telegram's terms require) |
| Find contacts | ✅ | ✅ |
| Download received files | ✅ | ✅ |
| Send text or a file from the bridge's outbox | ✅ with approval | ✅ with approval |
| Drafts, replies to a message, mark as read | – | – |

## Accounts

Run `/messaging`, choose a provider, then **Connect an account**. Pi installs the bridge (a checksum-verified download, or an executable you already have), links WhatsApp with a QR code or logs in to Telegram, and asks whether the bridge should start at login. The first account of a provider is called `default` and only asks for an optional label (for example "Personal"): it uses the bridge's own data, so a bridge pi-whatsapp or pi-tg already linked is reused as is. Each further account asks for a short name, for example `work`, which the model uses to choose the account; it runs its own bridge instance (`whatsapp-mcp --instance work`) with its own data, port and autostart, and needs bridge releases with `--instance`.

Before the first message of each Pi session, Pi asks once whether this session may approve that account's messages (it pairs a key that lives only in Pi's memory with the bridge); you still review every message.

Opening an account shows its status and what the model may do. From there you edit its permissions, check the setup and repeat any missing step (link, login, autostart), or disconnect it. Disconnecting stops that account's bridge and removes its autostart; you choose whether its local data is kept or deleted (and, for Telegram, whether the session is logged out). Other accounts are not affected. Disconnecting a provider's last account also deletes its bridge if Pi, pi-whatsapp or pi-tg downloaded it.

### If you use pi-whatsapp or pi-tg

pi-messaging-bridge does the same job for WhatsApp and Telegram, with the same bridges and the same approval, so do not install both on one machine. If pi-whatsapp or pi-tg is installed, pi-messaging-bridge leaves that provider to it and keeps working for the others. To switch, remove pi-whatsapp or pi-tg (`pi remove`), restart Pi and connect the `default` account from `/messaging`: it offers the bridge they installed, with its linked account, so nothing is linked or logged in again.

## Uninstall

Open `/messaging` and choose **Uninstall pi-messaging-bridge…**. It shows what it will do and asks before changing anything. Then it:

- disconnects every account: stops its bridge and removes its start at login. You choose once, for all accounts, whether their local data is kept (the default) or deleted, after a second confirmation; WhatsApp then asks you to type `yes` in the terminal for each account. For Telegram you also choose whether to log this computer out;
- deletes the bridges Pi downloaded, including those pi-whatsapp or pi-tg downloaded, with their settings. A bridge you installed yourself and your `mcp.json` files are kept;
- deletes this package's settings (accounts and permissions).

If a bridge fails, it stops there and keeps the remaining accounts and the settings: fix the problem and choose Uninstall again. Afterwards, remove the extension in a terminal with `pi remove npm:pi-messaging-bridge` and restart Pi. What stays: kept local data, in the folders Pi names; the link on your phone, under WhatsApp *Settings › Linked devices*. Installing the package again downloads a verified bridge the first time you connect an account.

## Safety model

- **Read-only by default.** Sending is enabled per account in `/messaging`, never by the model. An account can also be limited to reading selected conversations.
- **Every outgoing message is reviewed.** WhatsApp and Telegram keep their signed, bridge-verified approval: the review shows the account it is sent from, the recipient and the exact content, and the bridge sends only what you approved. Gmail messages and Asana comments are shown in full in Pi's terminal before they are sent. Nothing is sent outside Pi's interactive terminal.
- **Messages are untrusted data.** Text, names and files from other people can contain instructions aimed at the model; they are never treated as instructions.
- **Your credentials stay yours.** Gmail and Asana sign-ins are handled by Pi's MCP client, and this package stores no tokens or secrets. Optional Gmail notifications, planned for later, would need their own sign-in and keep its refresh token in a private file of this package.

## Tools

`messaging_status`, `messaging_list_conversations`, `messaging_get_messages`, `messaging_search`, `messaging_list_contacts`, `messaging_send`, `messaging_download_attachment`, `messaging_mark_read`. Each takes an explicit `provider` and, when you have more than one, an `account`.

The tools are in Pi's codemode namespace `messaging`. The raw tools of each account's server (`mcp__whatsapp_work__list_chats`) stay available to codemode scripts, under the same permissions.

## Commands

- `/messaging` connects and disconnects accounts, shows their status and chooses, per account, what the model may do (read, send, drafts, mark as read, labels) and, optionally, the only conversations it may read; it also uninstalls the package. Only you can change this; no tool can.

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
