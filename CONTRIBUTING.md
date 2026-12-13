# Contributing

## Development

```sh
npm install --no-package-lock --ignore-scripts
npm run typecheck
npm test
```

Tests never use a real WhatsApp, Telegram, Gmail, Slack or Asana account (see AGENTS.md).

## Code shared with pi-whatsapp and pi-tg

The WhatsApp and Telegram setup, approval and uninstall code is copied from [pi-whatsapp](https://github.com/Gybra/pi-whatsapp) and [pi-tg](https://github.com/Gybra/pi-tg) (MIT, same author), which stay maintained on their own. Each copied file starts with its origin and commit. When one side changes, apply the change to the other, above all for approval, review, protocol and guard fixes.

| This package | pi-whatsapp (541a222) | pi-tg (48c1af8) | Adapted for |
|---|---|---|---|
| `src/bridges/<p>/approval.ts` | `src/approval.ts` | `src/approval.ts` | raw tool names (the account prefix is stripped by the caller) |
| `src/bridges/<p>/protocol.ts` | `src/protocol.ts` | `src/protocol.ts` | unchanged |
| `src/bridges/<p>/review.ts` | `src/review.ts` | `src/review.ts` | the sending account in the review; Telegram's screen also takes a title and an approve label, for the Gmail review (`src/review.ts`) |
| `src/bridges/<p>/bridge-cli.ts` | `src/bridge-cli.ts` | `src/bridge-cli.ts` | `--instance`, `api_port` |
| `src/bridges/<p>/bridge-client.ts` | `src/bridge-client.ts` | `src/bridge-client.ts` | WhatsApp: the account's port as `Host`; Telegram: previews up to tg-mcp's 50 MiB attachment limit |
| `src/bridges/<p>/paths.ts` | `src/config.ts` | `src/config.ts` | settings read only to reuse an installed bridge |
| `src/bridges/<p>/guard.ts` | `src/guard.ts` | `src/guard.ts` | instance directories |
| `src/bridges/<p>/install.ts` | `src/install.ts` | `src/install.ts` | unchanged |
| `src/bridges/whatsapp/link-view.ts` | `src/link-view.ts` | – | unchanged |
| `src/bridges/telegram/login-view.ts`, `wizard.ts` | – | `src/login-view.ts`, `src/wizard.ts` | unchanged |
| `src/bridges/whatsapp/uninstall.ts` | `src/uninstall.ts` | – | one account at a time; the whole package is uninstalled from `src/menu.ts` |
| `src/bridges/<p>/accounts.ts` | `extensions/index.ts` | `extensions/index.ts` | several accounts, the `/messaging` menu, one approval controller per account created once |
| `src/types/<p>.ts` | `src/types/*.ts` | `src/types/*.ts` | merged into one module per provider |
| `test/<p>-*.test.ts` | `test/*.test.ts` | `test/*.test.ts` | the same adaptations |
| `<p>-bridge-release.json` | `bridge-release.json` | `bridge-release.json` | bumped with each bridge release |
