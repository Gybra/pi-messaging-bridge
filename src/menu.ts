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

export async function messagingMenu(outer: ExtensionCommandContext, deps: MenuDeps): Promise<void> {
  if (outer.mode !== "tui" || !outer.hasUI) return outer.ui.notify("The messaging menu needs Pi's interactive terminal.", "error");
  const ctx = keepingNotices(outer);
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

/**
 * Pi shows notices as a line in the chat, behind the menu that reopens at once: keep the
 * last one, so the next menu can show it in its title.
 */
function keepingNotices(ctx: ExtensionCommandContext): MenuContext {
  let last: string | undefined;
  const ui = Object.create(ctx.ui, {
    notify: { value: (message: string, level?: "info" | "warning" | "error") => ((last = message), ctx.ui.notify(message, level)) },
  });
  return Object.create(ctx, {
    ui: { value: ui },
    lastNotice: { value: () => [last, (last = undefined)][0] },
  });
}

type MenuContext = ExtensionCommandContext & { lastNotice(): string | undefined };

/** A menu title with the last notice under it, if any. */
const withNotice = (ctx: MenuContext, title: string) => {
  const notice = ctx.lastNotice();
  return notice ? `${title}\n\n${notice}` : title;
};

function providerEntry(bridge: BridgeAccounts, deps: MenuDeps): { text: string; bridge: BridgeAccounts } {
  const owner = deps.managedElsewhere().get(bridge.provider);
  const count = deps.config().accounts.filter((a) => a.provider === bridge.provider).length;
  const detail = owner ? `managed by ${owner}` : count === 0 ? "no account" : count === 1 ? "1 account" : `${count} accounts`;
  return { text: `${TITLES[bridge.provider]} · ${detail}`, bridge };
}

const accountName = (a: AccountStatus) => `${a.account}${a.label ? ` (${a.label})` : ""}`;

async function providerMenu(ctx: MenuContext, bridge: BridgeAccounts, deps: MenuDeps): Promise<void> {
  const title = TITLES[bridge.provider];
  for (;;) {
    const accounts = deps.registry.accounts().filter((a) => a.provider === bridge.provider);
    const rows = accounts.map((a) => `${accountName(a)} · ${a.available ? "connected" : "not connected"} · allowed: ${a.permissions.join(", ") || "nothing"}`);
    const connect = "+ Connect an account";
    const choice = await ctx.ui.select(withNotice(ctx, `${title} accounts`), [...rows, connect, BACK]);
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

/**
 * Asks a new account's name and optional label. The first account is always "default": it
 * runs the bridge without --instance, so it reuses a bridge and link pi-whatsapp or pi-tg set up.
 */
async function askAccountName(ctx: ExtensionCommandContext, taken: string[]): Promise<{ account: string; label?: string } | undefined> {
  if (!taken.includes(DEFAULT_ACCOUNT)) {
    const label = await ctx.ui.input("Label for this account (optional, for example Personal or your phone number)", "");
    return label === undefined ? undefined : { account: DEFAULT_ACCOUNT, label: label.trim().slice(0, 100) || undefined };
  }
  const account = (
    await ctx.ui.input(
      `Short name for this new account, which the model uses to tell it from "${taken.join('", "')}": lowercase letters, digits and single hyphens (for example work)`,
      "",
    )
  )?.trim();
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

async function accountMenu(ctx: MenuContext, bridge: BridgeAccounts, account: AccountStatus, deps: MenuDeps): Promise<void> {
  const title = `${TITLES[bridge.provider]} account "${accountName(account)}"`;
  const actions = {
    permissions: "Permissions: what the model may do",
    pair: "Allow this Pi session to approve its messages",
    reconnect: "Check the setup and repeat missing steps (link, login, autostart)",
    disconnect: "Disconnect…",
  };
  for (;;) {
    const current = deps.config().accounts.find((a) => a.provider === account.provider && a.account === account.account);
    const allowed = `Allowed: ${current?.permissions.join(", ") || "nothing"}`;
    const status = await bridge.status(account.account);
    const choice = await ctx.ui.select(withNotice(ctx, `${title}\n${status}\n${allowed}`), [...Object.values(actions), BACK]);
    if (choice === undefined || choice === BACK) return;
    if (choice === actions.permissions) await editPermissions(ctx, account, deps);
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

/** Lets the user toggle permissions and edit the read allowlist; returns the new entry, or undefined if cancelled. */
export async function editAccount(ctx: ExtensionCommandContext, status: AccountStatus, current: AccountConfig | undefined): Promise<AccountConfig | undefined> {
  const entry: AccountConfig = current
    ? structuredClone(current)
    : { provider: status.provider, account: status.account, permissions: ["read"] };
  for (;;) {
    const toggles = OPERATIONS.map((op) => `${entry.permissions.includes(op) ? "[x]" : "[ ]"} ${LABELS[op]}`);
    const readFrom = `Read only from: ${entry.readFrom ? entry.readFrom.join(", ") : "all conversations"}`;
    const choice = await ctx.ui.select(`Permissions for ${accountName(status)}`, [...toggles, readFrom, "Save", "Cancel"]);
    if (choice === undefined || choice === "Cancel") return undefined;
    if (choice === "Save") return entry;
    if (choice === readFrom) {
      const value = await ctx.ui.input("Conversations the model may read (IDs, comma-separated; empty for all)", entry.readFrom?.join(", ") ?? "");
      if (value !== undefined) entry.readFrom = splitList(value).length ? splitList(value) : undefined;
      if (entry.readFrom === undefined) delete entry.readFrom;
      continue;
    }
    const op = OPERATIONS[toggles.indexOf(choice)];
    if (entry.permissions.includes(op)) {
      entry.permissions = entry.permissions.filter((p) => p !== op);
    } else if (op === "read" || (await ctx.ui.confirm(`Allow: ${LABELS[op]}?`, "The model may then propose this operation for this account, to any conversation. You review every message, with its recipient, before it is sent."))) {
      entry.permissions = [...entry.permissions, op];
    }
  }
}

const splitList = (value: string) => [...new Set(value.split(",").map((s) => s.trim()).filter(Boolean))];
