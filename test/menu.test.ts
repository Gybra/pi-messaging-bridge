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
  const notices: string[] = [];
  return {
    shown,
    notices,
    ctx: {
      mode: "tui",
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => {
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
    connect: async (_ctx, account) => {
      calls.push(`connect ${account}`);
      current = { ...current, accounts: [...current.accounts, { provider: "whatsapp", account, permissions: ["read"], sendTo: [] }] };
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

test("connects a first account named default, with an optional label", async () => {
  const e = env({ version: 1, accounts: [] });
  const u = ui(["WhatsApp", "+ Connect", undefined, undefined], ["default", "Personal phone"]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(u.shown[0], ["WhatsApp · no account"]);
  assert.deepEqual(e.calls, ["connect default"]);
  assert.equal(e.config().accounts[0].label, "Personal phone");
});

test("refuses invalid or duplicate account names before touching the bridge", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"], sendTo: [] }] });
  for (const name of ["Work Phone", "a--b", "default"]) {
    const u = ui(["WhatsApp", "+ Connect", undefined, undefined], [name]);
    await messagingMenu(u.ctx, e.deps);
    assert.match(u.notices.join("\n"), /not a valid account name|already exists/, name);
  }
  assert.deepEqual(e.calls, []);
});

test("an account offers status, permissions, pairing and disconnect", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", label: "Work", permissions: ["read"], sendTo: [] }] });
  const u = ui(["WhatsApp", "work (Work)", "Status", "Allow this Pi session", "Disconnect", undefined, undefined]);
  await messagingMenu(u.ctx, e.deps);
  assert.match(u.notices[0], /status of work/);
  assert.deepEqual(e.calls, ["pair work", "disconnect work"]);
  assert.deepEqual(e.config().accounts, []);
});

test("permissions are edited per account and sending needs a confirmation", async () => {
  const e = env({ version: 1, accounts: [{ provider: "whatsapp", account: "work", permissions: ["read"], sendTo: [] }] });
  const u = ui(["WhatsApp", "work", "Permissions", "[ ] Send", "Send allowlist", "Save", "← Back", undefined, undefined], ["123, 456"], [true]);
  await messagingMenu(u.ctx, e.deps);
  assert.deepEqual(e.config().accounts[0].permissions, ["read", "send"]);
  assert.deepEqual(e.config().accounts[0].sendTo, ["123", "456"]);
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
