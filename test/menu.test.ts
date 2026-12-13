import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { editAccount, messagingMenu, pickChats } from "../src/menu.ts";
import { createRegistry } from "../src/registry.ts";
import type { BridgeAccounts } from "../src/types/bridges.ts";
import type { Config } from "../src/types/config.ts";
import { fakeProvider } from "./helpers.ts";

/** Scripted UI: each select answers with the first option starting with the queued text; undefined closes the menu. */
function ui(selects: (string | undefined)[], inputs: (string | undefined)[] = [], confirms: boolean[] = []) {
  const shown: string[][] = [];
  const titles: string[] = [];
  const notices: string[] = [];
  const asked: string[] = [];
  return {
    shown,
    titles,
    notices,
    asked,
    ctx: {
      mode: "tui",
      hasUI: true,
      ui: {
        select: async (title: string, options: string[]) => {
          titles.push(title);
          shown.push(options);
          const answer = selects.shift();
          return answer === undefined ? undefined : options.find((o) => o.startsWith(answer));
        },
        input: async () => inputs.shift(),
        confirm: async (title: string, message = "") => (asked.push(`${title}\n${message}`), confirms.shift() ?? false),
        notify: (message: string) => notices.push(message),
      },
    } as never,
  };
}

function env(config: Config, managedElsewhere = new Map<string, string>(), failing = false, configProblem?: string) {
  let current = config;
  let onReload: (() => void) | undefined;
  const calls: string[] = [];
  const bridge = (provider: "whatsapp" | "telegram" | "gmail" | "asana" | "slack"): BridgeAccounts => ({
    provider,
    register: async () => {},
    approve: async () => undefined,
    connect: async (ctx, account) => {
      calls.push(`connect ${account}`);
      ctx.ui.notify(`"${account}" is ready`, "info");
      if (current.accounts.some((a) => a.account === account)) return;
      current = { ...current, accounts: [...current.accounts, { provider: "whatsapp", account, permissions: ["read"] }] };
    },
    disconnect: async (_ctx, account) => {
      calls.push(`disconnect ${account}`);
      current = { ...current, accounts: current.accounts.filter((a) => a.account !== account) };
    },
    uninstall: async (_ctx, choices) => {
      calls.push(`uninstall ${provider} ${JSON.stringify(choices)}`);
      if (failing && provider === "whatsapp") return { notes: ["The WhatsApp account \"work\" could not be stopped (boom): it and the WhatsApp accounts after it were kept."], complete: false };
      current = { ...current, accounts: current.accounts.filter((a) => a.provider !== provider) };
      return { notes: provider === "whatsapp" ? ["Data kept."] : [], complete: true };
    },
    status: async (account) => `status of ${account}`,
    shutdown: async () => {},
    guard: () => undefined,
  });
  const registry = createRegistry([fakeProvider], { toolNames: () => ["mcp__whatsapp__list_chats"], config: () => current, enabled: (p) => !managedElsewhere.has(p.id) });
  const deps = {
    registry,
    bridges: [bridge("whatsapp"), bridge("telegram")],
    managedElsewhere: () => managedElsewhere,
    config: () => current,
    save: async (next: Config) => void (current = next),
    removeConfig: async () => void (calls.push("removeConfig"), (current = { version: 1, accounts: [] })),
    reloadConfig: async () => (onReload?.(), configProblem),
  };
  return { deps, calls, bridge, config: () => current, onReload: (f: () => void) => void (onReload = f) };
}

test("the first account is default without asking a name; only its label is asked", async () => {
  const e = env({ version: 1, accounts: [] });
  const u = ui(["WhatsApp", "+ Connect", undefined, undefined], ["Personal phone"]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(u.shown[0], ["WhatsApp · no account", "Telegram · no account", "Uninstall pi-messaging-bridge…"]);
  assert.deepEqual(e.calls, ["connect default"]);
  assert.equal(e.config().accounts[0].label, "Personal phone");
  assert.match(u.titles[2], /WhatsApp accounts\n\n"default" is ready/, "the result shows in the next menu");
});

test("the account menu shows its status and the result of the last action in its title", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"] }] });
  const u = ui(["WhatsApp", "default", "Check the setup", undefined, undefined, undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.ok(!u.shown[2].includes("Status"));
  assert.match(u.titles[2], /^WhatsApp account "default"\nstatus of default\nAllowed: read$/);
  assert.match(u.titles[3], /\nAllowed: read\n\n"default" is ready$/);
});

test("refuses invalid or duplicate account names before touching the bridge", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"] }] });
  for (const name of ["Work Phone", "a--b", "default"]) {
    const u = ui(["WhatsApp", "+ Connect", undefined, undefined], [name]);
    await messagingMenu(u.ctx, e.deps);
    assert.match(u.notices.join("\n"), /not a valid account name|already exists/, name);
  }
  assert.deepEqual(e.calls, []);
});

test("an account can be disconnected; pairing is left to the first message", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", label: "Work", permissions: ["read"] }] });
  const u = ui(["WhatsApp", "work (Work)", "Disconnect", undefined, undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.ok(!u.shown[2].some((o) => /pair|approve/i.test(o)));
  assert.deepEqual(e.calls, ["disconnect work"]);
  assert.deepEqual(e.config().accounts, []);
});

test("permissions are edited per account and sending needs a confirmation", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", permissions: ["read"] }] });
  const u = ui(["WhatsApp", "work", "Permissions", "[ ] Send", "Save", "← Back", undefined, undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.config().accounts[0].permissions, ["read", "send"]);
  assert.ok(!u.shown.flat().some((o) => o.startsWith("Send allowlist")));
});

test("a provider another package manages only explains how to switch", async () => {
  const e = env({ version: 1, accounts: [] }, new Map([["whatsapp", "pi-whatsapp"]]));
  const u = ui(["WhatsApp", undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(u.shown[0], ["WhatsApp · managed by pi-whatsapp", "Telegram · no account", "Uninstall pi-messaging-bridge…"]);
  assert.match(u.notices[0], /remove pi-whatsapp.*its bridge and login are kept/);
  assert.equal(u.shown.length, 2, "no account menu opened");
});

test("uninstalling disconnects every account with one data choice, deletes the settings and names the last step", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"] }, { provider: "whatsapp", account: "work", permissions: ["read"] }] });
  const cancel = ui(["Uninstall", undefined], [], [false]);
  await messagingMenu(cancel.ctx, e.deps);
  assert.deepEqual(e.calls, [], "declining the plan changes nothing");
  const u = ui(["Uninstall", "Keep local data"], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.calls, ['uninstall whatsapp {"purge":false,"logout":false}', 'uninstall telegram {"purge":false,"logout":false}', "removeConfig"]);
  assert.deepEqual(e.config().accounts, []);
  assert.match(u.notices.at(-1)!, /removed\.\nData kept\.\nLast step: .*pi remove npm:pi-messaging-bridge/);
  assert.equal(u.shown.length, 2, "the menu closes after uninstalling");
});

test("deleting the data needs a second choice; Cancel or Escape there changes nothing", async () => {
  const one = { version: 1 as const, accounts: [{ provider: "whatsapp" as const, account: "default", permissions: ["read" as const] }] };
  for (const answer of ["Cancel", undefined]) {
    const declined = env(one);
    await messagingMenu(ui(["Uninstall", "Delete local data", answer, undefined], [], [true]).ctx, declined.deps);
    assert.deepEqual(declined.calls, [], `answer ${answer}`);
  }
  const purge = env(one);
  await messagingMenu(ui(["Uninstall", "Delete local data", "Delete the local data"], [], [true]).ctx, purge.deps);
  assert.deepEqual(purge.calls, ['uninstall whatsapp {"purge":true,"logout":false}', 'uninstall telegram {"purge":true,"logout":false}', "removeConfig"]);
});

test("a provider that fails stops the uninstall before the next provider and keeps the settings", async () => {
  const failing = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", permissions: ["read"] }, { provider: "telegram", account: "default", permissions: ["read"] }] }, new Map(), true);
  const u = ui(["Uninstall", "Keep local data", undefined], [], [true, false]);
  await messagingMenu(u.ctx, failing.deps);
  assert.deepEqual(failing.calls, ['uninstall whatsapp {"purge":false,"logout":false}'], "Telegram is not touched");
  assert.equal(failing.config().accounts.length, 2);
  assert.match(u.notices.at(-1)!, /could not be stopped.*\nUninstalling stopped there/s);
});

test("accounts another Pi session added while the user was choosing stop the uninstall", async () => {
  const e = env({ version: 1, accounts: [] });
  let reads = 0;
  e.onReload(() => {
    // 1 = menu open, 2 = Uninstall start, 3 = after choices: the third read finds a newly added account.
    if (++reads === 3) void e.deps.save({ version: 1, accounts: [{ provider: "whatsapp", account: "work", permissions: ["read"] }] });
  });
  const u = ui(["Uninstall", undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.calls, []);
  assert.match(u.notices.at(-1)!, /accounts changed while you were choosing/);
});

test("opening /messaging reloads config from disk so edits see changes from another session", async () => {
  const e = env({ version: 1, accounts: [] });
  let reloads = 0;
  e.onReload(() => {
    reloads++;
    void e.deps.save({ version: 1, accounts: [{ provider: "whatsapp", account: "work", permissions: ["read"] }] });
  });
  const u = ui([undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.equal(reloads, 1);
  assert.equal(u.shown[0][0], "WhatsApp · 1 account");
});

test("a settings file that cannot be deleted still shows what was kept", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"] }] });
  e.deps.removeConfig = async () => {
    throw new Error("EACCES");
  };
  const u = ui(["Uninstall", "Keep local data", undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.match(u.notices.at(-1)!, /^Data kept\.\nThe accounts and bridges were removed, but the uninstall did not finish \(EACCES\)/);
});

test("uninstalling only Asana workspaces asks nothing about local data and names their logout", async () => {
  const e = env({ version: 1, accounts: [{ provider: "asana", account: "default", permissions: ["read"] }, { provider: "asana", account: "work", permissions: ["read"] }] });
  // "work" is blocked by another server of that name: signing it out would sign out that server.
  e.deps.bridges = [...e.deps.bridges, { ...e.bridge("asana"), usable: (account: string) => account !== "work" }];
  const u = ui(["Uninstall", undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.match(u.asked[0], /Disconnect Asana "default", Asana "work"\.\n.*cancel and run \/mcp logout asana first/s);
  assert.doesNotMatch(u.asked[0], /asana-work/);
  assert.doesNotMatch(u.asked[0], /Stop each WhatsApp/);
  assert.equal(u.shown.length, 1, "no data choice");
  assert.ok(e.calls.includes('uninstall asana {"purge":false,"logout":false}'));
  assert.ok(e.calls.includes("removeConfig"));
});

test("uninstalling direct Gmail and Slack accounts does not tell the user to run /mcp logout", async () => {
  const e = env({ version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"] }, { provider: "slack", account: "work", permissions: ["read"] }] });
  e.deps.bridges = [...e.deps.bridges, e.bridge("gmail"), e.bridge("slack")];
  const u = ui(["Uninstall", undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.match(u.asked[0], /Disconnect Gmail "default", Slack "work"\./);
  assert.doesNotMatch(u.asked[0], /\/mcp logout/);
  assert.doesNotMatch(u.asked[0], /Stop each WhatsApp/);
  assert.equal(u.shown.length, 1, "no data choice");
  assert.ok(e.calls.includes('uninstall gmail {"purge":false,"logout":false}'));
  assert.ok(e.calls.includes('uninstall slack {"purge":false,"logout":false}'));
  assert.ok(e.calls.includes("removeConfig"));
});

test("an unreadable settings file stops the uninstall before anything is removed", async () => {
  const e = env({ version: 1, accounts: [] }, new Map(), false, "/x/pi-messaging-bridge.json is not a valid pi-messaging-bridge config (bad)");
  const u = ui(["Uninstall", undefined], [], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.calls, []);
  assert.match(u.notices.at(-1)!, /not a valid .*Do not delete it now: uninstalling needs it to find your accounts\. Restore or fix it/);
  assert.doesNotMatch(u.notices.at(-1)!, /fix or delete/i);
});

test("needs the interactive terminal", async () => {
  const notices: string[] = [];
  await messagingMenu({ mode: "print", hasUI: false, ui: { notify: (m: string) => notices.push(m) } } as never, env({ version: 1, accounts: [] }).deps);
  assert.match(notices[0], /interactive terminal/);
});

test("in-session notifications toggle appears for WhatsApp, Telegram and Gmail with confirmation, not Asana", async () => {
  const waStatus = { provider: "whatsapp" as const, account: "default", server: "whatsapp", available: true, permissions: ["read" as const], capabilities: [] };
  const on = ui(["[ ] In-session notifications", "Save"], [], [true]);
  const enabled = await editAccount(on.ctx, waStatus, { provider: "whatsapp", account: "default", permissions: ["read"] });
  assert.equal(enabled?.notifications, true);
  assert.match(on.asked[0], /Enable in-session notifications\?/);
  const off = ui(["[x] In-session notifications", "Save"]);
  const disabled = await editAccount(off.ctx, waStatus, enabled);
  assert.equal(disabled?.notifications, undefined);

  const gmailStatus = { provider: "gmail" as const, account: "default", server: "gmail", available: true, permissions: ["read" as const], capabilities: [] };
  const gmOn = ui(["[ ] In-session notifications", "Save"], [], [true]);
  const gmEnabled = await editAccount(gmOn.ctx, gmailStatus, { provider: "gmail", account: "default", permissions: ["read"] });
  assert.equal(gmEnabled?.notifications, true);
  assert.match(gmOn.asked[0], /polled every 5 minutes/);

  const asanaStatus = { provider: "asana" as const, account: "default", server: "asana", available: true, permissions: ["read" as const], capabilities: [] };
  const as = ui(["Cancel"]);
  await editAccount(as.ctx, asanaStatus, { provider: "asana", account: "default", permissions: ["read"] });
  assert.ok(!as.shown[0].some((o) => o.includes("In-session notifications")), "not offered for Asana");
});

const tgStatus = { provider: "telegram" as const, account: "default", server: "telegram", available: true, permissions: ["read" as const], capabilities: [] };
const RECENT = [
  { id: "100", name: "Ada", kind: "contact" as const },
  { id: "-200", name: "RIP Club", kind: "group" as const },
  { id: "-300", name: "Offers\n\u001b[31mfake", kind: "channel" as const },
];

test("Notify only from is a separate picker that never limits reads, offered only for WhatsApp/Telegram", async () => {
  const pick = ui(["Notify only from", "[ ] RIP Club", "Done", "Save"]);
  const entry = await editAccount(pick.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"], notifications: true }, async () => RECENT);
  assert.deepEqual(entry?.notifyFrom, ["-200"]);
  assert.equal(entry?.readFrom, undefined, "reads stay unlimited");
  assert.ok(pick.shown[0].includes("Notify only from: all readable chats"));
  // Back to all chats.
  const all = ui(["Notify only from", "All chats", "Save"]);
  assert.equal((await editAccount(all.ctx, tgStatus, entry, async () => RECENT))?.notifyFrom, undefined);
  // With Read only from set, the picker asks the bridge only about readable chats, and offers only those.
  const asked: (readonly string[] | undefined)[] = [];
  const limited = ui(["Notify only from", "Add a chat by ID", "Cancel", "Cancel"], ["-200"]);
  await editAccount(limited.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"], readFrom: ["100"] }, async (ids) => (asked.push(ids), RECENT));
  assert.deepEqual(asked, [["100"]]);
  assert.ok(limited.shown[1].some((o) => o.includes("Ada")));
  assert.ok(!limited.shown[1].some((o) => o.includes("RIP Club")), "an unreadable chat is not offered");
  assert.match(limited.notices[0], /outside Read only from/, "nor can it be added by hand");
  // Done never widens a filter that allows no chat.
  const none = ui(["Read only from", "Done", "Notify only from", "Done", "Save"]);
  const kept = await editAccount(none.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"], readFrom: [], notifyFrom: [] }, async () => RECENT);
  assert.deepEqual([kept?.readFrom, kept?.notifyFrom], [[], []]);
  assert.match(none.titles[1], /none chosen = no chats/);
  // Emptying a selection made in this picker also allows no chat; leaving it untouched keeps all chats.
  const emptied = ui(["Notify only from", "[ ] Ada", "[x] Ada", "Done", "Read only from", "[ ] Ada", "[x] Ada", "Done", "Save"]);
  const closed = await editAccount(emptied.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"] }, async () => RECENT);
  assert.deepEqual([closed?.readFrom, closed?.notifyFrom], [[], []]);
  assert.match(emptied.titles[3], /none chosen = no chats/);
  assert.ok(emptied.shown.at(-1)!.includes("Read only from: no conversations"));
  assert.ok(emptied.shown.at(-1)!.includes("Notify only from: no chats"));
  const untouched = ui(["Read only from", "Done", "Save"]);
  assert.equal((await editAccount(untouched.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"] }, async () => RECENT))?.readFrom, undefined);
  // Every readable chat is offered, named when the bridge could name it, also when it could not answer.
  const scoped = ui(["Notify only from", "Cancel", "Notify only from", "Cancel", "Cancel"]);
  let fail = false;
  await editAccount(scoped.ctx, tgStatus, { provider: "telegram", account: "default", permissions: ["read"], readFrom: ["100", "user:7", "user:8"] }, async () => {
    if (fail) throw new Error("down");
    fail = true;
    return [RECENT[0]];
  });
  assert.deepEqual(scoped.shown[1].filter((o) => o.startsWith("[ ]")), ["[ ] Ada · contact · 100", "[ ] user:7 · user:7", "[ ] user:8 · user:8"]);
  assert.equal(scoped.shown[3].filter((o) => o.startsWith("[ ]")).length, 3, "offered by ID when the bridge is down");
  const gmailStatus = { provider: "gmail" as const, account: "default", server: "gmail", available: true, permissions: ["read" as const], capabilities: [] };
  const gm = ui(["Notify only from", "Save"], ["t1, t2"]);
  const gmEntry = await editAccount(gm.ctx, gmailStatus, { provider: "gmail", account: "default", permissions: ["read"] });
  assert.deepEqual(gmEntry?.notifyFrom, ["t1", "t2"]);

  const asanaStatus = { provider: "asana" as const, account: "default", server: "asana", available: true, permissions: ["read" as const], capabilities: [] };
  const as = ui(["Cancel"]);
  await editAccount(as.ctx, asanaStatus, { provider: "asana", account: "default", permissions: ["read"] }, async () => RECENT);
  assert.ok(!as.shown[0].some((o) => o.startsWith("Notify only from")));
});

test("the chat picker toggles, searches, adds by ID or WhatsApp phone number, escapes names and can cancel", async () => {
  const flow = ui(["[ ] Ada", "Search by name", "[ ] RIP Club", "[x] Ada", "Add a chat by ID", "Done"], ["rip", "-999"]);
  const chosen = await pickChats(flow.ctx, "Notify only from", "telegram", undefined, async () => RECENT);
  assert.deepEqual(chosen, ["-200", "-999"]);
  assert.ok(flow.shown[0].some((o) => o.includes("Offers ⟨U+001B⟩[31mfake · channel · -300")), "a name is one escaped line");
  assert.ok(!flow.shown[2].some((o) => o.includes("Offers")), "search filters by name");
  assert.ok(flow.shown[2].some((o) => o.startsWith("[x] Ada")), "a chosen chat stays visible during a search");
  const phone = ui(["Add a WhatsApp contact", "Add a WhatsApp contact", "Add a WhatsApp contact", "Done"], ["+39 333 123-4567", "+1 23456", "12345"]);
  assert.deepEqual(await pickChats(phone.ctx, "x", "whatsapp", undefined, async () => []), ["393331234567@s.whatsapp.net", "123456@s.whatsapp.net"]);
  assert.match(phone.notices[0], /Not a phone number/, "five digits are too few");
  // IDs sharing a long prefix keep distinct rows.
  const long = "x".repeat(100);
  const rows = ui(["Cancel"]);
  await pickChats(rows.ctx, "x", "telegram", [`${long}1`, `${long}2`], async () => []);
  assert.equal(rows.shown[0].filter((o) => o.startsWith("[x]")).length, 2);
  // Escaping is not one-to-one: colliding labels still give one row per ID.
  const collide = ui(["[x] a b (#2)", "Done"]);
  assert.deepEqual(await pickChats(collide.ctx, "x", "telegram", ["a\nb", "a b"], async () => []), ["a\nb"]);
  const tg = ui(["Cancel"]);
  await pickChats(tg.ctx, "x", "telegram", undefined, async () => []);
  assert.ok(!tg.shown[0].some((o) => o.startsWith("Add a WhatsApp")), "phone numbers are WhatsApp only");
  const cancel = ui(["Cancel"]);
  assert.equal(typeof (await pickChats(cancel.ctx, "x", "telegram", ["1"], async () => RECENT)), "symbol");
  // A chosen chat the bridge did not list stays visible by ID; a bridge that cannot list says so.
  const offline = ui(["[x] 42", "Done"]);
  assert.deepEqual(await pickChats(offline.ctx, "x", "telegram", ["42"], async () => Promise.reject(new Error("down"))), [], "an emptied filter allows no chat");
  assert.match(offline.titles[0], /could not be listed/);
});

test("the chat picker keeps the cursor position when toggling in a long TUI list", async () => {
  const chats = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), name: `Chat ${i + 1}`, kind: "contact" as const }));
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const steps: ((c: { render(w: number): string[]; handleInput?(d: string): void }) => void)[] = [
    // Step 1: scroll down to Chat 12 (5 actions + 11 chats = 16 downs) and toggle it on.
    (c) => {
      for (let i = 0; i < 16; i++) c.handleInput!("\x1b[B");
      c.handleInput!("\r");
    },
    // Step 2: should reopen right on [x] Chat 12 (not at the top); move down 1 to Chat 13 and toggle it on.
    (c) => {
      const rendered = c.render(100).join("\n");
      assert.match(rendered, /→ \[x\] Chat 12 · contact · 12/);
      c.handleInput!("\x1b[B");
      c.handleInput!("\r");
    },
    // Step 3: should reopen right on [x] Chat 13; press Esc to cancel or jump to Done (17 ups -> Done).
    (c) => {
      const rendered = c.render(100).join("\n");
      assert.match(rendered, /→ \[x\] Chat 13 · contact · 13/);
      for (let i = 0; i < 17; i++) c.handleInput!("\x1b[A");
      c.handleInput!("\r");
    },
  ];
  let step = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      select: async () => {
        throw new Error("should use custom selector in TUI");
      },
      input: async () => "",
      confirm: async () => true,
      notify: () => {},
      custom: async (factory: (tui: { requestRender(): void }, theme: unknown, keys: unknown, done: (v: unknown) => void) => { render(w: number): string[]; handleInput?(d: string): void }) =>
        new Promise((resolve) => {
          const component = factory({ requestRender() {} }, theme, {}, resolve);
          steps[step++]!(component);
        }),
    },
  } as never;
  const picked = await pickChats(ctx, "Notify only from", "telegram", undefined, async () => chats);
  assert.deepEqual(picked, ["12", "13"]);
});

test("the TUI chat picker distinguishes long names, wraps titles for mouse clicks, supports j/k, clips width 1 and reports blocked status", async () => {
  const longName = "A".repeat(60);
  const chats = [
    { id: "user:111111", name: longName, kind: "contact" as const },
    { id: "user:222222", name: longName, kind: "contact" as const },
  ];
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const customOpts: unknown[] = [];
  type Comp = { render(w: number): string[]; handleInput?(d: string): void; handleMouse?(e: { type: string; button?: string; y: number; x: number }): unknown };
  const steps: ((c: Comp) => void)[] = [
    (c) => {
      // Width 1 must never emit a line wider than 1 column.
      for (const line of c.render(1)) assert.ok(visibleWidth(line) <= 1, `overwide at width 1: ${JSON.stringify(line)}`);
      // Long title with a newline wraps cleanly and keeps the empty-state meaning visible.
      const at80 = c.render(80);
      const joined = at80.join("\n");
      assert.match(joined, /none chosen = all chats/);
      // Navigate with j to the two 60-char contacts (5 actions -> first contact at index 5) and verify both IDs are distinguishable on screen.
      for (let i = 0; i < 5; i++) c.handleInput!("j");
      assert.match(c.render(80).join("\n"), /user:111111/);
      c.handleInput!("j");
      assert.match(c.render(80).join("\n"), /user:222222/);
      c.handleInput!("k");
      assert.match(c.render(80).join("\n"), /user:111111/);
      // Select user:111111.
      c.handleInput!("\r");
    },
    (c) => {
      // Click the first option ("Done") using its actual rendered row after the wrapped multi-line title.
      const lines = c.render(50);
      const doneRow = lines.findIndex((l) => l.includes("Done"));
      assert.ok(doneRow > 3, "long title wrapped to multiple lines");
      c.handleMouse!({ type: "press", button: "left", x: 2, y: doneRow });
      c.handleMouse!({ type: "click", button: "left", x: 2, y: doneRow });
    },
  ];
  let step = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      select: async () => {
        throw new Error("should use custom selector in TUI");
      },
      input: async () => "",
      confirm: async () => true,
      notify: () => {},
      custom: async (factory: (tui: { requestRender(): void }, theme: unknown, keys: unknown, done: (v: unknown) => void) => Comp, opts?: unknown) => {
        customOpts.push(opts);
        return new Promise((resolve) => {
          const component = factory({ requestRender() {} }, theme, {}, resolve);
          steps[step++]!(component);
        });
      },
    },
  } as never;
  const kb = getKeybindings();
  const prevBindings = kb.getUserBindings();
  kb.setUserBindings({ ...prevBindings, "tui.select.down": "j", "tui.select.up": "k" });
  let picked: unknown;
  try {
    picked = await pickChats(ctx, "Read only from (Very Long Account\nName Label)", "telegram", undefined, async () => chats);
  } finally {
    kb.setUserBindings(prevBindings);
  }
  assert.deepEqual(picked, ["user:111111"]);
  assert.deepEqual(customOpts[0], { blocked: { kind: "question", message: "Choose chats in /messaging" } });
});
