import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountSettings, configPath, EMPTY_CONFIG, loadConfig, READ_ONLY, saveConfig, withAccount } from "../src/config.ts";
import type { Config } from "../src/types/config.ts";

const dir = () => mkdtempSync(join(tmpdir(), "pmb-config-"));
const valid: Config = { version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read", "send"], sendTo: ["12025550123"] }] };

test("a missing file means read-only everywhere", async () => {
  assert.deepEqual(await loadConfig(configPath(dir())), EMPTY_CONFIG);
  assert.deepEqual(accountSettings(EMPTY_CONFIG, "gmail", "work"), READ_ONLY);
});

test("saves privately and loads back", { skip: process.platform === "win32" }, async () => {
  const path = configPath(dir());
  await saveConfig(path, valid);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await loadConfig(path), valid);
  assert.deepEqual(accountSettings(valid, "whatsapp", "default").sendTo, ["12025550123"]);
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
    { version: 1, accounts: [{ ...account, sendTo: [""] }] },
    { version: 1, accounts: [account, account] },
  ];
  for (const value of bad) {
    const path = join(dir(), "pi-messaging-bridge.json");
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
    await assert.rejects(loadConfig(path), /not a valid pi-messaging-bridge config/, JSON.stringify(value));
  }
  await assert.rejects(saveConfig(join(dir(), "x.json"), { version: 1, accounts: [{ ...account, permissions: ["delete" as never] }] }), /invalid config/);
});

test("withAccount replaces only the matching entry", () => {
  const next = withAccount(valid, { provider: "whatsapp", account: "default", permissions: ["read"], sendTo: [] });
  assert.deepEqual(next.accounts, [{ provider: "whatsapp", account: "default", permissions: ["read"], sendTo: [] }]);
  assert.equal(withAccount(valid, { provider: "gmail", account: "work", permissions: ["read"], sendTo: [] }).accounts.length, 2);
  assert.equal(valid.accounts[0].permissions.length, 2, "original untouched");
});
