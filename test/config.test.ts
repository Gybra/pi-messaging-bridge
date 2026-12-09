import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountSettings, configPath, EMPTY_CONFIG, isAccountName, loadConfig, loadConfigSnapshot, READ_ONLY, saveConfig, withAccount, withBridge, withoutAccount } from "../src/config.ts";
import type { Config } from "../src/types/config.ts";

const dir = () => mkdtempSync(join(tmpdir(), "pmb-config-"));
const valid: Config = { version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read", "send"] }] };

test("an older config's send allowlist is dropped on load", async () => {
  const path = configPath(dir());
  writeFileSync(path, JSON.stringify({ version: 1, accounts: [{ ...valid.accounts[0], sendTo: ["12025550123"] }] }));
  assert.deepEqual(await loadConfig(path), valid);
});

test("a missing file means read-only everywhere", async () => {
  assert.deepEqual(await loadConfig(configPath(dir())), EMPTY_CONFIG);
  assert.deepEqual(accountSettings(EMPTY_CONFIG, "gmail", "work"), READ_ONLY);
});

test("saves privately and loads back", { skip: process.platform === "win32" }, async () => {
  const path = configPath(dir());
  await saveConfig(path, valid);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await loadConfig(path), valid);
  assert.deepEqual(accountSettings(valid, "whatsapp", "default").permissions, ["read", "send"]);
});

test("rejects anything unexpected", async () => {
  const account = valid.accounts[0];
  const bad = [
    "not json",
    { version: 2, accounts: [] },
    { version: 1, accounts: [], extra: true },
    { version: 1, accounts: [{ ...account, provider: "signal" }] },
    { version: 1, accounts: [{ ...account, account: "Has Spaces" }] },
    { version: 1, accounts: [{ ...account, permissions: ["read", "read"] }] },
    { version: 1, accounts: [{ ...account, permissions: ["delete"] }] },
    { version: 1, accounts: [{ ...account, token: "x" }] },
    { version: 1, accounts: [{ ...account, readFrom: [""] }] },
    { version: 1, accounts: [account, account] },
    { version: 1, accounts: [{ ...account, account: "a--b" }] },
    { version: 1, accounts: [{ ...account, account: "work-" }] },
    { version: 1, accounts: [], bridges: { whatsapp: "relative/whatsapp-mcp" } },
    { version: 1, accounts: [], bridges: { signal: "/opt/signal" } },
    { version: 1, accounts: [], bridges: [] },
    { version: 1, accounts: [{ ...account, clientId: "1234567890-abc.apps.googleusercontent.com" }] },
    { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: "GOCSPX-not-an-id" }] },
    { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: "1221313202338413" }] },
    { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: 12 }] },
    { version: 1, accounts: [{ provider: "asana", account: "default", permissions: ["read"], clientId: "1234567890-abc.apps.googleusercontent.com" }] },
    { version: 1, accounts: [{ provider: "asana", account: "default", permissions: ["read"], clientId: "123" }] },
    { version: 1, accounts: [{ provider: "asana", account: "default", permissions: ["read"], clientId: "not-digits" }] },
    { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], notifications: true }] },
    { version: 1, accounts: [{ provider: "asana", account: "default", permissions: ["read"], notifications: true }] },
    { version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"], notifications: "yes" }] },
  ];
  for (const value of bad) {
    const path = join(dir(), "pi-messaging-bridge.json");
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
    await assert.rejects(loadConfig(path), /not a valid pi-messaging-bridge config/, JSON.stringify(value));
  }
  await assert.rejects(saveConfig(join(dir(), "x.json"), { version: 1, accounts: [{ ...account, permissions: ["delete" as never] }] }), /invalid config/);
});

test("Gmail and Asana accounts keep their Client IDs", async () => {
  const path = join(dir(), "pi-messaging-bridge.json");
  const cfg: Config = {
    version: 1,
    accounts: [
      { provider: "gmail", account: "work", permissions: ["read"], clientId: "1234567890-abc123.apps.googleusercontent.com" },
      { provider: "asana", account: "acme", permissions: ["read"], clientId: "1221313202338413" },
    ],
  };
  await saveConfig(path, cfg);
  assert.deepEqual(await loadConfig(path), cfg);
});

test("account names follow the bridges' instance names", () => {
  for (const name of ["default", "work", "acme-2", "a-b-c", "x".repeat(32)]) assert.ok(isAccountName(name), name);
  for (const name of ["", "Work", "a--b", "-a", "a-", "a_b", "../x", "x".repeat(33)]) assert.ok(!isAccountName(name), name);
});

test("bridge paths are saved with the accounts and removed cleanly", { skip: process.platform === "win32" }, async () => {
  const path = configPath(dir());
  const withPath = withBridge(valid, "whatsapp", "/opt/whatsapp mcp/whatsapp-mcp");
  await saveConfig(path, withPath);
  assert.deepEqual((await loadConfig(path)).bridges, { whatsapp: "/opt/whatsapp mcp/whatsapp-mcp" });
  assert.deepEqual(withBridge(withPath, "whatsapp", undefined), valid, "no empty bridges object is left behind");
  assert.deepEqual(withoutAccount(withPath, "whatsapp", "default").accounts, []);
  assert.deepEqual(withoutAccount(withPath, "whatsapp", "default").bridges, withPath.bridges);
});

test("withAccount replaces only the matching entry", () => {
  const next = withAccount(valid, { provider: "whatsapp", account: "default", permissions: ["read"] });
  assert.deepEqual(next.accounts, [{ provider: "whatsapp", account: "default", permissions: ["read"] }]);
  assert.equal(withAccount(valid, { provider: "gmail", account: "work", permissions: ["read"] }).accounts.length, 2);
  assert.equal(valid.accounts[0].permissions.length, 2, "original untouched");
});

test("notifications option is valid for WhatsApp/Telegram and saveConfig rejects concurrent edits (CAS)", async () => {
  const path = configPath(dir());
  const first = await loadConfigSnapshot(path);
  assert.equal(first.raw, null);
  const cfg: Config = { version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"], notifications: true }] };
  await saveConfig(path, cfg, { expectedRaw: first.raw });
  const second = await loadConfigSnapshot(path);
  assert.deepEqual(second.config, cfg);
  // Another session changes the file on disk: saving against the stale snapshot fails without overwriting.
  const other: Config = { version: 1, accounts: [{ provider: "telegram", account: "default", permissions: ["read"], notifications: true }] };
  await saveConfig(path, other, { expectedRaw: second.raw });
  await assert.rejects(saveConfig(path, cfg, { expectedRaw: second.raw }), /changed by another session/);
  assert.deepEqual(await loadConfig(path), other, "other session's write was preserved");
});
