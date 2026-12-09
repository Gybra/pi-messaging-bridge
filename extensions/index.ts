import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { Agent, request } from "node:http";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_ACCOUNT, instanceArgs, instanceDir } from "../src/bridges/instance.ts";
import { createWhatsAppAccounts } from "../src/bridges/whatsapp/accounts.ts";
import { createSessionSigner } from "../src/bridges/whatsapp/approval.ts";
import { bridgeStatus } from "../src/bridges/whatsapp/bridge-cli.ts";
import { createBridgeClient } from "../src/bridges/whatsapp/bridge-client.ts";
import { bridgeDataDir, loadBridgeToken } from "../src/bridges/whatsapp/paths.ts";
import { createTelegramAccounts } from "../src/bridges/telegram/accounts.ts";
import { createAsanaAccounts } from "../src/asana/accounts.ts";
import { createGmailAccounts } from "../src/gmail/accounts.ts";
import { createSessionSigner as createTelegramSigner } from "../src/bridges/telegram/approval.ts";
import { bridgeStatus as telegramStatus } from "../src/bridges/telegram/bridge-cli.ts";
import { createBridgeClient as createTelegramClient } from "../src/bridges/telegram/bridge-client.ts";
import { bridgeDataDir as telegramDataDir, loadBridgeToken as loadTelegramToken } from "../src/bridges/telegram/paths.ts";
import {
  commitAccountRemoval,
  commitBridgeRemovalIfUnused,
  configPath,
  EMPTY_CONFIG,
  loadConfigSnapshot,
  removeConfigFile,
  runWithConfigSnapshot,
  saveConfig,
  serializeConfig,
  withInstanceLock,
} from "../src/config.ts";
import { protectedToolCall } from "../src/guard.ts";
import { messagingMenu } from "../src/menu.ts";
import { BridgeConnectError, createNotifier } from "../src/notifications.ts";
import { policyBlock } from "../src/policy.ts";
import { asana } from "../src/providers/asana/index.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { telegram } from "../src/providers/telegram/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import { createRegistry } from "../src/registry.ts";
import { registerTools } from "../src/tools.ts";
import type { BridgeAccounts, ConfigAccess } from "../src/types/bridges.ts";
import type { Config } from "../src/types/config.ts";
import type { BridgeEndpoint, Notifier, NotifyProvider } from "../src/types/notifications.ts";
import type { Provider } from "../src/types/provider.ts";
import type { BridgeRelease } from "../src/types/whatsapp.ts";

type BridgeRuntime = {
  whatsappDataDir(): string;
  loadWhatsAppToken(dir: string): Promise<Uint8Array>;
  telegramDataDir(): string;
  loadTelegramToken(dir: string): Promise<Uint8Array>;
  verifyListener?(bridgePath: string, account: string, port: number, signal?: AbortSignal): Promise<boolean>;
  probeBridge?(port: number, signal?: AbortSignal): Promise<boolean>;
};

const DEFAULT_BRIDGE_RUNTIME: BridgeRuntime = {
  whatsappDataDir: bridgeDataDir,
  loadWhatsAppToken: loadBridgeToken,
  telegramDataDir,
  loadTelegramToken,
};

const PROBE_TIMEOUT_MS = 3_000;

async function readPrivateText(path: string, maxBytes: number): Promise<string> {
  const info = await lstat(path);
  const foreign = process.getuid !== undefined && info.uid !== process.getuid();
  if (!info.isFile() || info.size > maxBytes || foreign || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("not a private file");
  }
  return readFile(path, "utf8");
}

async function readWhatsAppPort(dir: string, account: string): Promise<number> {
  if (account === DEFAULT_ACCOUNT) return 8080;
  try {
    const text = (await readPrivateText(join(dir, "api-port"), 16)).trim();
    if (!/^\d+$/.test(text)) return 0;
    const port = Number(text);
    return Number.isInteger(port) && port >= 8100 && port <= 8199 ? port : 0;
  } catch {
    return 0;
  }
}

async function readTelegramPort(dir: string, account: string): Promise<number> {
  try {
    const raw: unknown = JSON.parse(await readPrivateText(join(dir, "config.json"), 4096));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return 0;
    const port = (raw as { api_port?: unknown }).api_port;
    if (typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
    if (account === DEFAULT_ACCOUNT && (port === undefined || port === 0)) return 8081;
    return 0;
  } catch {
    return 0;
  }
}

function runProcess(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, signal, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

async function verifyDarwinListener(bridgePath: string, account: string, port: number, uid: number, signal?: AbortSignal): Promise<boolean> {
  const out = await runProcess("lsof", ["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-F", "pun"], signal);
  const matches: { pid: string; uid: number }[] = [];
  let curPid: string | undefined;
  let curUid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) {
      curPid = line.slice(1);
      curUid = undefined;
    } else if (line.startsWith("u")) {
      curUid = Number(line.slice(1));
    } else if (line === `n127.0.0.1:${port}` && curPid && Number.isInteger(curUid)) {
      matches.push({ pid: curPid, uid: curUid! });
    }
  }
  if (matches.length !== 1 || matches[0].uid !== uid) return false;
  const cmdline = (await runProcess("ps", ["-ww", "-o", "args=", "-p", matches[0].pid], signal)).trim();
  const suffix = [...instanceArgs(account), "bridge"].join(" ");
  const real = await realpath(bridgePath).catch(() => bridgePath);
  return cmdline === `${bridgePath} ${suffix}` || cmdline === `${real} ${suffix}`;
}

async function verifyLinuxListener(bridgePath: string, account: string, port: number, uid: number): Promise<boolean> {
  const tcp = await readFile("/proc/net/tcp", "utf8");
  const target = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const inodes: string[] = [];
  for (const line of tcp.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    if (cols[1] === target && cols[3] === "0A") {
      if (Number(cols[7]) !== uid) return false;
      inodes.push(cols[9]);
    }
  }
  if (inodes.length !== 1) return false;
  const needle = `socket:[${inodes[0]}]`;
  const real = await realpath(bridgePath).catch(() => bridgePath);
  const expectedArgs = [...instanceArgs(account), "bridge"];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const fds = await readdir(`/proc/${entry}/fd`).catch(() => [] as string[]);
    let owns = false;
    for (const fd of fds) {
      const link = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => "");
      if (link === needle) {
        owns = true;
        break;
      }
    }
    if (!owns) continue;
    const rawCmd = await readFile(`/proc/${entry}/cmdline`).catch(() => Buffer.alloc(0));
    const argv = rawCmd.toString("utf8").split("\0");
    if (argv.at(-1) === "") argv.pop();
    const exe = await readlink(`/proc/${entry}/exe`).catch(() => "");
    const binMatch = exe === real || argv[0] === bridgePath || argv[0] === real;
    const argsMatch = argv.length === expectedArgs.length + 1 && expectedArgs.every((a, i) => argv[i + 1] === a);
    return binMatch && argsMatch;
  }
  return false;
}

/**
 * Verifies at the OS level that 127.0.0.1:<port> is served by THIS user's configured bridge
 * executable and exact instance arguments before any bearer token is loaded or sent.
 * Fails closed on platforms where listener identity cannot be verified (e.g. Windows).
 */
export async function verifyBridgeListener(bridgePath: string, account: string, port: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || process.getuid === undefined) return false;
  const uid = process.getuid();
  try {
    if (process.platform === "darwin") return await verifyDarwinListener(bridgePath, account, port, uid, signal);
    if (process.platform === "linux") return await verifyLinuxListener(bridgePath, account, port, uid);
    return false;
  } catch {
    return false;
  }
}

function probeRequest(port: number, headers: Record<string, string>, expectedStatus: number, signal?: AbortSignal): Promise<boolean> {
  const agent = new Agent({ keepAlive: false });
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      agent.destroy();
      resolve(ok);
    };
    const req = request(
      { host: "127.0.0.1", port, method: "GET", path: "/api/status", headers: { Host: `127.0.0.1:${port}`, ...headers }, agent, signal, timeout: PROBE_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 256) {
            req.destroy();
            return done(false);
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const ct = String(res.headers["content-type"] ?? "");
          if (
            res.statusCode !== expectedStatus ||
            res.headers["cache-control"] !== "no-store" ||
            res.headers["x-content-type-options"] !== "nosniff" ||
            !ct.startsWith("application/json")
          ) {
            return done(false);
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
            done(keys.length === 1 && body.error === "unauthorized");
          } catch {
            done(false);
          }
        });
        res.on("error", () => done(false));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.on("error", () => done(false));
    req.end();
  });
}

/**
 * Unauthenticated preflight checking whatsapp-mcp / tg-mcp's API guard (401 without token,
 * 403 with browser Origin, strict no-store/nosniff JSON error) before any bearer token is sent.
 */
export async function probeBridgeLoopback(port: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!(await probeRequest(port, {}, 401, signal))) return false;
  if (signal?.aborted) return false;
  return probeRequest(port, { Origin: "http://invalid.localhost" }, 403, signal);
}

/**
 * Resolves a running bridge's loopback port and token for push notifications without running
 * `status --json` (which sends the bearer token before checking the listener).
 */
export async function resolveBridgeEndpoint(
  provider: NotifyProvider,
  account: string,
  cfg: Config,
  signal?: AbortSignal,
  runtime: BridgeRuntime = DEFAULT_BRIDGE_RUNTIME,
): Promise<BridgeEndpoint> {
  const path = cfg.bridges?.[provider];
  if (!path) throw new BridgeConnectError("not_configured");
  let dir: string;
  try {
    dir = instanceDir(provider === "whatsapp" ? runtime.whatsappDataDir() : runtime.telegramDataDir(), account);
  } catch {
    throw new BridgeConnectError("token_unavailable");
  }
  const port = provider === "whatsapp" ? await readWhatsAppPort(dir, account) : await readTelegramPort(dir, account);
  if (!port) throw new BridgeConnectError("no_port");
  const verify = runtime.verifyListener ?? verifyBridgeListener;
  if (!(await verify(path, account, port, signal))) throw new BridgeConnectError("not_running");
  const probe = runtime.probeBridge ?? probeBridgeLoopback;
  if (!(await probe(port, signal))) throw new BridgeConnectError("not_running");
  try {
    const token = provider === "whatsapp" ? await runtime.loadWhatsAppToken(dir) : await runtime.loadTelegramToken(dir);
    return { port, token };
  } catch {
    throw new BridgeConnectError("token_unavailable");
  }
}

type Deps = {
  agentDir: string;
  providers: readonly Provider[];
  /** The managers of the bridge providers' accounts. */
  bridges(pi: ExtensionAPI, access: ConfigAccess): BridgeAccounts[];
  /** Resolves a bridge's loopback port and API token for push notifications; omitted in tests that do not test notifications. */
  connectEvents?(provider: NotifyProvider, account: string, config: Config, signal?: AbortSignal): Promise<BridgeEndpoint>;
};

// The packages this one replaces for a provider; when one is loaded, this package steps aside for that provider.
const OTHER_PACKAGES: Record<string, { command: string; name: string }> = {
  whatsapp: { command: "whatsapp-setup", name: "pi-whatsapp" },
  telegram: { command: "telegram-setup", name: "pi-tg" },
};

const orEmpty = (f: () => string) => {
  try {
    return f();
  } catch {
    return "";
  }
};

function defaultDeps(): Deps {
  const agentDir = getAgentDir();
  return {
    agentDir,
    providers: [whatsapp, telegram, gmail, asana],
    bridges: (pi, access) => [
      createWhatsAppAccounts(pi, {
        agentDir,
        dataDir: () => orEmpty(() => bridgeDataDir()),
        release: JSON.parse(readFileSync(new URL("../whatsapp-bridge-release.json", import.meta.url), "utf8")) as BridgeRelease,
        platform: process.platform,
        arch: process.arch,
        createSigner: () => createSessionSigner(),
        connect: async (path, account, dataDir) => {
          // Bridges older than --instance report no port: theirs is the default 8080.
          const port = (await bridgeStatus(path, account)).api_port || (account === DEFAULT_ACCOUNT ? 8080 : 0);
          if (!port) throw new Error("its bridge has not run yet");
          return createBridgeClient(await loadBridgeToken(dataDir), { port });
        },
        ...access,
      }),
      createTelegramAccounts(pi, {
        agentDir,
        dataDir: () => orEmpty(() => telegramDataDir()),
        release: JSON.parse(readFileSync(new URL("../telegram-bridge-release.json", import.meta.url), "utf8")) as BridgeRelease,
        platform: process.platform,
        arch: process.arch,
        createSigner: () => createTelegramSigner(),
        connect: async (path, account, dataDir) => {
          const port = (await telegramStatus(path, account)).api_port;
          if (!port) throw new Error("its bridge has no API port yet");
          return createTelegramClient(await loadTelegramToken(dataDir), { port });
        },
        ...access,
      }),
      createGmailAccounts(pi, { agentDir, ...access, env: process.env }),
      createAsanaAccounts(pi, { agentDir, ...access, env: process.env }),
    ],
    connectEvents: (provider, account, cfg, signal) => resolveBridgeEndpoint(provider, account, cfg, signal),
  };
}

export default function (pi: ExtensionAPI): void {
  setup(pi, defaultDeps());
}

export function setup(pi: ExtensionAPI, deps: Deps): void {
  const file = configPath(deps.agentDir);
  let config: Config = EMPTY_CONFIG;
  // Raw file content for CAS: string = file text, null = file absent, undefined = unreadable/unloaded (non-writable).
  let configRaw: string | null | undefined = null;
  let configProblem: string | undefined; // why the file could not be read; the session then runs read-only
  let session: ExtensionContext | undefined; // the latest context, for registering servers after changes
  const managedElsewhere = new Map<string, string>();
  const notifier: Notifier | undefined = deps.connectEvents
    ? createNotifier({
        connect: (provider, account, signal) => deps.connectEvents!(provider, account, config, signal),
        emit: (message) => {
          // Notify-only: never starts a turn, never calls a tool.
          pi.sendMessage(message, { triggerTurn: false });
        },
      })
    : undefined;
  // Calls made by the messaging_* tools; their provider calls skip the read allowlist, which the tools apply themselves.
  const facadeCalls = new Set<string>();
  const registry = createRegistry(deps.providers, {
    toolNames: () => pi.getAllTools().map((t) => t.name),
    config: () => config,
    enabled: (p) => !managedElsewhere.has(p.id),
    usable: (p, account) => bridges.find((b) => b.provider === p.id)?.usable?.(account) ?? true,
  });

  function syncNotifications(): void {
    if (!notifier || !session) return;
    const targets = config.accounts
      .filter(
        (a): a is typeof a & { provider: NotifyProvider } =>
          (a.provider === "whatsapp" || a.provider === "telegram") &&
          a.notifications === true &&
          a.permissions.includes("read") &&
          !managedElsewhere.has(a.provider) &&
          Boolean(config.bridges?.[a.provider]),
      )
      .map((a) => ({
        provider: a.provider,
        account: a.account,
        label: a.label,
        readFrom: a.readFrom,
        bridgePath: config.bridges?.[a.provider],
      }));
    notifier.sync(targets);
  }

  async function refresh(): Promise<void> {
    if (session) {
      syncNotifications();
      for (const bridge of bridges) {
        const accounts = managedElsewhere.has(bridge.provider) ? [] : config.accounts.filter((a) => a.provider === bridge.provider).map((a) => a.account);
        await bridge.register(session, accounts);
      }
      syncNotifications();
    }
    registerTools(pi, registry, facadeCalls, registry.accounts());
  }

  function requireWritable(): string | null {
    if (configProblem !== undefined || configRaw === undefined) {
      throw new Error(`${file} could not be read (${configProblem ?? "unloaded"}); fix or reopen /messaging before saving`);
    }
    return configRaw;
  }

  const access: ConfigAccess = {
    config: () => config,
    async save(next, hooks) {
      const expectedRaw = requireWritable();
      await saveConfig(file, next, { expectedRaw, ...hooks });
      config = next;
      configRaw = serializeConfig(next);
      configProblem = undefined;
      // Apply notification revocations and allowlist changes synchronously before awaiting registrations.
      syncNotifications();
      await refresh();
    },
    async withSnapshot(fn) {
      return runWithConfigSnapshot(file, requireWritable(), fn);
    },
    async withInstanceLock(provider, account, fn) {
      return withInstanceLock(file, provider, account, fn);
    },
    async removeAccount(provider, account) {
      requireWritable();
      const committed = await commitAccountRemoval(file, provider, account);
      config = committed.config;
      configRaw = committed.raw;
      configProblem = undefined;
      syncNotifications();
      await refresh();
    },
    async removeUnusedBridge(provider, deleteBridge, excludeAccount) {
      requireWritable();
      const res = await commitBridgeRemovalIfUnused(file, provider, deleteBridge, { excludeAccount });
      config = res.config;
      configRaw = res.raw;
      configProblem = undefined;
      syncNotifications();
      await refresh();
      return res.deleted;
    },
  };
  const bridges = deps.bridges(pi, access);

  // A provider's server that is not one of its accounts here (an old mcp.json entry, or every
  // server while the config is unreadable) is blocked, so no raw call skips the permissions.
  // A provider another package manages is left to that package.
  function unmanagedServer(toolName: string): { block: true; reason: string } | undefined {
    const provider = deps.providers.find((p) => !managedElsewhere.has(p.id) && toolName.startsWith(`mcp__${p.id}_`));
    if (!provider) return undefined;
    return { block: true, reason: `${toolName} belongs to a ${provider.id} server that is not a connected account of pi-messaging-bridge, so it is blocked. The user can connect or check the account with /messaging.` };
  }
  // Pi lists tools only after loading, so the accounts are known from session_start on.
  registerTools(pi, registry, facadeCalls, []);

  /** Reads the settings file; an unreadable one never grants anything and blocks writes until reloaded cleanly. */
  async function readConfig(): Promise<string | undefined> {
    try {
      const snap = await loadConfigSnapshot(file);
      config = snap.config;
      configRaw = snap.raw;
      configProblem = undefined;
    } catch (error) {
      config = EMPTY_CONFIG;
      configRaw = undefined;
      configProblem = (error as Error).message;
    }
    syncNotifications();
    return configProblem;
  }

  pi.on("session_start", async (_event, ctx) => {
    session = ctx;
    managedElsewhere.clear();
    const commands = new Set(pi.getCommands().map((c) => c.name));
    for (const [provider, other] of Object.entries(OTHER_PACKAGES)) {
      if (commands.has(other.command)) managedElsewhere.set(provider, other.name);
    }
    const problem = await readConfig();
    if (problem) ctx.ui.notify(`${problem}. Restore access to it or repair it: every messaging account is read-only until it is fixed.`, "warning");
    for (const [provider, name] of managedElsewhere) {
      if (config.accounts.some((a) => a.provider === provider)) {
        ctx.ui.notify(`${name} is installed, so this package leaves ${provider} to it. Remove ${name} to manage ${provider} accounts from /messaging.`, "info");
      }
    }
    await refresh();
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    const call = { toolName: event.toolName, input };
    const guarded = protectedToolCall(call, file) ?? bridges.map((b) => b.guard(call)).find(Boolean);
    if (guarded) return { block: true, reason: guarded };
    const target = registry.byTool(event.toolName);
    if (!target) return unmanagedServer(event.toolName);
    const reason = policyBlock(target, input, event.parentToolCallId !== undefined && facadeCalls.has(event.parentToolCallId));
    if (reason) return { block: true, reason };
    // Allowed by the policy: a send still needs the user's approval, verified by the bridge or
    // given in this package's review. A provider without its setup here is never called.
    const manager = bridges.find((b) => b.provider === target.provider.id);
    if (!manager) return { block: true, reason: `${target.provider.id} is not set up by pi-messaging-bridge, so its tools are blocked.` };
    return manager.approve(event, ctx, target.account, target.tool);
  });

  pi.on("session_shutdown", async (event) => {
    notifier?.stop();
    session = undefined;
    for (const bridge of bridges) await bridge.shutdown(event.reason);
  });

  pi.registerCommand("messaging", {
    description: "Messaging accounts: connect or disconnect WhatsApp, Telegram, Gmail and Asana accounts, check them, choose what the model may do, or uninstall",
    handler: async (_args, ctx) => {
      session = ctx;
      const removeConfig = async () => {
        await removeConfigFile(file, { expectedRaw: requireWritable() });
        config = EMPTY_CONFIG;
        configRaw = null;
        configProblem = undefined;
        syncNotifications();
        await refresh();
      };
      const reloadConfig = async () => {
        const problem = await readConfig();
        await refresh();
        return problem;
      };
      const notificationStatus = (provider: Provider["id"], account: string) =>
        notifier && (provider === "whatsapp" || provider === "telegram") ? notifier.status(provider, account) : undefined;
      const restartNotifications = (provider: Provider["id"], account: string) => {
        if (notifier && (provider === "whatsapp" || provider === "telegram")) notifier.retry(provider, account);
      };
      await messagingMenu(ctx, {
        registry,
        bridges,
        managedElsewhere: () => managedElsewhere,
        ...access,
        removeConfig,
        reloadConfig,
        notificationStatus,
        restartNotifications,
      });
    },
  });
}
