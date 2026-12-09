import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTelegramAccounts } from "../src/bridges/telegram/accounts.ts";
import { createSessionSigner } from "../src/bridges/telegram/approval.ts";
import { BridgeError } from "../src/bridges/telegram/bridge-client.ts";
import type { Config } from "../src/types/config.ts";
import { runSaveHooks } from "./helpers.ts";
import type { BridgeClient } from "../src/types/telegram.ts";
import { fakeBridge, STATUS } from "./telegram-fake-bridge.ts";

const posix = { skip: process.platform === "win32" };
const RELEASE = { version: "0.2.0", assets: {} };

/** A tg-mcp stand-in that logs each command line and answers status from a JSON file per account. */
function bridgeWithState(dir: string) {
  const log = join(dir, "calls.log");
  const path = fakeBridge(`
    const fs = require("fs");
    fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
    const named = args[0] === "--instance";
    const account = named ? args[1] : "default";
    const rest = named ? args.slice(2) : args;
    if (rest.join(" ") === "status --json") {
      const file = ${JSON.stringify(dir)} + "/status-" + account + ".json";
      if (!fs.existsSync(file)) { console.error("Error: usage"); process.exit(2); }
      console.log(fs.readFileSync(file, "utf8"));
    }
    process.exit(0);`);
  return {
    path,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    setStatus: (account: string, status: Record<string, unknown>) => writeFileSync(join(dir, `status-${account}.json`), JSON.stringify({ ...STATUS, ...status })),
  };
}

function fakeCtx(answers: { confirm?: boolean[]; select?: string[]; input?: string[] } = {}) {
  const notices: { message: string; level: string }[] = [];
  const asked: string[] = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: mkdtempSync(join(tmpdir(), "pmb-tg-cwd-")),
    ui: {
      notify: (message: string, level: string) => notices.push({ message, level }),
      confirm: async (title: string, message = "") => (asked.push(`${title}\n${message}`), answers.confirm?.shift() ?? false),
      select: async (title: string, options: string[]) => {
        asked.push(title);
        const answer = answers.select?.shift();
        return answer === undefined ? undefined : options.find((o) => o.startsWith(answer));
      },
      input: async (title: string) => (asked.push(title), answers.input?.shift()),
    },
  };
  return { ctx: ctx as never, notices, asked };
}

function setup(config: Config, connect?: () => Promise<BridgeClient>, agentDir = mkdtempSync(join(tmpdir(), "pmb-tg-agent-"))) {
  const dataRoot = mkdtempSync(join(tmpdir(), "pmb-tg-data-"));
  const servers = new Map<string, { args: string[] }>();
  let current = config;
  const connects: string[] = [];
  const accounts = createTelegramAccounts(
    { registerMcpServer: (name: string, c: { args: string[] }) => servers.set(name, c), unregisterMcpServer: (name: string) => servers.delete(name) } as never,
    {
      agentDir,
      dataDir: () => join(dataRoot, "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async (_path, account, dataDir) => {
        connects.push(`${account} ${dataDir}`);
        if (connect) return connect();
        throw new Error("no bridge in this test");
      },
      config: () => current,
      save: async (next, hooks) => {
        await runSaveHooks(hooks, () => {
          current = next;
        });
      },
    },
  );
  return { accounts, servers, agentDir, dataRoot, connects, config: () => current };
}

const account = (name: string) => ({ provider: "telegram" as const, account: name, permissions: ["read" as const] });

test("registers one MCP server per account with the instance arguments", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env = setup({ version: 1, accounts: [account("default"), account("work")], bridges: { telegram: bridge.path } });
  await env.accounts.register(fakeCtx().ctx, ["default", "work"]);
  assert.deepEqual(env.servers.get("telegram")?.args, ["mcp"]);
  assert.deepEqual(env.servers.get("telegram-work")?.args, ["--instance", "work", "mcp"]);
  await env.accounts.register(fakeCtx().ctx, ["default"]);
  assert.ok(!env.servers.has("telegram-work"));
});

test("sends go to the approval of their own account's bridge, and a model's proof is removed", async () => {
  const env = setup({ version: 1, accounts: [account("work")], bridges: { telegram: "/opt/tg-mcp" } }, async () =>
    ({ prepare: async () => { throw new BridgeError("unreachable"); }, cancel: async () => {} }) as unknown as BridgeClient);
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, []);
  assert.equal(await env.accounts.approve({ toolName: "x", input: {} } as never, ctx, "work", "list_chats"), undefined);
  const input: Record<string, unknown> = { recipient: "user:1", message: "hi", approval: { draft_id: "forged" } };
  const result = await env.accounts.approve({ toolName: "mcp__telegram_work__send_message", input } as never, ctx, "work", "send_message");
  assert.equal(result?.block, true);
  assert.equal(input.approval, undefined);
  assert.deepEqual(env.connects, [`work ${join(env.dataRoot, "tg-mcp-work")}`]);
});

test("connecting a configured, logged-in, running account adds it read-only without prompts", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  bridge.setStatus("work", { running: true, configured: true, logged_in: true, api_port: 8200 });
  const env = setup({ version: 1, accounts: [], bridges: { telegram: bridge.path } });
  const { ctx, asked, notices } = fakeCtx();
  await env.accounts.connect(ctx, "work");
  assert.deepEqual(asked, []);
  assert.deepEqual(env.config().accounts, [account("work")]);
  assert.match(notices.at(-1)!.message, /"work" is ready, read-only/);
});

test("an account without API credentials asks for them, and stops without saving anything when declined", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  bridge.setStatus("work", { running: false, configured: false, logged_in: false });
  const env = setup({ version: 1, accounts: [], bridges: { telegram: bridge.path } });
  const { ctx, asked } = fakeCtx({ confirm: [false] });
  await env.accounts.connect(ctx, "work");
  assert.match(asked[0], /Telegram's API terms/);
  assert.deepEqual(env.config().accounts, []);
  assert.ok(!bridge.calls().some((c) => c.includes("set-app")));
});

test("a bridge without --instance serves only the default account, and says so", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env = setup({ version: 1, accounts: [], bridges: { telegram: bridge.path } });
  const { ctx, notices } = fakeCtx();
  await env.accounts.connect(ctx, "work");
  assert.match(notices.at(-1)!.message, /cannot run more than one Telegram account.*--instance/);
});

test("reuses the bridge pi-tg set up, after asking", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  bridge.setStatus("default", { running: true, configured: true, logged_in: true });
  const env = setup({ version: 1, accounts: [] });
  writeFileSync(join(env.agentDir, "pi-tg" + ".json"), JSON.stringify({ bridgePath: bridge.path }));
  const { ctx, asked } = fakeCtx({ confirm: [true] });
  await env.accounts.connect(ctx, "default");
  assert.match(asked[0], /pi-tg set up/);
  assert.equal(env.config().bridges?.telegram, bridge.path);
  assert.ok(!bridge.calls().some((c) => c.includes("login")), "nothing is logged in again");
});

test("disconnecting runs the instance's uninstall with the chosen options; the last account forgets the bridge", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env = setup({ version: 1, accounts: [account("work")], bridges: { telegram: bridge.path } });
  await env.accounts.register(fakeCtx().ctx, ["work"]);
  const cancel = fakeCtx({ confirm: [false] });
  await env.accounts.disconnect(cancel.ctx, "work");
  assert.deepEqual(bridge.calls(), []);
  // Disconnect, log out, do not delete the data.
  const flow = fakeCtx({ confirm: [true, true, false] });
  await env.accounts.disconnect(flow.ctx, "work");
  assert.deepEqual(bridge.calls(), ["--instance work uninstall --logout --yes"]);
  assert.deepEqual(env.config(), { version: 1, accounts: [] });
  assert.ok(!env.servers.has("telegram-work"));
  assert.match(flow.notices.at(-1)!.message, /logged out of that account/);
});

test("uninstalling passes the choices to every account's bridge, then deletes the bridge pi-tg downloaded", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env0 = setup({ version: 1, accounts: [] });
  const legacyDir = join(env0.agentDir, "pi-tg-bridge", "0.1.0");
  mkdirSync(legacyDir, { recursive: true });
  const reused = join(legacyDir, "tg-mcp");
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  writeFileSync(join(env0.agentDir, "pi-tg" + ".json"), JSON.stringify({ bridgePath: reused }));
  const env = setup({ version: 1, accounts: [account("default"), account("work")], bridges: { telegram: reused } }, undefined, env0.agentDir);
  await env.accounts.register(fakeCtx().ctx, ["default", "work"]);
  const { notes: left, complete } = await env.accounts.uninstall(fakeCtx().ctx, { purge: true, logout: true });
  assert.ok(complete);
  assert.deepEqual(bridge.calls(), ["uninstall --logout --purge --yes", "--instance work uninstall --logout --purge --yes"]);
  assert.deepEqual(env.config(), { version: 1, accounts: [] });
  assert.equal(env.servers.size, 0);
  assert.ok(!existsSync(join(env.agentDir, "pi-tg-bridge")));
  assert.ok(!existsSync(join(env.agentDir, "pi-tg" + ".json")));
  assert.deepEqual(left, [], "nothing is left for the user");
});

test("disconnecting the last Telegram account names the downloaded bridge it deletes", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env0 = setup({ version: 1, accounts: [] });
  const legacyDir = join(env0.agentDir, "pi-tg-bridge", "0.1.0");
  mkdirSync(legacyDir, { recursive: true });
  const reused = join(legacyDir, "tg-mcp");
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  const env = setup({ version: 1, accounts: [account("default")], bridges: { telegram: reused } }, undefined, env0.agentDir);
  const flow = fakeCtx({ confirm: [false] });
  await env.accounts.disconnect(flow.ctx, "default");
  assert.match(flow.asked[0], /last Telegram account, so the bridge downloaded in .*pi-tg-bridge is deleted too, with pi-tg's settings/);
});

test("status names the account's bridge state, login and pairing", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  bridge.setStatus("work", { running: true, state: "not_logged_in", configured: true, logged_in: false, autostart: false, approver_id: "" });
  const env = setup({ version: 1, accounts: [account("work")], bridges: { telegram: bridge.path } });
  assert.equal(await env.accounts.status("work"), "bridge not logged in · not logged in · autostart off · not paired (Pi asks before the first message)");
});

test("the guard covers every account's data and its login commands", () => {
  const env = setup({ version: 1, accounts: [] });
  const blocked = (command: string) => env.accounts.guard({ toolName: "bash", input: { command } });
  assert.ok(blocked(`cat ${join(env.dataRoot, "tg-mcp-work")}/session.json`));
  assert.ok(blocked("tg-mcp --instance work logout"));
  assert.equal(blocked("tg-mcp --instance work status --json"), undefined);
});

test("overlapping first sends of an account share one approval and its one-at-a-time lock", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let prepares = 0;
  const bridgeClient = {
    prepare: async () => {
      prepares++;
      await gate;
      throw new BridgeError("unreachable");
    },
    cancel: async () => {},
  } as unknown as BridgeClient;
  const env = setup({ version: 1, accounts: [account("work")], bridges: { telegram: "/opt/tg-mcp" } }, async () => (await new Promise((resolve) => setTimeout(resolve, 20)), bridgeClient));
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, []); // creates the session's approval key
  const send = () => env.accounts.approve({ toolName: "mcp__telegram_work__send_message", input: { recipient: "user:1000002", message: "hi" } } as never, ctx, "work", "send_message");
  const first = send();
  const pending = send();
  // Without a shared controller the second send would wait for the bridge too: give up after 2 s.
  const second = await Promise.race([pending, new Promise<undefined>((resolve) => setTimeout(resolve, 2000))]);
  release();
  await pending;
  assert.match(second?.reason ?? "", /Another Telegram message is waiting for approval/);
  assert.equal((await first)?.block, true);
  assert.equal(prepares, 1);
  assert.equal(env.connects.length, 1, "one connection and one controller for the account");
});

test("a bridge that serves one account can be swapped for another executable when adding a second", posix, async () => {
  const old = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-old-")));
  const next = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-new-")));
  next.setStatus("work", { running: true, configured: true, logged_in: true });
  const env = setup({ version: 1, accounts: [account("default")], bridges: { telegram: old.path } });
  const { ctx, asked } = fakeCtx({ confirm: [true], select: ["Use an existing"], input: [next.path] });
  await env.accounts.connect(ctx, "work");
  assert.match(asked[0], /cannot run more than one Telegram account: it needs a tg-mcp release with --instance/);
  assert.equal(env.config().bridges?.telegram, next.path);
  assert.deepEqual(env.config().accounts.map((a) => a.account), ["default", "work"]);
});

test("a server of the same name in the user's mcp.json that runs another instance blocks that account", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const env = setup({ version: 1, accounts: [account("work")], bridges: { telegram: bridge.path } });
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "telegram-work": { command: bridge.path, args: ["mcp"] } } }));
  const { ctx, notices } = fakeCtx();
  await env.accounts.register(ctx, ["work"]);
  assert.equal(env.servers.size, 0);
  assert.match(notices[0].message, /already defines a "telegram-work" server.*stays blocked/);
  assert.match(env.accounts.guard({ toolName: "mcp__telegram_work__list_chats", input: {} }) ?? "", /account "work" is blocked/);
});

test("stale Telegram disconnect aborts before stopping the bridge or deleting a downloaded executable", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-bridge-")));
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-tg-agent-"));
  const installed = join(agentDir, "pi-messaging-bridge-telegram", "0.2.0");
  mkdirSync(installed, { recursive: true });
  const downloaded = join(installed, "tg-mcp");
  writeFileSync(downloaded, readFileSync(bridge.path), { mode: 0o755 });
  const config: Config = { version: 1, accounts: [account("work")], bridges: { telegram: downloaded } };
  const accounts = createTelegramAccounts(
    { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
    {
      agentDir,
      dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-data-")), "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async () => { throw new Error("unused"); },
      config: () => config,
      save: async () => { throw new Error("changed by another session"); },
      withSnapshot: async () => { throw new Error("changed by another session"); },
    },
  );
  const flow = fakeCtx({ confirm: [true, false, false] });
  await accounts.disconnect(flow.ctx, "work");
  assert.deepEqual(bridge.calls(), [], "Telegram bridge was never stopped under a stale snapshot");
  assert.ok(existsSync(downloaded), "downloaded Telegram executable was preserved");
  assert.match(flow.notices.at(-1)!.message, /changed by another session/);

  // Competing same-name reconnect during disconnect is blocked by the per-instance lock!
  const cfgPath = join(agentDir, "pi-messaging-bridge.json");
  const { withInstanceLock, commitAccountRemoval, commitBridgeRemovalIfUnused, saveConfig } = await import("../src/config.ts");
  let current: Config = config;
  await saveConfig(cfgPath, current);
  let releaseHold!: () => void;
  let held!: () => void;
  const lockEntered = new Promise<void>((r) => (held = r));
  const holder = withInstanceLock(cfgPath, "telegram", "work", async () => {
    held();
    await new Promise<void>((r) => (releaseHold = r));
  });
  await lockEntered;
  const blockedReconnect = createTelegramAccounts(
    { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
    {
      agentDir,
      dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-data-")), "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async () => { throw new Error("unused"); },
      config: () => current,
      save: async (next) => { current = next; },
      withInstanceLock: (p, acc, fn) => withInstanceLock(cfgPath, p, acc, fn, { lockTimeoutMs: 50 }),
    },
  );
  const reconnectFlow = fakeCtx({});
  await blockedReconnect.connect(reconnectFlow.ctx, "work");
  assert.match(reconnectFlow.notices.at(-1)!.message, /locked by another session/, "same-name reconnect blocked during teardown");
  releaseHold();
  await holder;

  // Queued reconnect that acquires the lock BEFORE timeout reloads config from disk so it does NOT skip saving
  // due to stale pre-teardown memory where "work" was still present!
  const queuedBridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-tg-queued-")));
  queuedBridge.setStatus("work", { running: true, configured: true, logged_in: true });
  const queuedCfgPath = join(mkdtempSync(join(tmpdir(), "pmb-tg-qcfg-")), "pi-messaging-bridge.json");
  await saveConfig(queuedCfgPath, { version: 1, accounts: [account("work"), account("other")], bridges: { telegram: queuedBridge.path } });
  let staleInMemory: Config = { version: 1, accounts: [account("work"), account("other")], bridges: { telegram: queuedBridge.path } };
  let releaseTeardown!: () => void;
  let teardownStarted!: () => void;
  const tdReady = new Promise<void>((r) => (teardownStarted = r));
  const teardown = withInstanceLock(queuedCfgPath, "telegram", "work", async () => {
    teardownStarted();
    await new Promise<void>((r) => (releaseTeardown = r));
    // Session 1 removes "work" from disk while keeping bridge for "other".
    await commitAccountRemoval(queuedCfgPath, "telegram", "work");
  });
  await tdReady;
  const { loadConfigSnapshot } = await import("../src/config.ts");
  const waitingConnector = createTelegramAccounts(
    { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
    {
      agentDir: mkdtempSync(join(tmpdir(), "pmb-tg-qagent-")),
      dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-qdata-")), "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async () => { throw new Error("unused"); },
      config: () => staleInMemory,
      reload: async () => {
        staleInMemory = (await loadConfigSnapshot(queuedCfgPath)).config;
        return undefined;
      },
      save: async (next) => {
        await saveConfig(queuedCfgPath, next);
        staleInMemory = next;
      },
      withInstanceLock: (p, acc, fn) => withInstanceLock(queuedCfgPath, p, acc, fn, { lockTimeoutMs: 2000 }),
    },
  );
  const queuedConnectPromise = waitingConnector.connect(fakeCtx({}).ctx, "work");
  setTimeout(() => releaseTeardown(), 40);
  await teardown;
  await queuedConnectPromise;
  const finalOnDisk = (await loadConfigSnapshot(queuedCfgPath)).config;
  assert.ok(finalOnDisk.accounts.some((a) => a.provider === "telegram" && a.account === "work"), "queued reconnect reloaded fresh state and saved work back to disk");

  // Post-commit refresh failure still finishes teardown cleanly and preserves executable if another account exists.
  const midRace = createTelegramAccounts(
    { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
    {
      agentDir,
      dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-data-")), "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async () => { throw new Error("unused"); },
      config: () => current,
      save: async (next) => { current = next; },
      withInstanceLock: (p, acc, fn) => withInstanceLock(cfgPath, p, acc, fn),
      removeAccount: async (p, acc) => {
        current = (await commitAccountRemoval(cfgPath, p, acc)).config;
        throw new Error("refresh failed");
      },
      removeUnusedBridge: async (p, del, ex) => {
        // Simulate another session adding personal before unused-bridge check!
        await saveConfig(cfgPath, { version: 1, accounts: [account("personal")], bridges: { telegram: downloaded } });
        const res = await commitBridgeRemovalIfUnused(cfgPath, p, del, { excludeAccount: ex });
        current = res.config;
        return res.deleted;
      },
    },
  );
  const midFlow = fakeCtx({ confirm: [true, false, false] });
  await midRace.disconnect(midFlow.ctx, "work");
  assert.deepEqual(bridge.calls(), ["--instance work uninstall --yes"]);
  assert.ok(!current.accounts.some((a) => a.account === "work"), "removed Telegram account does not remain configured");
  assert.ok(existsSync(downloaded), "downloaded Telegram executable preserved for the other session's account");
  assert.match(midFlow.notices.at(-1)!.message, /could not refresh its servers \(refresh failed\)/);

  // Failed uninstall keeps the account for retry, and retry succeeds and deletes the downloaded executable.
  const flakyDir = mkdtempSync(join(tmpdir(), "pmb-tg-flaky-"));
  const flagFile = join(flakyDir, "fail-once");
  writeFileSync(flagFile, "1");
  const flaky = join(flakyDir, "tg-mcp");
  writeFileSync(
    flaky,
    `#!/bin/sh\nif [ -f "${flagFile}" ]; then rm -f "${flagFile}"; echo "Error: temporary failure" >&2; exit 1; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(downloaded, readFileSync(flaky), { mode: 0o755 });
  let retryCfg: Config = { version: 1, accounts: [account("work")], bridges: { telegram: downloaded } };
  const retryable = createTelegramAccounts(
    { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
    {
      agentDir,
      dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-data-")), "tg-mcp"),
      release: RELEASE,
      platform: process.platform,
      arch: process.arch,
      createSigner: () => createSessionSigner(),
      connect: async () => { throw new Error("unused"); },
      config: () => retryCfg,
      save: async (next, hooks) => runSaveHooks(hooks, () => void (retryCfg = next)),
    },
  );
  const firstTry = await retryable.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(firstTry.complete, false);
  assert.equal(retryCfg.accounts.length, 1, "Telegram account kept for retry after uninstall failure");
  assert.ok(existsSync(downloaded), "downloaded Telegram executable kept after uninstall failure");
  const secondTry = await retryable.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(secondTry.complete, true);
  assert.equal(retryCfg.accounts.length, 0);
  assert.ok(!existsSync(downloaded), "retry cleaned up Telegram account and executable");

  // Overlapping disconnects of two distinct accounts: neither user was shown the last-account deletion warning,
  // so the downloaded bridge and legacy settings must NOT be deleted even though 0 accounts remain afterward.
  const twoAgentDir = mkdtempSync(join(tmpdir(), "pmb-tg-two-"));
  const twoCfgPath = join(twoAgentDir, "pi-messaging-bridge.json");
  const twoLegacyDir = join(twoAgentDir, "pi-tg-bridge", "0.2.0");
  mkdirSync(twoLegacyDir, { recursive: true });
  const twoDownloaded = join(twoLegacyDir, "tg-mcp");
  writeFileSync(twoDownloaded, readFileSync(bridge.path), { mode: 0o755 });
  const twoLegacySettings = join(twoAgentDir, "pi-tg.json");
  writeFileSync(twoLegacySettings, JSON.stringify({ bridgePath: twoDownloaded }));
  const twoInitial: Config = { version: 1, accounts: [account("default"), account("work")], bridges: { telegram: twoDownloaded } };
  await saveConfig(twoCfgPath, twoInitial);
  let mem1: Config = structuredClone(twoInitial);
  let mem2: Config = structuredClone(twoInitial);
  // Barrier: session 2 commits its removal only after session 1 finished its whole disconnect and released its lock,
  // the exact ordering in which the old code (no `last` gate) deleted the executable.
  let s1Finished!: () => void;
  const s1Done = new Promise<void>((r) => (s1Finished = r));
  const makeSession = (get: () => Config, set: (c: Config) => void, beforeRemove: () => Promise<void> = async () => {}) =>
    createTelegramAccounts(
      { registerMcpServer: () => {}, unregisterMcpServer: () => {} } as never,
      {
        agentDir: twoAgentDir,
        dataDir: () => join(mkdtempSync(join(tmpdir(), "pmb-tg-two-data-")), "tg-mcp"),
        release: RELEASE,
        platform: process.platform,
        arch: process.arch,
        createSigner: () => createSessionSigner(),
        connect: async () => { throw new Error("unused"); },
        config: get,
        save: async (next) => { await saveConfig(twoCfgPath, next); set(next); },
        withInstanceLock: (p, acc, fn) => withInstanceLock(twoCfgPath, p, acc, fn),
        removeAccount: async (p, acc) => { await beforeRemove(); set((await commitAccountRemoval(twoCfgPath, p, acc)).config); },
        removeUnusedBridge: async (p, del, ex) => {
          const r = await commitBridgeRemovalIfUnused(twoCfgPath, p, del, { excludeAccount: ex });
          set(r.config);
          return r.deleted;
        },
      },
    );
  const s1 = makeSession(() => mem1, (c) => (mem1 = c));
  const s2 = makeSession(() => mem2, (c) => (mem2 = c), () => s1Done);
  const f1 = fakeCtx({ confirm: [true, false, false] });
  const f2 = fakeCtx({ confirm: [true, false, false] });
  await Promise.all([s1.disconnect(f1.ctx, "default").finally(() => s1Finished()), s2.disconnect(f2.ctx, "work")]);
  assert.doesNotMatch(f1.asked[0], /last Telegram account/);
  assert.doesNotMatch(f2.asked[0], /last Telegram account/);
  assert.deepEqual((await loadConfigSnapshot(twoCfgPath)).config.accounts, []);
  assert.ok(existsSync(twoDownloaded), "unconfirmed downloaded executable must not be deleted on overlapping disconnects");
  assert.ok(existsSync(twoLegacySettings), "unconfirmed legacy settings must not be deleted on overlapping disconnects");
});
