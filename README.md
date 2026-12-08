# pi-messaging-bridge

*One safe messaging layer for Pi agents: WhatsApp, Telegram, Slack and Gmail.*

> **Status: in development.** WhatsApp and Telegram work through their bridges; Slack and Gmail are not available yet. Not published.

Read and search your work conversations from [Pi](https://pi.dev) through one set of tools, and send messages or emails only after you approve each one inside Pi's terminal.

## Providers

| Provider | How it connects | Requires |
|---|---|---|
| WhatsApp | The [whatsapp-mcp](https://github.com/Gybra/whatsapp-mcp) bridge | [pi-whatsapp](https://github.com/Gybra/pi-whatsapp), set up with `/whatsapp-setup` |
| Telegram | The [tg-mcp](https://github.com/Gybra/tg-mcp) bridge (your own account) | [pi-tg](https://github.com/Gybra/pi-tg), set up with `/telegram-setup` |
| Slack | Slack's official MCP server, with your own internal Slack app | `/messaging-setup slack` |
| Gmail | Google's official Gmail MCP server, with your own Google OAuth client | `/messaging-setup gmail` |

Every provider is optional. Configure only the ones you use.

What each provider supports today:

| | WhatsApp | Telegram |
|---|---|---|
| List conversations | ✅ | ✅ (with unread counts) |
| Read and search messages | ✅ (history stored by the bridge) | ✅ (asks Telegram; reading a chat marks it read, as Telegram's terms require) |
| Find contacts | ✅ | ✅ |
| Download received files | ✅ | ✅ |
| Send text or a file from the bridge's outbox | ✅ with approval | ✅ with approval |
| Drafts, replies to a message, mark as read | – | – |

In Pi's `packages` list, put `pi-messaging-bridge` **before** `pi-whatsapp` and `pi-tg`. Pi runs extensions in that order, so a message your permissions do not allow is refused before the bridge's approval dialog opens.

## Safety model

- **Read-only by default.** Sending is enabled per account with `/messaging-permissions`, never by the model.
- **Every outgoing message is reviewed.** WhatsApp and Telegram keep their signed, bridge-verified approval. Slack and Gmail messages are shown in full in Pi's terminal before they are sent. Nothing is sent outside Pi's interactive terminal.
- **Messages are untrusted data.** Text, names and files from other people can contain instructions aimed at the model; they are never treated as instructions.
- **Your credentials stay yours.** Slack and Gmail sign-ins are handled by Pi's MCP client; this package stores no tokens or secrets.

## Planned tools

`messaging_status`, `messaging_list_conversations`, `messaging_get_messages`, `messaging_search`, `messaging_list_contacts`, `messaging_send`, `messaging_download_attachment`, `messaging_mark_read`. Each takes an explicit `provider` and, when you have more than one, an `account`.

## Commands

- `/messaging-status` lists the accounts, whether they are connected and what the model may do with them.
- `/messaging-permissions` chooses, per account, what the model may do (read, send, drafts, mark as read, labels) and the conversations it may send to or read from. Only you can change this; no tool can.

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

## License

MIT
