import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  accountSettings,
  commitAccountRemoval,
  commitBridgeRemovalIfUnused,
  configPath,
  EMPTY_CONFIG,
  isAccountName,
  loadConfig,
  loadConfigSnapshot,
  notificationScope,
  READ_ONLY,
  removeConfigFile,
  runWithConfigSnapshot,
  saveConfig,
  withAccount,
  withBridge,
  withInstanceLock,
  withoutAccount,
} from "../src/config.ts";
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

test("notifications option is valid for WhatsApp/Telegram and saveConfig serializes overlapping CAS writers", async () => {
  const path = configPath(dir());
  const first = await loadConfigSnapshot(path);
  assert.equal(first.raw, null);
  const cfg: Config = { version: 1, accounts: [{ provider: "whatsapp", account: "default", permissions: ["read"], notifications: true }] };
  await saveConfig(path, cfg, { expectedRaw: first.raw });
  const snapA = await loadConfigSnapshot(path);
  const snapB = await loadConfigSnapshot(path);
  assert.deepEqual(snapA.config, cfg);

  // Two overlapping concurrent writers with the same snapshot: exactly one wins, the other sees a conflict.
  const writerA = withAccount(snapA.config, { provider: "telegram", account: "default", permissions: ["read"], notifications: true });
  const writerB = withAccount(snapB.config, { provider: "gmail", account: "work", permissions: ["read"] });
  const results = await Promise.allSettled([
    saveConfig(path, writerA, { expectedRaw: snapA.raw }),
    saveConfig(path, writerB, { expectedRaw: snapB.raw }),
  ]);
  const wins = results.filter((r) => r.status === "fulfilled");
  const conflicts = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(wins.length, 1, "only one overlapping concurrent writer may commit");
  assert.equal(conflicts.length, 1, "the losing writer must get a conflict");
  assert.match(String(conflicts[0].reason), /changed by another session/);
  assert.equal((await loadConfig(path)).accounts.length, 2, "winner's write is preserved");

  // beforeCommit does not run when the snapshot is stale.
  let sideEffect = false;
  await assert.rejects(
    saveConfig(path, cfg, {
      expectedRaw: snapA.raw,
      beforeCommit: async () => {
        sideEffect = true;
      },
    }),
    /changed by another session/,
  );
  assert.equal(sideEffect, false, "beforeCommit must not run on stale snapshot");

  // removeConfigFile and runWithConfigSnapshot enforce the same snapshot lock.
  await assert.rejects(removeConfigFile(path, { expectedRaw: snapA.raw }), /changed by another session/);
  let snapshotRan = false;
  await assert.rejects(
    runWithConfigSnapshot(path, snapA.raw, async () => {
      snapshotRan = true;
    }),
    /changed by another session/,
  );
  assert.equal(snapshotRan, false);

  const latest = await loadConfigSnapshot(path);
  await runWithConfigSnapshot(path, latest.raw, async () => {
    snapshotRan = true;
  });
  assert.equal(snapshotRan, true);
  await removeConfigFile(path, { expectedRaw: latest.raw });
  assert.deepEqual(await loadConfig(path), EMPTY_CONFIG);
});

test("config lock fails closed on a paused owner or existing lockfile without breaking it", async () => {
  const path = configPath(dir());
  await saveConfig(path, valid);
  const snap = await loadConfigSnapshot(path);

  // Paused owner holds lock inside beforeCommit longer than contender's lockTimeoutMs:
  // contender must fail closed without breaking owner's lock, then owner commits cleanly.
  let enteredLock!: () => void;
  const lockHeld = new Promise<void>((r) => (enteredLock = r));
  let releaseOwner!: () => void;
  const ownerDone = saveConfig(path, withAccount(snap.config, { provider: "telegram", account: "owner", permissions: ["read"] }), {
    expectedRaw: snap.raw,
    beforeCommit: async () => {
      enteredLock();
      await new Promise<void>((r) => (releaseOwner = r));
    },
  });
  await lockHeld;
  await assert.rejects(
    saveConfig(path, withAccount(snap.config, { provider: "gmail", account: "contender", permissions: ["read"] }), {
      expectedRaw: snap.raw,
      lockTimeoutMs: 60,
    }),
    /locked by another session/,
  );
  releaseOwner();
  await ownerDone;
  const afterOwner = await loadConfig(path);
  assert.ok(afterOwner.accounts.some((a) => a.provider === "telegram" && a.account === "owner"));
  assert.ok(!afterOwner.accounts.some((a) => a.provider === "gmail" && a.account === "contender"));

  // Existing abandoned lockfile: two concurrent contenders both fail closed cleanly within timeout.
  writeFileSync(`${path}.lock`, "999999:abandoned\n", { mode: 0o600 });
  const latest = await loadConfigSnapshot(path);
  const [r1, r2] = await Promise.allSettled([
    saveConfig(path, valid, { expectedRaw: latest.raw, lockTimeoutMs: 60 }),
    saveConfig(path, valid, { expectedRaw: latest.raw, lockTimeoutMs: 60 }),
  ]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.match(String(r1.reason), /locked by another session/);
  assert.match(String(r2.reason), /locked by another session/);
});

test("withInstanceLock blocks same-name races and commitBridgeRemovalIfUnused respects active locks and concurrent accounts", async () => {
  const path = configPath(dir());
  await saveConfig(path, {
    version: 1,
    accounts: [{ provider: "telegram", account: "work", permissions: ["read"] }],
    bridges: { telegram: "/opt/tg-mcp" },
  });

  // Hold instance lock for telegram/work: competing same-name operation fails closed.
  let releaseWork!: () => void;
  let acquiredWork!: () => void;
  const workReady = new Promise<void>((r) => (acquiredWork = r));
  const workHeld = withInstanceLock(path, "telegram", "work", async () => {
    acquiredWork();
    await new Promise<void>((r) => (releaseWork = r));
  });
  await workReady;
  await assert.rejects(
    withInstanceLock(path, "telegram", "work", async () => {}, { lockTimeoutMs: 50 }),
    /locked by another session/,
  );

  // While another session holds telegram/personal instance lock (mid-connect), commitBridgeRemovalIfUnused keeps the bridge!
  let releasePersonal!: () => void;
  let acquiredPersonal!: () => void;
  const personalReady = new Promise<void>((r) => (acquiredPersonal = r));
  const personalHeld = withInstanceLock(path, "telegram", "personal", async () => {
    acquiredPersonal();
    await new Promise<void>((r) => (releasePersonal = r));
  });
  await personalReady;

  // Another session adds an unrelated Gmail account before work commits removal: Gmail stays intact!
  const beforeRemoval = await loadConfigSnapshot(path);
  await saveConfig(path, withAccount(beforeRemoval.config, { provider: "gmail", account: "default", permissions: ["read"] }), { expectedRaw: beforeRemoval.raw });
  const removed = await commitAccountRemoval(path, "telegram", "work");
  assert.deepEqual(removed.config.accounts.map((a) => `${a.provider}/${a.account}`), ["gmail/default"]);

  let deleted = false;
  const skipped = await commitBridgeRemovalIfUnused(path, "telegram", async () => { deleted = true; }, { excludeAccount: "work" });
  assert.equal(skipped.deleted, false, "bridge kept while telegram/personal lock is active");
  assert.equal(deleted, false);
  assert.equal(skipped.config.bridges?.telegram, "/opt/tg-mcp");

  releasePersonal();
  await personalHeld;

  // A connector arriving AFTER commitBridgeRemovalIfUnused starts deleting must serialize behind the config lock
  // and cannot slip in between hasOtherInstanceLocks and deleteBridge!
  let connectorEntered = false;
  let deleteStarted!: () => void;
  let releaseDelete!: () => void;
  const deleteInProgress = new Promise<void>((r) => (deleteStarted = r));
  const removal = commitBridgeRemovalIfUnused(
    path,
    "telegram",
    async () => {
      deleteStarted();
      await new Promise<void>((r) => (releaseDelete = r));
      deleted = true;
    },
    { excludeAccount: "work" },
  );
  await deleteInProgress;
  const lateConnector = withInstanceLock(path, "telegram", "late", async () => {
    connectorEntered = true;
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(connectorEntered, false, "new connector cannot enter while bridge deletion holds config lock");
  releaseDelete();
  const done = await removal;
  assert.equal(done.deleted, true, "bridge deleted once no telegram accounts or locks remain");
  assert.equal(deleted, true);
  assert.equal(done.config.bridges?.telegram, undefined);
  await lateConnector;
  assert.equal(connectorEntered, true, "late connector proceeds cleanly after bridge deletion commits");

  releaseWork();
  await workHeld;
});

test("withInstanceLock serializes two Pi profiles (distinct agent dirs) on one physical bridge instance", async () => {
  const profileA = configPath(mkdtempSync(join(tmpdir(), "pmb-profile-a-")));
  const profileB = configPath(mkdtempSync(join(tmpdir(), "pmb-profile-b-")));
  const physical = join(mkdtempSync(join(tmpdir(), "pmb-shared-instance-")), "tg-mcp-work.pi-messaging-bridge.lock");
  const events: string[] = [];
  let releaseA!: () => void;
  let aEntered!: () => void;
  const aInside = new Promise<void>((r) => (aEntered = r));
  const a = withInstanceLock(
    profileA,
    "telegram",
    "work",
    async () => {
      events.push("A start");
      aEntered();
      await new Promise<void>((r) => (releaseA = r));
      events.push("A end");
    },
    { physicalLockPath: physical },
  );
  await aInside;
  const b = withInstanceLock(profileB, "telegram", "work", async () => void events.push("B"), { physicalLockPath: physical });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(events, ["A start"], "profile B waits while profile A tears down the same instance");
  releaseA();
  await Promise.all([a, b]);
  assert.deepEqual(events, ["A start", "A end", "B"]);
  await assert.rejects(
    withInstanceLock(
      profileA,
      "telegram",
      "work",
      () => withInstanceLock(profileB, "telegram", "work", async () => {}, { physicalLockPath: physical, lockTimeoutMs: 50 }),
      { physicalLockPath: physical },
    ),
    /locked by another session/,
  );
});

test("notifyFrom is a list of conversation IDs for WhatsApp, Telegram and Gmail accounts only", async () => {
  const path = configPath(dir());
  const cfg: Config = {
    version: 1,
    accounts: [
      { provider: "telegram", account: "default", permissions: ["read"], notifications: true, notifyFrom: ["-200", "100"] },
      { provider: "whatsapp", account: "default", permissions: ["read"], notifyFrom: ["120363@g.us"] },
      { provider: "gmail", account: "default", permissions: ["read"], notifications: true, notifyFrom: ["1a25b4aef756dcf2"] },
    ],
  };
  await saveConfig(path, cfg);
  assert.deepEqual(await loadConfig(path), cfg);
  for (const bad of [
    { provider: "asana", account: "default", permissions: ["read"], notifyFrom: ["12345"] },
    { provider: "telegram", account: "default", permissions: ["read"], notifyFrom: "-200" },
    { provider: "telegram", account: "default", permissions: ["read"], notifyFrom: [""] },
  ]) {
    writeFileSync(path, JSON.stringify({ version: 1, accounts: [bad] }));
    await assert.rejects(loadConfig(path), /not a valid/, JSON.stringify(bad));
  }
  // Notifications never come from a chat the model may not read.
  assert.equal(notificationScope({}), undefined);
  assert.deepEqual(notificationScope({ readFrom: ["a", "b"] }), ["a", "b"]);
  assert.deepEqual(notificationScope({ notifyFrom: ["b", "c"] }), ["b", "c"]);
  assert.deepEqual(notificationScope({ readFrom: ["a", "b"], notifyFrom: ["b", "c"] }), ["b"]);
  assert.deepEqual(notificationScope({ readFrom: ["a"], notifyFrom: ["c"] }), []);
});
