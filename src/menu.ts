// The /messaging menu: provider › accounts › connect, or on an account: status, permissions,
// disconnect; and uninstalling the whole package. Only the user reaches it; no tool can change
// accounts or permissions.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isAccountName, OPERATIONS, withAccount } from "./config.ts";
import { DEFAULT_ACCOUNT, serverName } from "./bridges/instance.ts";
import type { BridgeAccounts, MenuDeps } from "./types/bridges.ts";
import type { AccountConfig, AccountStatus } from "./types/config.ts";
import type { Operation, ProviderId } from "./types/provider.ts";

const TITLES: Record<ProviderId, string> = { whatsapp: "WhatsApp", telegram: "Telegram", gmail: "Gmail", asana: "Asana" };
const BRIDGED = (provider: string) => provider === "whatsapp" || provider === "telegram";
const LABELS: Record<Operation, string> = { read: "Read and search", send: "Send (each message reviewed)", draft: "Create drafts", mark_read: "Mark as read", labels: "Change labels" };
const BACK = "← Back";
const UNINSTALL = "Uninstall pi-messaging-bridge…";
const KEEP_DATA = "Keep local data (recommended): sessions, message history and downloads stay on this computer";
const PURGE_DATA = "Delete local data: sessions, message history, downloads and the bridges' credentials";
const DELETE_DATA = "Delete the local data of every account permanently";

export async function messagingMenu(outer: ExtensionCommandContext, deps: MenuDeps): Promise<void> {
  if (outer.mode !== "tui" || !outer.hasUI) return outer.ui.notify("The messaging menu needs Pi's interactive terminal.", "error");
  const ctx = keepingNotices(outer);
  // Reload the settings file on entry so changes from another Pi session are visible immediately.
  const unreadable = await deps.reloadConfig();
  if (unreadable) ctx.ui.notify(`${unreadable}. Restore access to it or repair it before changing accounts or permissions.`, "warning");
  for (;;) {
    const entries = deps.bridges.map((b) => providerEntry(b, deps));
    const choice = await ctx.ui.select(withNotice(ctx, "Messaging: choose a provider"), [...entries.map((e) => e.text), UNINSTALL]);
    if (choice === UNINSTALL) {
      if (await uninstallPackage(ctx, deps)) return;
      continue;
    }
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
    reconnect: BRIDGED(bridge.provider) ? "Check the setup and repeat missing steps (link, login, autostart)" : "Check the setup and repeat missing steps",
    disconnect: "Disconnect…",
  };
  for (;;) {
    const current = deps.config().accounts.find((a) => a.provider === account.provider && a.account === account.account);
    const allowed = `Allowed: ${current?.permissions.join(", ") || "nothing"}`;
    const status = await bridge.status(account.account);
    const notify = deps.notificationStatus?.(account.provider, account.account);
    const header = [title, status, ...(notify ? [notify] : []), allowed].join("\n");
    const choice = await ctx.ui.select(withNotice(ctx, header), [...Object.values(actions), BACK]);
    if (choice === undefined || choice === BACK) return;
    if (choice === actions.permissions) await editPermissions(ctx, account, deps);
    else if (choice === actions.reconnect) {
      await bridge.connect(ctx, account.account);
      deps.restartNotifications?.(account.provider, account.account);
    } else if (choice === actions.disconnect) {
      await bridge.disconnect(ctx, account.account);
      if (!deps.config().accounts.some((a) => a.provider === account.provider && a.account === account.account)) return;
    }
  }
}

/**
 * Disconnects every account, deletes the bridges a package downloaded and this package's
 * settings, after one confirmation and one data choice for all accounts. Returns true when done;
 * removing the extension itself is left to `pi remove`, which needs a Pi restart anyway.
 */
async function uninstallPackage(ctx: MenuContext, deps: MenuDeps): Promise<boolean> {
  // Another Pi session may have changed the accounts since this one started.
  const unreadable = await deps.reloadConfig();
  if (unreadable) {
    ctx.ui.notify(`${unreadable}. Do not delete it now: uninstalling needs it to find your accounts. Restore or fix it, then choose Uninstall again.`, "error");
    return false;
  }
  const snapshot = JSON.stringify(deps.config());
  const others = deps.managedElsewhere();
  const bridges = deps.bridges.filter((b) => !others.has(b.provider));
  const ours = () => deps.config().accounts.filter((a) => bridges.some((b) => b.provider === a.provider));
  const accounts = ours();
  const bridged = accounts.filter((a) => BRIDGED(a.provider));
  const remote = accounts.filter((a) => !BRIDGED(a.provider));
  // Only for servers this package registered: another server of that name would be signed out instead.
  const logouts = remote
    .filter((a) => bridges.find((b) => b.provider === a.provider)?.usable?.(a.account) !== false)
    .map((a) => `/mcp logout ${serverName(a.provider, a.account)}`);
  const remoteNames = [...new Set(remote.map((a) => TITLES[a.provider]))].join(" and ");
  const plan = [
    accounts.length ? `• Disconnect ${accounts.map((a) => `${TITLES[a.provider]} "${a.account}"`).join(", ")}.` : "• No account is connected.",
    ...(bridged.length ? ["• Stop each WhatsApp and Telegram bridge and remove its start at login."] : []),
    ...(remote.length ? [`• Forget the ${remoteNames} ${remote.length === 1 ? "account" : "accounts"}.${logouts.length ? ` Pi keeps their sign-in: to delete it, cancel and run ${logouts.join(", ")} first.` : ""}`] : []),
    "• Delete the WhatsApp and Telegram bridges Pi downloaded, also those pi-whatsapp or pi-tg downloaded. A bridge you installed yourself is kept.",
    "• Delete this package's settings: accounts and permissions.",
    "• Leave your mcp.json files unchanged.",
    ...[...others].map(([provider, owner]) => `• Leave ${TITLES[provider as ProviderId]} to ${owner}, which manages it.`),
    "Then you remove the extension itself with one command.",
  ];
  const cancelled = () => (ctx.ui.notify("Nothing was changed.", "info"), false);
  if (!(await ctx.ui.confirm("Uninstall pi-messaging-bridge?", plan.join("\n")))) return cancelled();
  let purge = false;
  if (bridged.length) {
    const choice = await ctx.ui.select("What should happen to the accounts' data on this computer?", [KEEP_DATA, PURGE_DATA]);
    if (choice !== KEEP_DATA && choice !== PURGE_DATA) return cancelled();
    if (choice === PURGE_DATA) {
      // A select, so that Cancel is chosen by default for an irreversible deletion.
      const sure = await ctx.ui.select(
        "Permanently delete the sessions, message history, downloaded files and credentials of every account? This cannot be undone. For each WhatsApp account the bridge then asks you to type \"yes\" in the terminal.",
        ["Cancel", DELETE_DATA],
      );
      if (sure !== DELETE_DATA) return cancelled();
      purge = true;
    }
  }
  const logout =
    accounts.some((a) => a.provider === "telegram") &&
    (await ctx.ui.confirm("Also log this computer out of Telegram?", "This ends each account's tg-mcp session on Telegram's side. If you skip it, the sessions stay listed in your Telegram apps under Settings › Devices."));
  if ((await deps.reloadConfig()) || JSON.stringify(deps.config()) !== snapshot) {
    ctx.ui.notify("The accounts changed while you were choosing, so nothing was removed. Choose Uninstall again.", "error");
    return false;
  }
  const left: string[] = [];
  let stopped = false;
  try {
    for (const bridge of bridges) {
      const result = await bridge.uninstall(ctx, { purge, logout });
      left.push(...result.notes);
      // A provider that failed stops here: no other provider's bridges or data are touched.
      if ((stopped = !result.complete)) break;
    }
  } catch (error) {
    left.push(`Uninstalling failed: ${(error as Error).message}.`);
    stopped = true;
  }
  if (stopped) {
    ctx.ui.notify([...left, "Uninstalling stopped there; nothing else was removed. Fix the problem and choose Uninstall again."].join("\n"), "error");
    return false;
  }
  try {
    await deps.removeConfig();
  } catch (error) {
    ctx.ui.notify([...left, `The accounts and bridges were removed, but the uninstall did not finish (${(error as Error).message}): choose Uninstall again.`].join("\n"), "error");
    return false;
  }
  ctx.ui.notify(
    [
      "pi-messaging-bridge's accounts, bridges and settings were removed.",
      ...left,
      "Last step: remove the extension in a terminal with `pi remove npm:pi-messaging-bridge` (or the source `pi list` shows), then restart Pi.",
    ].join("\n"),
    "info",
  );
  return true;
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
    const notifyLabel = BRIDGED(status.provider) ? `${entry.notifications ? "[x]" : "[ ]"} In-session notifications (new messages)` : undefined;
    const readFrom = `Read only from: ${entry.readFrom ? entry.readFrom.join(", ") : "all conversations"}`;
    const items = [...toggles, ...(notifyLabel ? [notifyLabel] : []), readFrom, "Save", "Cancel"];
    const choice = await ctx.ui.select(`Permissions for ${accountName(status)}`, items);
    if (choice === undefined || choice === "Cancel") return undefined;
    if (choice === "Save") return entry;
    if (notifyLabel && choice === notifyLabel) {
      if (entry.notifications) {
        delete entry.notifications;
      } else if (
        await ctx.ui.confirm(
          "Enable in-session notifications?",
          "While Pi is open, new messages pushed by this account's local bridge appear as untrusted notifications in chat (no polling). Notifications never start a turn, never reply, respect Read only from, and stop when Pi closes.",
        )
      ) {
        entry.notifications = true;
      }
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
    } else if (op === "read" || (await ctx.ui.confirm(`Allow: ${LABELS[op]}?`, "The model may then propose this operation for this account, to any conversation. You review every message, with its recipient, before it is sent."))) {
      entry.permissions = [...entry.permissions, op];
    }
  }
}

const splitList = (value: string) => [...new Set(value.split(",").map((s) => s.trim()).filter(Boolean))];
