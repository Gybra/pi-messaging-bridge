// The /messaging menu: provider › accounts › connect, or on an account: status, permissions,
// disconnect; and uninstalling the whole package. Only the user reaches it; no tool can change
// accounts or permissions.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { isAccountName, OPERATIONS, withAccount } from "./config.ts";
import { DEFAULT_ACCOUNT, serverName } from "./bridges/instance.ts";
import { escapeReviewText } from "./bridges/telegram/review.ts";
import type { BridgeAccounts, MenuDeps } from "./types/bridges.ts";
import type { ChatChoice } from "./types/notifications.ts";
import type { AccountConfig, AccountStatus } from "./types/config.ts";
import type { Operation, ProviderId } from "./types/provider.ts";

const TITLES: Record<ProviderId, string> = { whatsapp: "WhatsApp", telegram: "Telegram", gmail: "Gmail", asana: "Asana", slack: "Slack" };
const BRIDGED = (provider: string) => provider === "whatsapp" || provider === "telegram";
const DIRECT = (provider: string) => provider === "gmail" || provider === "slack";
const CAN_NOTIFY = (provider: string) => BRIDGED(provider) || DIRECT(provider);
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
  // Only for MCP-backed servers this package registered (direct REST providers revoke their own OAuth tokens).
  const logouts = remote
    .filter((a) => !DIRECT(a.provider) && bridges.find((b) => b.provider === a.provider)?.usable?.(a.account) !== false)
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
  const recent = deps.recentChats ? (ids?: readonly string[]) => deps.recentChats!(status.provider, status.account, ids) : undefined;
  const entry = await editAccount(ctx, status, current, recent);
  if (!entry) return ctx.ui.notify("Permissions unchanged.", "info");
  try {
    await deps.save(withAccount(deps.config(), entry));
    ctx.ui.notify(`Saved: ${accountName(status)} may ${entry.permissions.join(", ") || "do nothing"}.`, "info");
  } catch (error) {
    ctx.ui.notify(`Permissions not saved: ${(error as Error).message}`, "error");
  }
}

/** Lets the user toggle permissions and edit the read allowlist; returns the new entry, or undefined if cancelled. */
export async function editAccount(
  ctx: ExtensionCommandContext,
  status: AccountStatus,
  current: AccountConfig | undefined,
  recentChats?: (ids?: readonly string[]) => Promise<ChatChoice[]>,
): Promise<AccountConfig | undefined> {
  const entry: AccountConfig = current
    ? structuredClone(current)
    : { provider: status.provider, account: status.account, permissions: ["read"] };
  for (;;) {
    const toggles = OPERATIONS.map((op) => `${entry.permissions.includes(op) ? "[x]" : "[ ]"} ${LABELS[op]}`);
    const notifyLabel = CAN_NOTIFY(status.provider)
      ? `${entry.notifications ? "[x]" : "[ ]"} In-session notifications (${status.provider === "gmail" ? "new emails, every 5 min" : status.provider === "slack" ? "new messages, Socket Mode" : "new messages"})`
      : undefined;
    const readFrom = `Read only from: ${entry.readFrom ? entry.readFrom.join(", ") || "no conversations" : "all conversations"}`;
    const notifyFrom = notifyLabel
      ? `Notify only from: ${
          entry.notifyFrom
            ? status.provider === "gmail"
              ? entry.notifyFrom.join(", ") || "no threads"
              : entry.notifyFrom.length
                ? `${entry.notifyFrom.length} chat${entry.notifyFrom.length === 1 ? "" : "s"}`
                : "no chats"
            : status.provider === "gmail"
              ? "all readable threads"
              : "all readable chats"
        }`
      : undefined;
    const items = [...toggles, ...(notifyLabel ? [notifyLabel] : []), ...(notifyFrom ? [notifyFrom] : []), readFrom, "Save", "Cancel"];
    const choice = await ctx.ui.select(`Permissions for ${accountName(status)}`, items);
    if (choice === undefined || choice === "Cancel") return undefined;
    if (choice === "Save") return entry;
    if (notifyLabel && choice === notifyLabel) {
      if (entry.notifications) {
        delete entry.notifications;
      } else if (
        await ctx.ui.confirm(
          "Enable in-session notifications?",
          status.provider === "gmail"
            ? "While Pi is open, this mailbox is polled every 5 minutes for new unread Inbox emails and shows them as untrusted notifications in chat. Notifications never start a turn, never reply, respect Read only from and Notify only from, and stop when Pi closes."
            : status.provider === "slack"
              ? "While Pi is open, new messages pushed over Slack Socket Mode appear as untrusted notifications in chat (no polling; requires an App-Level Token xapp-). Notifications never start a turn, never reply, respect Read only from and Notify only from, and stop when Pi closes."
              : "While Pi is open, new messages pushed by this account's local bridge appear as untrusted notifications in chat (no polling). Notifications never start a turn, never reply, respect Read only from and Notify only from, and stop when Pi closes.",
        )
      ) {
        entry.notifications = true;
      }
      continue;
    }
    if (notifyFrom && choice === notifyFrom) {
      if (BRIDGED(status.provider)) {
        // Only chats the model may read can notify: the picker offers, and reads, only those.
        const readFrom = entry.readFrom;
        const readable = recentChats ? () => recentChats(readFrom) : undefined;
        const picked = await pickChats(ctx, `Notify only from (${accountName(status)})`, status.provider, entry.notifyFrom, readable, readFrom);
        if (picked !== CANCELLED) {
          if (picked) entry.notifyFrom = picked;
          else delete entry.notifyFrom;
        }
      } else {
        const value = await ctx.ui.input("Threads that may notify (IDs, comma-separated; empty for all readable threads)", entry.notifyFrom?.join(", ") ?? "");
        if (value !== undefined) entry.notifyFrom = splitList(value).length ? splitList(value) : undefined;
        if (entry.notifyFrom === undefined) delete entry.notifyFrom;
      }
      continue;
    }
    if (choice === readFrom) {
      if (BRIDGED(status.provider) && recentChats) {
        const picked = await pickChats(ctx, `Read only from (${accountName(status)})`, status.provider, entry.readFrom, () => recentChats());
        if (picked !== CANCELLED) {
          if (picked) entry.readFrom = picked;
          else delete entry.readFrom;
        }
        continue;
      }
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

const CANCELLED = Symbol("cancelled");
const KIND_LABEL = { contact: "contact", group: "group", channel: "channel", saved: "saved messages" } as const;
const PICKER_VISIBLE = 10;
// A chat name or ID comes from other people: one escaped line, never terminal control sequences.
const escapedLine = (text: string) => escapeReviewText(text.replace(/[\r\n]+/g, " ")).text;

/** Shows a selector starting at `initialIndex`, so toggling a chat in a long list stays in place. */
async function selectAt(ctx: ExtensionCommandContext, title: string, options: string[], initialIndex: number): Promise<string | undefined> {
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function" || !options.length) {
    return ctx.ui.select(title, options);
  }
  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    let finished = false;
    const finish = (value: string | undefined) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    const list = new SelectList(
      options.map((label, i) => ({ value: String(i), label })),
      PICKER_VISIBLE,
      {
        selectedPrefix: (t) => theme.fg("accent", t),
        selectedText: (t) => theme.fg("accent", t),
        description: (t) => theme.fg("muted", t),
        scrollInfo: (t) => theme.fg("muted", t),
        noMatch: (t) => theme.fg("muted", t),
      },
    );
    let currentIndex = Math.max(0, Math.min(initialIndex, options.length - 1));
    list.setSelectedIndex(currentIndex);
    list.onSelectionChange = (item) => {
      currentIndex = Number(item.value);
    };
    list.onSelect = (item) => finish(options[Number(item.value)]);
    list.onCancel = () => finish(undefined);
    let listStartY = 3; // top border, wrapped title lines, blank line
    const component: Component & { capturesViewportInput: boolean; handleMouse(event: TuiMouseEvent): ReturnType<SelectList["handleMouse"]> } = {
      capturesViewportInput: true,
      render(width) {
        const w = Math.max(1, width);
        const rule = theme.fg("border", "─".repeat(w));
        const titleLines = wrapTextWithAnsi(theme.fg("accent", theme.bold(escapedLine(title))), w);
        listStartY = 1 + titleLines.length + 1;
        const selected = options[currentIndex] ?? "";
        const detail = visibleWidth(selected) > w - 4 ? ["", ...wrapTextWithAnsi(theme.fg("muted", selected), w)] : [];
        const lines = [
          rule,
          ...titleLines,
          "",
          ...list.render(w),
          ...detail,
          "",
          theme.fg("dim", truncateToWidth("↑↓/jk navigate  enter select  esc cancel", w, "")),
          rule,
        ];
        return lines.map((line) => truncateToWidth(line, w, ""));
      },
      handleInput(data) {
        if (data === "j" || data === "k") {
          currentIndex = data === "j" ? (currentIndex === options.length - 1 ? 0 : currentIndex + 1) : currentIndex === 0 ? options.length - 1 : currentIndex - 1;
          list.setSelectedIndex(currentIndex);
        } else {
          list.handleInput(data);
        }
        if (!finished) tui.requestRender();
      },
      handleMouse(event) {
        if (event.type !== "wheel" && event.y < listStartY) return undefined;
        const result = list.handleMouse({ ...event, y: event.y - listStartY });
        if (result?.handled && !finished) tui.requestRender();
        return result;
      },
      invalidate() {
        list.invalidate();
      },
    };
    return component;
  }, { blocked: { kind: "question", message: "Choose chats in /messaging" } });
}

/**
 * Lets the user tick chats from the account's recent ones (or add an ID, or a WhatsApp phone number).
 * Returns the chosen IDs (an empty list keeps a filter that allows no chat), undefined for "all chats",
 * or CANCELLED. With `allowed`, only those chats can be chosen (Notify only from within Read only from).
 */
export async function pickChats(
  ctx: ExtensionCommandContext,
  title: string,
  provider: ProviderId,
  current: string[] | undefined,
  recentChats?: () => Promise<ChatChoice[]>,
  allowed?: readonly string[],
): Promise<string[] | undefined | typeof CANCELLED> {
  const chosen = new Set(current ?? []);
  let chats: ChatChoice[] = [];
  let note = "";
  if (recentChats) {
    try {
      chats = await recentChats();
    } catch {
      note = " (the bridge's chats could not be listed: add chats by ID)";
    }
  }
  // Within Read only from every allowed chat is offered, named when the bridge could name it.
  if (allowed) {
    const named = new Map(chats.map((c) => [c.id, c]));
    chats = allowed.map((id) => named.get(id) ?? { id, name: id });
  }
  let touched = false;
  let filter = "";
  let selectedIndex = 0;
  const DONE = "Done";
  const ALL = "All chats (no filter)";
  const SEARCH = "Search by name…";
  const BY_ID = "Add a chat by ID…";
  const BY_PHONE = "Add a WhatsApp contact by phone number…";
  const CANCEL = "Cancel";
  const add = (id: string) => {
    if (allowed && !allowed.includes(id)) return ctx.ui.notify("That chat is outside Read only from, so it cannot notify: nothing added.", "warning");
    chosen.add(id);
    touched = true;
  };
  for (;;) {
    // Chosen chats always stay visible, so a search never hides one the user may want to remove.
    const visible = chats.filter((c) => chosen.has(c.id) || !filter || c.name.toLowerCase().includes(filter));
    const known = new Set(chats.map((c) => c.id));
    const rows = new Map<string, string>();
    // Escaping is not one-to-one, so a label already taken gets an ordinal: every row maps back to one ID.
    const row = (label: string, id: string) => {
      let key = label;
      for (let n = 2; rows.has(key); n++) key = `${label} (#${n})`;
      rows.set(key, id);
    };
    for (const c of visible) row(`${chosen.has(c.id) ? "[x]" : "[ ]"} ${escapedLine(c.name).slice(0, 60)}${c.kind ? ` · ${KIND_LABEL[c.kind]}` : ""} · ${escapedLine(c.id)}`, c.id);
    // Chosen chats not listed stay visible by ID, so they can be removed; one outside Read only from never notifies.
    for (const id of chosen) if (!known.has(id)) row(`[x] ${escapedLine(id)}${allowed && !allowed.includes(id) ? " · outside Read only from: never notifies" : ""}`, id);
    const unrestricted = current === undefined && !touched;
    const empty = unrestricted ? "none chosen = all chats" : "none chosen = no chats";
    const header = `${title}: ${chosen.size ? `${chosen.size} chosen` : empty}${filter ? ` · filter "${escapedLine(filter)}"` : ""}${note}`;
    // Actions first: Pi's selector shows ten rows at a time and opens at the top.
    const items = [DONE, SEARCH, BY_ID, ...(provider === "whatsapp" ? [BY_PHONE] : []), ALL, CANCEL, ...rows.keys()];
    const choice = await selectAt(ctx, header, items, selectedIndex);
    if (choice === undefined || choice === CANCEL) return CANCELLED;
    selectedIndex = Math.max(0, items.indexOf(choice));
    // Done never widens a filter: an emptied one allows no chat; only "All chats" removes it.
    if (choice === DONE) return chosen.size ? [...chosen] : unrestricted ? undefined : [];
    if (choice === ALL) return undefined;
    if (choice === SEARCH) {
      filter = ((await ctx.ui.input("Show chats whose name contains", filter)) ?? "").trim().toLowerCase();
      selectedIndex = 0;
      continue;
    }
    if (choice === BY_ID) {
      const id = (await ctx.ui.input(provider === "whatsapp" ? "Chat ID (JID), for example 123456789@g.us" : "Chat ID (chat_id), for example user:123 or channel:456", ""))?.trim();
      if (id) add(id);
      continue;
    }
    if (choice === BY_PHONE) {
      const digits = ((await ctx.ui.input("Phone number with country code, for example +39 333 1234567", "")) ?? "").replace(/[\s().-]/g, "").replace(/^\+/, "");
      // The same rule as whatsapp-mcp's phone numbers: 6 to 15 digits, not starting with 0.
      if (/^[1-9][0-9]{5,14}$/.test(digits)) add(`${digits}@s.whatsapp.net`);
      else if (digits) ctx.ui.notify("Not a phone number with its country code: nothing added.", "warning");
      continue;
    }
    const id = rows.get(choice);
    if (id === undefined) continue;
    if (chosen.has(id)) {
      chosen.delete(id);
      touched = true;
    } else add(id);
  }
}
