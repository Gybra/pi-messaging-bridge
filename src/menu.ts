// The /messaging menu: provider › accounts › connect, or on an account: status, permissions,
// pairing, disconnect. Only the user reaches it; no tool can change accounts or permissions.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isAccountName, OPERATIONS, withAccount } from "./config.ts";
import { DEFAULT_ACCOUNT } from "./bridges/instance.ts";
import type { BridgeAccounts, BridgeProviderId, MenuDeps } from "./types/bridges.ts";
import type { AccountConfig, AccountStatus } from "./types/config.ts";
import type { Operation } from "./types/provider.ts";

const TITLES: Record<BridgeProviderId, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };
const LABELS: Record<Operation, string> = { read: "Read and search", send: "Send (each message reviewed)", draft: "Create drafts", mark_read: "Mark as read", labels: "Change labels" };
const BACK = "← Back";

export async function messagingMenu(ctx: ExtensionCommandContext, deps: MenuDeps): Promise<void> {
  if (ctx.mode !== "tui" || !ctx.hasUI) return ctx.ui.notify("The messaging menu needs Pi's interactive terminal.", "error");
  for (;;) {
    const entries = deps.bridges.map((b) => providerEntry(b, deps));
    const choice = await ctx.ui.select("Messaging: choose a provider", entries.map((e) => e.text));
    const bridge = entries.find((e) => e.text === choice)?.bridge;
    if (!bridge) return;
    const owner = deps.managedElsewhere().get(bridge.provider);
    if (owner) {
      ctx.ui.notify(`${TITLES[bridge.provider]} is managed by ${owner}. To manage ${TITLES[bridge.provider]} accounts here, remove ${owner} (pi remove) and restart Pi: its bridge and login are kept.`, "info");
      continue;
    }
    await providerMenu(ctx, bridge, deps);
  }
}

function providerEntry(bridge: BridgeAccounts, deps: MenuDeps): { text: string; bridge: BridgeAccounts } {
  const owner = deps.managedElsewhere().get(bridge.provider);
  const count = deps.config().accounts.filter((a) => a.provider === bridge.provider).length;
  const detail = owner ? `managed by ${owner}` : count === 0 ? "no account" : count === 1 ? "1 account" : `${count} accounts`;
  return { text: `${TITLES[bridge.provider]} · ${detail}`, bridge };
}

const accountName = (a: AccountStatus) => `${a.account}${a.label ? ` (${a.label})` : ""}`;

async function providerMenu(ctx: ExtensionCommandContext, bridge: BridgeAccounts, deps: MenuDeps): Promise<void> {
  const title = TITLES[bridge.provider];
  for (;;) {
    const accounts = deps.registry.accounts().filter((a) => a.provider === bridge.provider);
    const rows = accounts.map((a) => `${accountName(a)} · ${a.available ? "connected" : "not connected"} · allowed: ${a.permissions.join(", ") || "nothing"}`);
    const connect = "+ Connect an account";
    const choice = await ctx.ui.select(`${title} accounts`, [...rows, connect, BACK]);
    if (choice === undefined || choice === BACK) return;
    if (choice === connect) {
      const name = await askAccountName(ctx, accounts.map((a) => a.account));
      if (name) await bridge.connect(ctx, name.account);
      if (name?.label && deps.config().accounts.some((a) => a.provider === bridge.provider && a.account === name.account)) {
        const entry = deps.config().accounts.find((a) => a.provider === bridge.provider && a.account === name.account)!;
        await deps.save(withAccount(deps.config(), { ...entry, label: name.label }));
      }
      continue;
    }
    const account = accounts[rows.indexOf(choice)];
    if (account) await accountMenu(ctx, bridge, account, deps);
  }
}

/** Asks a new account's name and optional label; "default" is offered for the first account. */
async function askAccountName(ctx: ExtensionCommandContext, taken: string[]): Promise<{ account: string; label?: string } | undefined> {
  const suggestion = taken.includes(DEFAULT_ACCOUNT) ? "" : DEFAULT_ACCOUNT;
  const account = (await ctx.ui.input("Account name: lowercase letters and digits, optionally with single hyphens (for example work)", suggestion))?.trim();
  if (!account) return undefined;
  if (!isAccountName(account)) {
    ctx.ui.notify(`"${account}" is not a valid account name: use 1-32 lowercase letters and digits, optionally separated by single hyphens.`, "error");
    return undefined;
  }
  if (taken.includes(account)) {
    ctx.ui.notify(`The account "${account}" already exists.`, "error");
    return undefined;
  }
  const label = (await ctx.ui.input("Label shown in Pi (optional, for example your phone number or Work)", ""))?.trim().slice(0, 100);
  return { account, label: label || undefined };
}

async function accountMenu(ctx: ExtensionCommandContext, bridge: BridgeAccounts, account: AccountStatus, deps: MenuDeps): Promise<void> {
  const title = `${TITLES[bridge.provider]} account "${accountName(account)}"`;
  const actions = {
    status: "Status",
    permissions: "Permissions: what the model may do",
    pair: "Allow this Pi session to approve its messages",
    reconnect: "Set up again (link, login, autostart)",
    disconnect: "Disconnect…",
  };
  for (;;) {
    const choice = await ctx.ui.select(title, [...Object.values(actions), BACK]);
    if (choice === undefined || choice === BACK) return;
    if (choice === actions.status) ctx.ui.notify(`${title}: ${await bridge.status(account.account)}`, "info");
    else if (choice === actions.permissions) await editPermissions(ctx, account, deps);
    else if (choice === actions.pair) await bridge.pair(ctx, account.account);
    else if (choice === actions.reconnect) await bridge.connect(ctx, account.account);
    else if (choice === actions.disconnect) {
      await bridge.disconnect(ctx, account.account);
      if (!deps.config().accounts.some((a) => a.provider === account.provider && a.account === account.account)) return;
    }
  }
}

async function editPermissions(ctx: ExtensionCommandContext, status: AccountStatus, deps: MenuDeps): Promise<void> {
  const current = deps.config().accounts.find((a) => a.provider === status.provider && a.account === status.account);
  const entry = await editAccount(ctx, status, current);
  if (!entry) return ctx.ui.notify("Permissions unchanged.", "info");
  try {
    await deps.save(withAccount(deps.config(), entry));
    ctx.ui.notify(`Saved: ${accountName(status)} may ${entry.permissions.join(", ") || "do nothing"}.`, "info");
  } catch (error) {
    ctx.ui.notify(`Permissions not saved: ${(error as Error).message}`, "error");
  }
}

/** Lets the user toggle permissions and edit allowlists; returns the new entry, or undefined if cancelled. */
export async function editAccount(ctx: ExtensionCommandContext, status: AccountStatus, current: AccountConfig | undefined): Promise<AccountConfig | undefined> {
  const entry: AccountConfig = current
    ? structuredClone(current)
    : { provider: status.provider, account: status.account, permissions: ["read"], sendTo: [] };
  for (;;) {
    const toggles = OPERATIONS.map((op) => `${entry.permissions.includes(op) ? "[x]" : "[ ]"} ${LABELS[op]}`);
    const sendTo = `Send allowlist: ${entry.sendTo.length ? entry.sendTo.join(", ") : "empty"}`;
    const readFrom = `Read only from: ${entry.readFrom ? entry.readFrom.join(", ") : "all conversations"}`;
    const choice = await ctx.ui.select(`Permissions for ${accountName(status)}`, [...toggles, sendTo, readFrom, "Save", "Cancel"]);
    if (choice === undefined || choice === "Cancel") return undefined;
    if (choice === "Save") return entry;
    if (choice === sendTo) {
      const value = await ctx.ui.input("Conversations the model may send to (IDs or addresses, comma-separated)", entry.sendTo.join(", "));
      if (value !== undefined) entry.sendTo = splitList(value);
      continue;
    }
    if (choice === readFrom) {
      const value = await ctx.ui.input("Conversations the model may read (IDs, comma-separated; empty for all)", entry.readFrom?.join(", ") ?? "");
      if (value !== undefined) entry.readFrom = splitList(value).length ? splitList(value) : undefined;
      if (entry.readFrom === undefined) delete entry.readFrom;
      continue;
    }
    const op = OPERATIONS[toggles.indexOf(choice)];
    if (entry.permissions.includes(op)) {
      entry.permissions = entry.permissions.filter((p) => p !== op);
    } else if (op === "read" || (await ctx.ui.confirm(`Allow: ${LABELS[op]}?`, "The model may then propose this operation for this account. Sends go only to the allowlist, and you review every message before it is sent."))) {
      entry.permissions = [...entry.permissions, op];
    }
  }
}

const splitList = (value: string) => [...new Set(value.split(",").map((s) => s.trim()).filter(Boolean))];
