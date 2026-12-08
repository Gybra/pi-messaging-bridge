import assert from "node:assert/strict";
import test from "node:test";
import { messagingMenu } from "../src/menu.ts";
import { createRegistry } from "../src/registry.ts";
import type { BridgeAccounts } from "../src/types/bridges.ts";
import type { Config } from "../src/types/config.ts";
import { fakeProvider } from "./helpers.ts";

/** Scripted UI: each select answers with the first option starting with the queued text; undefined closes the menu. */
function ui(selects: (string | undefined)[], inputs: (string | undefined)[] = [], confirms: boolean[] = []) {
  const shown: string[][] = [];
  const titles: string[] = [];
  const notices: string[] = [];
  return {
    shown,
    titles,
    notices,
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
        confirm: async () => confirms.shift() ?? false,
        notify: (message: string) => notices.push(message),
      },
    } as never,
  };
}

function env(config: Config, managedElsewhere = new Map<string, string>()) {
  let current = config;
  const calls: string[] = [];
  const bridge: BridgeAccounts = {
    provider: "whatsapp",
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
    status: async (account) => `status of ${account}`,
    pair: async (_ctx, account) => void calls.push(`pair ${account}`),
    shutdown: async () => {},
    guard: () => undefined,
  };
  const registry = createRegistry([fakeProvider], { toolNames: () => ["mcp__whatsapp__list_chats"], config: () => current, enabled: (p) => !managedElsewhere.has(p.id) });
  const deps = {
    registry,
    bridges: [bridge],
    managedElsewhere: () => managedElsewhere,
    config: () => current,
    save: async (next: Config) => void (current = next),
  };
  return { deps, calls, config: () => current };
}

test("the first account is default without asking a name; only its label is asked", async () => {
  const e = env({ version: 1, accounts: [] });
  const u = ui(["WhatsApp", "+ Connect", undefined, undefined], ["Personal phone"]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(u.shown[0], ["WhatsApp · no account"]);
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

test("an account offers pairing and disconnect", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", label: "Work", permissions: ["read"] }] });
  const u = ui(["WhatsApp", "work (Work)", "Allow this Pi session", "Disconnect", undefined, undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.calls, ["pair work", "disconnect work"]);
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
  assert.deepEqual(u.shown[0], ["WhatsApp · managed by pi-whatsapp"]);
  assert.match(u.notices[0], /remove pi-whatsapp.*its bridge and login are kept/);
  assert.equal(u.shown.length, 2, "no account menu opened");
});

test("needs the interactive terminal", async () => {
  const notices: string[] = [];
  await messagingMenu({ mode: "print", hasUI: false, ui: { notify: (m: string) => notices.push(m) } } as never, env({ version: 1, accounts: [] }).deps);
  assert.match(notices[0], /interactive terminal/);
});
