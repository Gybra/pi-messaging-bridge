import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWhatsAppAccounts } from "../src/bridges/whatsapp/accounts.ts";
import { createSessionSigner } from "../src/bridges/whatsapp/approval.ts";
import { BridgeError } from "../src/bridges/whatsapp/bridge-client.ts";
import type { Config } from "../src/types/config.ts";
import { runSaveHooks } from "./helpers.ts";
import type { BridgeClient } from "../src/types/whatsapp.ts";
import { fakeBridge, STATUS } from "./whatsapp-fake-bridge.ts";

const posix = { skip: process.platform === "win32" };
const RELEASE = { version: "0.2.0", assets: {} };

/**
 * A whatsapp-mcp stand-in that appends each command line to a log and answers status
 * from a JSON file per account, so a test can change what the bridge reports.
 */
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

function fakePi() {
  const servers = new Map<string, { command: string; args: string[] }>();
  const log: string[] = [];
  return {
    servers,
    log,
    pi: {
      registerMcpServer: (name: string, config: { command: string; args: string[] }) => {
        log.push(`register ${name}`);
        servers.set(name, config);
      },
      unregisterMcpServer: (name: string) => {
        log.push(`unregister ${name}`);
        servers.delete(name);
      },
    },
  };
}

/** A TUI context whose answers are scripted: confirm and select return the queued values in order. */
function fakeCtx(answers: { confirm?: boolean[]; select?: (string | undefined)[]; input?: string[] } = {}) {
  const notices: { message: string; level: string }[] = [];
  const asked: string[] = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: mkdtempSync(join(tmpdir(), "pmb-wa-cwd-")),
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

function setup(config: Config, overrides: { connect?: (path: string, account: string, dataDir: string) => Promise<BridgeClient> } = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-wa-agent-"));
  const dataRoot = mkdtempSync(join(tmpdir(), "pmb-wa-data-"));
  const fake = fakePi();
  let current = config;
  const saved: Config[] = [];
  const connects: string[] = [];
  const accounts = createWhatsAppAccounts(fake.pi as never, {
    agentDir,
    dataDir: () => join(dataRoot, "whatsapp-mcp"),
    release: RELEASE,
    platform: process.platform,
    arch: process.arch,
    createSigner: () => createSessionSigner(),
    connect: async (path, account, dataDir) => {
      connects.push(`${account} ${dataDir}`);
      if (overrides.connect) return overrides.connect(path, account, dataDir);
      throw new Error("no bridge in this test");
    },
    config: () => current,
    save: async (next, hooks) => {
      await runSaveHooks(hooks, () => {
        current = next;
        saved.push(next);
      });
    },
  });
  return { accounts, fake, agentDir, dataRoot, saved, connects, config: () => current };
}

const account = (name: string, extra: Partial<Config["accounts"][number]> = {}) => ({ provider: "whatsapp" as const, account: name, permissions: ["read" as const], ...extra });

test("registers one MCP server per account, with the instance arguments, and drops removed ones", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const env = setup({ version: 1, accounts: [account("default"), account("work")], bridges: { whatsapp: bridge.path } });
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, ["default", "work"]);
  assert.deepEqual(env.fake.servers.get("whatsapp"), { command: bridge.path, args: ["mcp"], timeout: 180, exposure: "codemode" });
  assert.deepEqual(env.fake.servers.get("whatsapp-work")?.args, ["--instance", "work", "mcp"]);
  await env.accounts.register(ctx, ["default", "work"]);
  assert.equal(env.fake.log.length, 2, "registering the same accounts again changes nothing");
  await env.accounts.register(ctx, ["work"]);
  assert.deepEqual(env.fake.log.at(-1), "unregister whatsapp");
});

test("leaves a server of the same name in the user's mcp.json alone", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const env = setup({ version: 1, accounts: [account("work")], bridges: { whatsapp: bridge.path } });
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "whatsapp-work": { command: "/elsewhere/whatsapp-mcp", args: ["mcp"] } } }));
  const { ctx, notices } = fakeCtx();
  await env.accounts.register(ctx, ["work"]);
  assert.equal(env.fake.servers.size, 0);
  assert.match(notices[0].message, /already defines a "whatsapp-work" server.*stays blocked/);
  // That server runs the default instance: its tools must not pass as the work account's.
  assert.match(env.accounts.guard({ toolName: "mcp__whatsapp_work__list_chats", input: {} }) ?? "", /account "work" is blocked/);
  assert.equal(env.accounts.guard({ toolName: "mcp__whatsapp__list_chats", input: {} }), undefined);
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "whatsapp-work": { command: bridge.path, args: ["--instance", "work", "mcp"] } } }));
  await env.accounts.register(ctx, ["work"]);
  assert.equal(env.accounts.guard({ toolName: "mcp__whatsapp_work__list_chats", input: {} }), undefined, "a server that runs the right instance is fine");
});

test("sends go to the approval of their own account's bridge; everything else passes", async () => {
  const env = setup({ version: 1, accounts: [account("work")], bridges: { whatsapp: "/opt/whatsapp-mcp" } }, {
    connect: async () => ({ prepare: async () => { throw new BridgeError("unreachable"); }, cancel: async () => {} }) as unknown as BridgeClient,
  });
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, []); // creates the session's approval key
  assert.equal(await env.accounts.approve({ toolName: "mcp__whatsapp_work__list_chats", input: {} } as never, ctx, "work", "list_chats"), undefined);
  const input: Record<string, unknown> = { recipient: "12025550123", message: "hi", approval: { draft_id: "forged" } };
  const result = await env.accounts.approve({ toolName: "mcp__whatsapp_work__send_message", input } as never, ctx, "work", "send_message");
  assert.equal(result?.block, true);
  assert.match(result!.reason!, /not reachable/);
  assert.equal(input.approval, undefined, "a proof the model supplied is always removed");
  assert.deepEqual(env.connects, [`work ${join(env.dataRoot, "whatsapp-mcp-work")}`]);
});

test("without a bridge, a send is blocked and its proof removed", async () => {
  const env = setup({ version: 1, accounts: [account("default")] });
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, ["default"]);
  const input: Record<string, unknown> = { recipient: "1", message: "x", approval: {} };
  const result = await env.accounts.approve({ toolName: "mcp__whatsapp__send_message", input } as never, ctx, "default", "send_message");
  assert.match(result!.reason!, /cannot approve messages now.*Nothing was sent/);
  assert.equal(input.approval, undefined);
});

test("connecting an already linked, running account adds it read-only without new prompts", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  bridge.setStatus("work", { running: true, linked: true, api_port: 8100 });
  const env = setup({ version: 1, accounts: [], bridges: { whatsapp: bridge.path } });
  const { ctx, notices, asked } = fakeCtx();
  await env.accounts.connect(ctx, "work");
  assert.deepEqual(asked, []);
  assert.deepEqual(env.config().accounts, [account("work")]);
  assert.match(notices.at(-1)!.message, /"work" is ready, read-only/);
  assert.deepEqual(bridge.calls(), ["--instance work status --json"]);
});

test("a bridge without --instance can still serve the default account, and says why it cannot serve another", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  bridge.setStatus("default", { running: true, linked: true });
  const env = setup({ version: 1, accounts: [], bridges: { whatsapp: bridge.path } });
  const { ctx, notices } = fakeCtx();
  await env.accounts.connect(ctx, "work");
  assert.match(notices.at(-1)!.message, /cannot run more than one WhatsApp account.*--instance/);
  assert.deepEqual(env.config().accounts, []);
  await env.accounts.connect(ctx, "default");
  assert.deepEqual(env.config().accounts, [account("default")]);
});

test("reuses the bridge pi-whatsapp set up, with its linked account, after asking", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  bridge.setStatus("default", { running: true, linked: true });
  const env = setup({ version: 1, accounts: [] });
  writeFileSync(join(env.agentDir, "pi-whatsapp" + ".json"), JSON.stringify({ bridgePath: bridge.path }));
  const { ctx, asked } = fakeCtx({ confirm: [true] });
  await env.accounts.connect(ctx, "default");
  assert.match(asked[0], /pi-whatsapp set up/);
  assert.equal(env.config().bridges?.whatsapp, bridge.path);
  assert.deepEqual(env.config().accounts, [account("default")]);
  assert.ok(!bridge.calls().some((c) => c.includes("link")), "nothing is linked again");
});

test("an unlinked account is linked only after the user agrees", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  bridge.setStatus("work", { running: false, linked: false, autostart: false });
  const env = setup({ version: 1, accounts: [], bridges: { whatsapp: bridge.path } });
  const declined = fakeCtx({ confirm: [false] });
  await env.accounts.connect(declined.ctx, "work");
  assert.match(declined.asked[0], /Link this computer to the WhatsApp account "work"/);
  assert.deepEqual(env.config().accounts, [], "not linked, not added");
  assert.ok(!bridge.calls().some((c) => c.includes("link")));
});

test("disconnecting the last account stops its instance, forgets the bridge and deletes the download", posix, async () => {
  const env0 = setup({ version: 1, accounts: [] });
  const installed = join(env0.agentDir, "pi-messaging-bridge-whatsapp", "0.2.0");
  mkdirSync(installed, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "pmb-wa-bridge-"));
  const bridge = bridgeWithState(dir);
  const env = { ...env0 };
  // The configured bridge lives in the install directory, as a download would.
  const downloaded = join(installed, "whatsapp-mcp");
  writeFileSync(downloaded, readFileSync(bridge.path), { mode: 0o755 });
  let config: Config = { version: 1, accounts: [account("work")], bridges: { whatsapp: downloaded } };
  const fake = fakePi();
  const accounts = createWhatsAppAccounts(fake.pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config, save: async (next, hooks) => runSaveHooks(hooks, () => void (config = next)),
  });
  const { ctx } = fakeCtx();
  await accounts.register(ctx, ["work"]);
  const flow = fakeCtx({ confirm: [true], select: ["Keep local data"] });
  await accounts.disconnect(flow.ctx, "work");
  assert.deepEqual(bridge.calls(), ["--instance work uninstall"]);
  assert.deepEqual(config, { version: 1, accounts: [] });
  assert.ok(!fake.servers.has("whatsapp-work"));
  assert.ok(!existsSync(join(env.agentDir, "pi-messaging-bridge-whatsapp")), "the downloaded bridge was removed");
  assert.match(flow.notices.at(-1)!.message, /Linked devices/);
});

test("stale disconnect aborts before stopping the bridge or deleting a downloaded executable another session needs", posix, async () => {
  const env = setup({ version: 1, accounts: [] });
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const installed = join(env.agentDir, "pi-messaging-bridge-whatsapp", "0.2.0");
  mkdirSync(installed, { recursive: true });
  const downloaded = join(installed, "whatsapp-mcp");
  writeFileSync(downloaded, readFileSync(bridge.path), { mode: 0o755 });
  const config: Config = { version: 1, accounts: [account("work")], bridges: { whatsapp: downloaded } };
  const accounts = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config,
    save: async () => { throw new Error("changed by another session"); },
    withSnapshot: async () => { throw new Error("changed by another session"); },
  });
  const flow = fakeCtx({ confirm: [true], select: ["Keep local data"] });
  await accounts.disconnect(flow.ctx, "work");
  assert.deepEqual(bridge.calls(), [], "bridge was never stopped under a stale snapshot");
  assert.ok(existsSync(downloaded), "downloaded executable was preserved");
  assert.match(flow.notices.at(-1)!.message, /changed by another session/);

  // Concurrent writer arriving after teardown commits removal of work (adding another account):
  // account removal commits, and removeUnusedBridge sees the competing account and keeps the downloaded executable.
  let current: Config = config;
  const midRace = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => current,
    save: async (next) => { current = next; },
    removeAccount: async (_p, acc) => {
      current = { ...current, accounts: current.accounts.filter((a) => a.account !== acc) };
      // Simulate post-commit refresh failure after removal committed!
      throw new Error("refresh failed");
    },
    removeUnusedBridge: async () => false, // another session added a WhatsApp account
  });
  const midFlow = fakeCtx({ confirm: [true], select: ["Keep local data"] });
  await midRace.disconnect(midFlow.ctx, "work");
  assert.deepEqual(bridge.calls(), ["--instance work uninstall"]);
  assert.deepEqual(current.accounts, [], "removed account does not remain configured");
  assert.ok(existsSync(downloaded), "downloaded executable preserved for the other session's account");
  assert.ok(midFlow.notices.some((n) => /could not refresh its servers \(refresh failed\)/.test(n.message)));

  // Failed uninstall keeps the account in config and preserves the executable, then a retry succeeds and removes both.
  const flakyDir = mkdtempSync(join(tmpdir(), "pmb-wa-flaky-"));
  const flagFile = join(flakyDir, "fail-once");
  writeFileSync(flagFile, "1");
  const flaky = join(flakyDir, "whatsapp-mcp");
  writeFileSync(
    flaky,
    `#!/bin/sh\nif [ -f "${flagFile}" ]; then rm -f "${flagFile}"; echo "Error: temporary failure" >&2; exit 1; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  const flakyInstalled = join(env.agentDir, "pi-messaging-bridge-whatsapp", "0.2.0", "whatsapp-mcp");
  writeFileSync(flakyInstalled, readFileSync(flaky), { mode: 0o755 });
  let retryCfg: Config = { version: 1, accounts: [account("work")], bridges: { whatsapp: flakyInstalled } };
  const retryable = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => retryCfg,
    save: async (next, hooks) => runSaveHooks(hooks, () => void (retryCfg = next)),
  });
  const firstTry = await retryable.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(firstTry.complete, false);
  assert.equal(retryCfg.accounts.length, 1, "account kept in config after failed bridge uninstall for retry");
  assert.ok(existsSync(flakyInstalled), "downloaded executable kept when account teardown failed");
  const secondTry = await retryable.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(secondTry.complete, true);
  assert.equal(retryCfg.accounts.length, 0);
  assert.ok(!existsSync(flakyInstalled), "retry cleaned up account and downloaded executable");
});

test("uninstalling stops every account, then deletes the bridge pi-whatsapp downloaded and its settings", posix, async () => {
  const env = setup({ version: 1, accounts: [] });
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const legacyDir = join(env.agentDir, "pi-whatsapp-bridge", "0.1.0");
  mkdirSync(legacyDir, { recursive: true });
  const reused = join(legacyDir, "whatsapp-mcp");
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  writeFileSync(join(env.agentDir, "pi-whatsapp" + ".json"), JSON.stringify({ bridgePath: reused }));
  let config: Config = { version: 1, accounts: [account("default"), account("work")], bridges: { whatsapp: reused } };
  const fake = fakePi();
  const accounts = createWhatsAppAccounts(fake.pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config, save: async (next, hooks) => runSaveHooks(hooks, () => void (config = next)),
  });
  await accounts.register(fakeCtx().ctx, ["default", "work"]);
  const { notes: left, complete } = await accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.ok(complete);
  assert.deepEqual(bridge.calls(), ["uninstall", "--instance work uninstall"]);
  assert.deepEqual(config, { version: 1, accounts: [] });
  assert.equal(fake.servers.size, 0);
  assert.ok(!existsSync(join(env.agentDir, "pi-whatsapp-bridge")), "the reused download was deleted");
  assert.ok(!existsSync(join(env.agentDir, "pi-whatsapp" + ".json")), "with the settings that pointed to it");
  assert.match(left.at(-1)!, /Linked devices/);
});

test("uninstalling keeps pi-whatsapp's settings when they point to another bridge", posix, async () => {
  const env = setup({ version: 1, accounts: [] });
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const legacyDir = join(env.agentDir, "pi-whatsapp-bridge", "0.1.0");
  mkdirSync(legacyDir, { recursive: true });
  const reused = join(legacyDir, "whatsapp-mcp");
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  const settings = join(env.agentDir, "pi-whatsapp" + ".json");
  writeFileSync(settings, JSON.stringify({ bridgePath: bridge.path }));
  let config: Config = { version: 1, accounts: [account("default")], bridges: { whatsapp: reused } };
  const accounts = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config, save: async (next, hooks) => runSaveHooks(hooks, () => void (config = next)),
  });
  await accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.ok(!existsSync(join(env.agentDir, "pi-whatsapp-bridge")));
  assert.ok(existsSync(settings), "settings naming another bridge are kept");
  // Settings in another format are kept too, even when they point into the deleted folder.
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  writeFileSync(settings, JSON.stringify({ bridgePath: reused, other: true }));
  config = { version: 1, accounts: [account("default")], bridges: { whatsapp: reused } };
  await accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.ok(existsSync(settings), "settings with unknown keys are kept");
});

test("uninstalling keeps the accounts when their bridge cannot be run", posix, async () => {
  const env = setup({ version: 1, accounts: [account("default")], bridges: { whatsapp: "/nonexistent/whatsapp-mcp" } });
  const { notes: left, complete } = await env.accounts.uninstall(fakeCtx().ctx, { purge: true, logout: false });
  assert.equal(complete, false);
  assert.deepEqual(env.config().accounts, [account("default")]);
  assert.equal(env.config().bridges?.whatsapp, "/nonexistent/whatsapp-mcp");
  assert.match(left[0], /cannot be run .*accounts were kept/);
});

test("uninstalling reports the data a declined terminal purge kept", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const env = setup({ version: 1, accounts: [account("default")], bridges: { whatsapp: bridge.path } });
  mkdirSync(join(env.dataRoot, "whatsapp-mcp"), { recursive: true });
  // The terminal purge runs the bridge, which keeps the data and succeeds when the user does not type "yes".
  const terminal = { ...fakeCtx().ctx as object, ui: { ...(fakeCtx().ctx as { ui: object }).ui, custom: (factory: (t: object, th: object, k: object, done: (v: unknown) => void) => void) => new Promise((done) => factory({ stop() {}, start() {}, requestRender() {} }, {}, {}, done)) } };
  const { notes: left } = await env.accounts.uninstall(terminal as never, { purge: true, logout: false });
  assert.deepEqual(bridge.calls(), ["uninstall --purge"]);
  assert.ok(left.some((l) => l.includes(join(env.dataRoot, "whatsapp-mcp"))), "the kept folder is named");
});

test("disconnecting the last account names the downloaded bridge it deletes", posix, async () => {
  const env = setup({ version: 1, accounts: [] });
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const legacyDir = join(env.agentDir, "pi-whatsapp-bridge", "0.1.0");
  mkdirSync(legacyDir, { recursive: true });
  const reused = join(legacyDir, "whatsapp-mcp");
  writeFileSync(reused, readFileSync(bridge.path), { mode: 0o755 });
  let config: Config = { version: 1, accounts: [account("default")], bridges: { whatsapp: reused } };
  const accounts = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config, save: async (next) => void (config = next),
  });
  const flow = fakeCtx({ confirm: [false] });
  await accounts.disconnect(flow.ctx, "default");
  assert.match(flow.asked[0], /last WhatsApp account, so the bridge downloaded in .*pi-whatsapp-bridge is deleted too, with pi-whatsapp's settings/);
});

test("a downloaded bridge that cannot be deleted keeps its path for a retry", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const env = setup({ version: 1, accounts: [] });
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const own = join(env.agentDir, "pi-messaging-bridge-whatsapp");
  mkdirSync(join(own, "0.2.0"), { recursive: true });
  const downloaded = join(own, "0.2.0", "whatsapp-mcp");
  writeFileSync(downloaded, readFileSync(bridge.path), { mode: 0o755 });
  let config: Config = { version: 1, accounts: [account("default")], bridges: { whatsapp: downloaded } };
  const accounts = createWhatsAppAccounts(fakePi().pi as never, {
    agentDir: env.agentDir, dataDir: () => join(env.dataRoot, "whatsapp-mcp"), release: RELEASE, platform: process.platform, arch: process.arch,
    createSigner: () => createSessionSigner(), connect: async () => { throw new Error("unused"); },
    config: () => config, save: async (next, hooks) => runSaveHooks(hooks, () => void (config = next)),
  });
  mkdirSync(join(env.dataRoot, "whatsapp-mcp"), { recursive: true });
  chmodSync(join(own, "0.2.0"), 0o500); // the executable inside cannot be removed
  try {
    const result = await accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
    assert.equal(result.complete, false);
    assert.equal(config.bridges?.whatsapp, downloaded, "kept for the next try");
    assert.ok(result.notes.some((n) => n.includes(join(env.dataRoot, "whatsapp-mcp"))), "the removed account's kept data is still named");
    assert.match(result.notes.at(-1)!, /could not be deleted .*Uninstall again/);
  } finally {
    chmodSync(join(own, "0.2.0"), 0o755);
  }
});

test("uninstalling keeps a bridge the user installed", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const env = setup({ version: 1, accounts: [account("default")], bridges: { whatsapp: bridge.path } });
  await env.accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.deepEqual(bridge.calls(), ["uninstall"]);
  assert.ok(existsSync(bridge.path));
  assert.deepEqual(env.config(), { version: 1, accounts: [] });
});

test("disconnecting asks first; cancelling changes nothing", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  const env = setup({ version: 1, accounts: [account("default"), account("work")], bridges: { whatsapp: bridge.path } });
  const { ctx } = fakeCtx({ confirm: [false] });
  await env.accounts.disconnect(ctx, "work");
  assert.deepEqual(bridge.calls(), []);
  assert.equal(env.config().accounts.length, 2);
  const keep = fakeCtx({ confirm: [true], select: ["Keep local data"] });
  await env.accounts.disconnect(keep.ctx, "work");
  assert.deepEqual(env.config().accounts, [account("default")]);
  assert.equal(env.config().bridges?.whatsapp, bridge.path, "other accounts still use the bridge");
});

test("status names the account's bridge state and pairing", posix, async () => {
  const bridge = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-bridge-")));
  bridge.setStatus("work", { running: true, state: "online", linked: true, autostart: true, approver_id: "c".repeat(64) });
  const env = setup({ version: 1, accounts: [account("work")], bridges: { whatsapp: bridge.path } });
  assert.equal(await env.accounts.status("work"), "bridge online · linked · autostart on · paired with another Pi session (Pi asks before the next message)");
  assert.equal(await setup({ version: 1, accounts: [] }).accounts.status("work"), "not set up");
});

test("the guard covers every account's data and the downloaded bridge", () => {
  const env = setup({ version: 1, accounts: [] });
  const blocked = (command: string) => env.accounts.guard({ toolName: "bash", input: { command } });
  assert.ok(blocked(`cat ${join(env.dataRoot, "whatsapp-mcp-work")}/approver.json`));
  assert.ok(blocked("ls ~/.pi/agent/pi-messaging-bridge-whatsapp"));
  assert.equal(blocked(`cp a.pdf ${join(env.dataRoot, "whatsapp-mcp-work")}/outbox/a.pdf`), undefined);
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
  const env = setup({ version: 1, accounts: [account("work")], bridges: { whatsapp: "/opt/whatsapp-mcp" } }, {
    connect: async () => (await new Promise((resolve) => setTimeout(resolve, 20)), bridgeClient),
  });
  const { ctx } = fakeCtx();
  await env.accounts.register(ctx, []); // creates the session's approval key
  const send = () => env.accounts.approve({ toolName: "mcp__whatsapp_work__send_message", input: { recipient: "12025550123", message: "hi" } } as never, ctx, "work", "send_message");
  const first = send();
  const pending = send();
  // Without a shared controller the second send would wait for the bridge too: give up after 2 s.
  const second = await Promise.race([pending, new Promise<undefined>((resolve) => setTimeout(resolve, 2000))]);
  release();
  await pending;
  assert.match(second?.reason ?? "", /Another WhatsApp message is waiting for approval/);
  assert.equal((await first)?.block, true);
  assert.equal(prepares, 1);
  assert.equal(env.connects.length, 1, "one connection and one controller for the account");
});

test("a bridge that serves one account can be swapped for another executable when adding a second", posix, async () => {
  const old = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-old-")));
  const next = bridgeWithState(mkdtempSync(join(tmpdir(), "pmb-wa-new-")));
  next.setStatus("work", { running: true, linked: true });
  const env = setup({ version: 1, accounts: [account("default")], bridges: { whatsapp: old.path } });
  const { ctx, asked } = fakeCtx({ confirm: [true], select: ["Use an existing"], input: [next.path] });
  await env.accounts.connect(ctx, "work");
  assert.match(asked[0], /cannot run more than one WhatsApp account: it needs a whatsapp-mcp release with --instance/);
  assert.equal(env.config().bridges?.whatsapp, next.path);
  assert.deepEqual(env.config().accounts.map((a) => a.account), ["default", "work"]);
});
