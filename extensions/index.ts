import { execFile } from "node:child_process";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { request } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_ACCOUNT, instanceArgs, instanceDir, serverName } from "../src/bridges/instance.ts";
import { createWhatsAppAccounts } from "../src/bridges/whatsapp/accounts.ts";
import { createSessionSigner } from "../src/bridges/whatsapp/approval.ts";
import { bridgeStatus } from "../src/bridges/whatsapp/bridge-cli.ts";
import { createBridgeClient } from "../src/bridges/whatsapp/bridge-client.ts";
import { bridgeDataDir, loadBridgeToken } from "../src/bridges/whatsapp/paths.ts";
import { createTelegramAccounts } from "../src/bridges/telegram/accounts.ts";
import { createAsanaAccounts } from "../src/asana/accounts.ts";
import { createGmailAccounts } from "../src/gmail/accounts.ts";
import { createGmailPoller } from "../src/gmail/notifications.ts";
import { createSlackAccounts, SLACK_SECRETS_DIR, slackAppTokenVariable } from "../src/slack/accounts.ts";
import { createSlackSocketNotifier } from "../src/slack/notifications.ts";
import { slackSecretStore, slackTokenStore } from "../src/slack/oauth.ts";
import { createSessionSigner as createTelegramSigner } from "../src/bridges/telegram/approval.ts";
import { bridgeStatus as telegramStatus } from "../src/bridges/telegram/bridge-cli.ts";
import { createBridgeClient as createTelegramClient } from "../src/bridges/telegram/bridge-client.ts";
import { bridgeDataDir as telegramDataDir, loadBridgeToken as loadTelegramToken } from "../src/bridges/telegram/paths.ts";
import {
  commitAccountRemoval,
  commitBridgeRemovalIfUnused,
  configPath,
  EMPTY_CONFIG,
  hasOtherInstanceLocks,
  loadConfigSnapshot,
  removeConfigFile,
  runWithConfigSnapshot,
  saveConfig,
  serializeConfig,
  withInstanceLock,
  notificationScope,
} from "../src/config.ts";
import { protectedToolCall } from "../src/guard.ts";
import { messagingMenu } from "../src/menu.ts";
import { BridgeConnectError, createNotifier, listRecentChats, NOTIFICATION_CUSTOM_TYPE, renderNotificationMessage } from "../src/notifications.ts";
import { policyBlock } from "../src/policy.ts";
import { asana } from "../src/providers/asana/index.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { knownChannel, slack } from "../src/providers/slack/index.ts";
import { telegram } from "../src/providers/telegram/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import { createRegistry } from "../src/registry.ts";
import { registerTools } from "../src/tools.ts";
import type { BridgeAccounts, ConfigAccess } from "../src/types/bridges.ts";
import type { Config } from "../src/types/config.ts";
import type { BridgeEndpoint, GmailPoller, Notifier, NotifyProvider } from "../src/types/notifications.ts";
import type { FacadeCallContext, Provider, ProviderId } from "../src/types/provider.ts";
import type { SlackSocketNotifier } from "../src/types/slack.ts";
import type { BridgeRelease } from "../src/types/whatsapp.ts";

type BridgeRuntime = {
  whatsappDataDir(): string;
  loadWhatsAppToken(dir: string): Promise<Uint8Array>;
  telegramDataDir(): string;
  loadTelegramToken(dir: string): Promise<Uint8Array>;
  platform?: NodeJS.Platform;
  /** Verifies the peer of an already-established TCP 4-tuple (127.0.0.1:localPort -> 127.0.0.1:port). */
  verifyPeer?(bridgePath: string, account: string, port: number, localPort: number, signal?: AbortSignal): Promise<boolean>;
  probeBridge?(port: number, connectSocket: (signal: AbortSignal) => Promise<Socket>, signal?: AbortSignal): Promise<boolean>;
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

async function verifyDarwinPeer(bridgePath: string, account: string, port: number, localPort: number, uid: number, signal?: AbortSignal): Promise<boolean> {
  // Look up the peer endpoint matching our exact established TCP 4-tuple: 127.0.0.1:port->127.0.0.1:localPort.
  const want = `n127.0.0.1:${port}->127.0.0.1:${localPort}`;
  const myPid = String(process.pid);
  const out = await runProcess("lsof", ["-nP", `-iTCP@127.0.0.1:${localPort}`, "-sTCP:ESTABLISHED", "-F", "pun"], signal);
  const matches: { pid: string; uid: number }[] = [];
  let curPid: string | undefined;
  let curUid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) {
      curPid = line.slice(1);
      curUid = undefined;
    } else if (line.startsWith("u")) {
      curUid = Number(line.slice(1));
    } else if (line === want && curPid && curPid !== myPid && Number.isInteger(curUid)) {
      matches.push({ pid: curPid, uid: curUid! });
    }
  }
  if (matches.length !== 1 || matches[0].uid !== uid) return false;
  const pid = matches[0].pid;
  // Require BOTH OS-derived executable image identity (first txt mapping) AND exact instance arguments.
  const txtOut = await runProcess("lsof", ["-nP", "-a", "-p", pid, "-d", "txt", "-Fn"], signal);
  const txtLines = txtOut.split("\n");
  let imagePath: string | undefined;
  for (let i = 0; i < txtLines.length - 1; i++) {
    if (txtLines[i] === "ftxt" && txtLines[i + 1].startsWith("n")) {
      imagePath = txtLines[i + 1].slice(1);
      break;
    }
  }
  if (!imagePath) return false;
  const [realImage, realBridge] = await Promise.all([realpath(imagePath), realpath(bridgePath)]);
  if (realImage !== realBridge) return false;
  const cmdline = (await runProcess("ps", ["-ww", "-o", "args=", "-p", pid], signal)).trim();
  const suffix = [...instanceArgs(account), "bridge"].join(" ");
  return cmdline === `${bridgePath} ${suffix}` || cmdline === `${realBridge} ${suffix}`;
}

async function verifyLinuxPeer(bridgePath: string, account: string, port: number, localPort: number, uid: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  if (signal?.aborted) return false;
  const tcp = await readFile("/proc/net/tcp", "utf8");
  const localHex = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const remHex = `0100007F:${localPort.toString(16).toUpperCase().padStart(4, "0")}`;
  const inodes: string[] = [];
  for (const line of tcp.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    // State 01 = TCP_ESTABLISHED; server side has local=port, rem=localPort.
    if (cols[1] === localHex && cols[2] === remHex && cols[3] === "01") {
      if (Number(cols[7]) !== uid) return false;
      inodes.push(cols[9]);
    }
  }
  if (inodes.length !== 1) return false;
  const needle = `socket:[${inodes[0]}]`;
  const realBridge = await realpath(bridgePath);
  const expectedArgs = [...instanceArgs(account), "bridge"];
  const myPid = String(process.pid);
  for (const entry of await readdir("/proc")) {
    if (signal?.aborted || Date.now() >= deadline) return false;
    if (!/^\d+$/.test(entry) || entry === myPid) continue;
    const fds = await readdir(`/proc/${entry}/fd`).catch(() => [] as string[]);
    let owns = false;
    for (const fd of fds) {
      if (signal?.aborted || Date.now() >= deadline) return false;
      const link = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => "");
      if (link === needle) {
        owns = true;
        break;
      }
    }
    if (!owns) continue;
    // Require OS-derived /proc/<pid>/exe image identity (never fall back to spoofable argv[0]).
    const exe = await readlink(`/proc/${entry}/exe`).catch(() => "");
    if (!exe) return false;
    const realExe = await realpath(exe).catch(() => exe);
    if (realExe !== realBridge) return false;
    const rawCmd = await readFile(`/proc/${entry}/cmdline`).catch(() => Buffer.alloc(0));
    const argv = rawCmd.toString("utf8").split("\0");
    if (argv.at(-1) === "") argv.pop();
    return argv.length === expectedArgs.length + 1 && expectedArgs.every((a, i) => argv[i + 1] === a);
  }
  return false;
}

/**
 * Verifies at the OS level that the peer of an already-established loopback TCP connection
 * (127.0.0.1:localPort -> 127.0.0.1:port) is THIS user's configured bridge executable image
 * running with the exact instance arguments.
 */
export async function verifyEstablishedPeer(
  bridgePath: string,
  account: string,
  port: number,
  localPort: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || process.getuid === undefined) return false;
  const uid = process.getuid();
  try {
    if (process.platform === "darwin") return await verifyDarwinPeer(bridgePath, account, port, localPort, uid, signal);
    if (process.platform === "linux") return await verifyLinuxPeer(bridgePath, account, port, localPort, uid, signal);
    return false;
  } catch {
    return false;
  }
}

function dialLoopback(port: number, signal?: AbortSignal): Promise<Socket> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(socket);
      }
    };
    const onAbort = () => done(new Error("aborted"));
    const onConnect = () => done();
    const onError = (err: Error) => done(err);
    const timer = setTimeout(() => done(new Error("timeout")), PROBE_TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

/**
 * Opens a TCP socket to 127.0.0.1:<port> and verifies its established peer identity BEFORE any
 * HTTP bytes (including the bearer token) are written to the socket. Keeps an error listener
 * attached through async verification so a mid-verify TCP reset never emits an unhandled error.
 */
export async function connectVerifiedSocket(
  bridgePath: string,
  account: string,
  port: number,
  signal?: AbortSignal,
  verifyPeer: (bridgePath: string, account: string, port: number, localPort: number, signal?: AbortSignal) => Promise<boolean> = verifyEstablishedPeer,
): Promise<Socket> {
  const socket = await dialLoopback(port, signal);
  let socketError: Error | undefined;
  const onError = (err: Error) => {
    socketError = err;
  };
  socket.on("error", onError);
  try {
    const localPort = socket.localPort;
    if (!localPort || socketError || socket.destroyed) {
      socket.destroy();
      throw new BridgeConnectError("not_running");
    }
    // Wait briefly if the bridge's accept loop has not yet installed the established peer fd.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (socketError || signal?.aborted || socket.destroyed) {
        socket.destroy();
        throw new BridgeConnectError("not_running");
      }
      if (await verifyPeer(bridgePath, account, port, localPort, signal)) {
        if (socketError || signal?.aborted || socket.destroyed) {
          socket.destroy();
          throw new BridgeConnectError("not_running");
        }
        return socket;
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 20));
    }
    socket.destroy();
    throw new BridgeConnectError("not_running");
  } catch (error) {
    socket.destroy();
    if (error instanceof BridgeConnectError) throw error;
    throw new BridgeConnectError("not_running");
  }
}

async function probeRequest(
  port: number,
  connectSocket: (signal: AbortSignal) => Promise<Socket>,
  headers: Record<string, string>,
  expectedStatus: number,
  signal?: AbortSignal,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let verifiedSocket: Socket;
  try {
    verifiedSocket = await connectSocket(probeSignal);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      verifiedSocket.destroy();
      resolve(ok);
    };
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/api/status",
        headers: { Host: `127.0.0.1:${port}`, ...headers },
        agent: undefined,
        createConnection: () => verifiedSocket,
        signal: probeSignal,
        timeout: timeoutMs,
      },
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
    // Explicit deadline: Node does not arm socket timeouts on preconnected createConnection sockets.
    const deadlineTimer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs);
    deadlineTimer.unref?.();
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
 * 403 with browser Origin, strict no-store/nosniff JSON error) over peer-verified sockets.
 */
export async function probeBridgeLoopback(
  port: number,
  connectSocket: (signal: AbortSignal) => Promise<Socket>,
  signal?: AbortSignal,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (!(await probeRequest(port, connectSocket, {}, 401, signal, timeoutMs))) return false;
  if (signal?.aborted) return false;
  return probeRequest(port, connectSocket, { Origin: "http://invalid.localhost" }, 403, signal, timeoutMs);
}

/**
 * Resolves a running bridge's loopback port, token, and transport-bound socket verifier for push
 * notifications. Fails closed with unsupported_platform on OSes that cannot verify loopback peers.
 */
export async function resolveBridgeEndpoint(
  provider: NotifyProvider,
  account: string,
  cfg: Config,
  signal?: AbortSignal,
  runtime: BridgeRuntime = DEFAULT_BRIDGE_RUNTIME,
): Promise<BridgeEndpoint> {
  const platform = runtime.platform ?? process.platform;
  if (!runtime.verifyPeer && platform !== "darwin" && platform !== "linux") {
    throw new BridgeConnectError("unsupported_platform");
  }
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
  const connectSocket = (s: AbortSignal) => connectVerifiedSocket(path, account, port, s, runtime.verifyPeer ?? verifyEstablishedPeer);
  const probe = runtime.probeBridge ?? probeBridgeLoopback;
  if (!(await probe(port, connectSocket, signal))) throw new BridgeConnectError("not_running");
  try {
    const token = provider === "whatsapp" ? await runtime.loadWhatsAppToken(dir) : await runtime.loadTelegramToken(dir);
    return { port, token, connectSocket };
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
  /** Poll interval for Gmail notifications (defaults to 5 minutes; shortened in tests). */
  gmailPollIntervalMs?: number;
  /** A lock file beside a bridge instance's data directory, shared by every Pi profile of this OS user; omitted in tests. */
  instanceLockPath?(provider: ProviderId, account: string): string | undefined;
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

/** `<instance data dir>.pi-messaging-bridge.lock`: outside the directory a purge deletes, identical across Pi profiles. */
export function bridgeInstanceLockPath(provider: ProviderId, account: string, runtime: BridgeRuntime = DEFAULT_BRIDGE_RUNTIME): string | undefined {
  if (provider !== "whatsapp" && provider !== "telegram") return undefined;
  // Fails closed: an unresolvable data directory throws rather than skipping the cross-profile lock.
  const dir = instanceDir(provider === "whatsapp" ? runtime.whatsappDataDir() : runtime.telegramDataDir(), account);
  return `${dir}.pi-messaging-bridge.lock`;
}

function defaultDeps(): Deps {
  const agentDir = getAgentDir();
  return {
    agentDir,
    instanceLockPath: (provider, account) => bridgeInstanceLockPath(provider, account),
    providers: [whatsapp, telegram, gmail, asana, slack],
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
      createGmailAccounts({ agentDir, ...access, env: process.env }),
      createAsanaAccounts(pi, { agentDir, ...access, env: process.env }),
      createSlackAccounts({ agentDir, ...access, env: process.env }),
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
  let notifyConfig: Config = EMPTY_CONFIG;
  // Raw file content for CAS: string = file text, null = file absent, undefined = unreadable/unloaded (non-writable).
  let configRaw: string | null | undefined = null;
  let configProblem: string | undefined; // why the file could not be read; the session then runs read-only
  let session: ExtensionContext | undefined; // the latest context, for registering servers after changes
  let configWatcher: FSWatcher | undefined;
  const managedElsewhere = new Map<string, string>();
  const notifier: Notifier | undefined = deps.connectEvents
    ? createNotifier({
        connect: (provider, account, signal) => deps.connectEvents!(provider, account, notifyConfig, signal),
        emit: (message) => {
          // Notify-only: never starts a turn, never calls a tool.
          pi.sendMessage(message, { triggerTurn: false });
        },
        beforeRead: () => syncNotificationsFromDisk(),
      })
    : undefined;
  const gmailPoller: GmailPoller = createGmailPoller({
    call: (account, tool, args, signal) => {
      const manager = bridges.find((b) => b.provider === "gmail");
      if (!manager?.call || !session) return Promise.reject(new Error("Gmail is not configured."));
      return manager.call(session, account, tool, args, signal);
    },
    emit: (message) => {
      // Notify-only: never starts a turn, never calls a tool.
      pi.sendMessage(message, { triggerTurn: false });
    },
    beforeRead: () => syncNotificationsFromDisk(),
    intervalMs: deps.gmailPollIntervalMs,
  });
  const slackSecrets = slackSecretStore(join(deps.agentDir, SLACK_SECRETS_DIR));
  const slackTokens = slackTokenStore(join(deps.agentDir, SLACK_SECRETS_DIR));
  const slackNotifier: SlackSocketNotifier = createSlackSocketNotifier({
    getAppToken: async (account) => {
      const fromEnv = process.env[slackAppTokenVariable(account)];
      if (fromEnv) return fromEnv;
      const clientId = notifyConfig.accounts.find((a) => a.provider === "slack" && a.account === account)?.clientId;
      if (!clientId) return undefined;
      return (await slackSecrets.secretFor(account, clientId))?.appToken;
    },
    getIdentity: async (account) => {
      const clientId = notifyConfig.accounts.find((a) => a.provider === "slack" && a.account === account)?.clientId;
      if (!clientId) return undefined;
      const tok = await slackTokens.tokenFor(account, clientId);
      return tok ? { teamId: tok.teamId, userId: tok.userId } : undefined;
    },
    resolveChannel: async (account, channelId) => knownChannel(serverName("slack", account), channelId)?.name,
    emit: (message) => {
      // Notify-only: never starts a turn, never calls a tool.
      pi.sendMessage(message, { triggerTurn: false });
    },
    beforeRead: () => syncNotificationsFromDisk(),
  });
  // Calls made by the messaging_* tools (carrying dispatch-time readFrom context for single-conversation writes).
  const facadeCalls = new Map<string, FacadeCallContext>();
  const registry = createRegistry(deps.providers, {
    // Pi keeps withdrawn MCP tool definitions with exposure: "hidden"; exclude them from availability checks.
    toolNames: () => pi.getAllTools().filter((t) => (t as { exposure?: string }).exposure !== "hidden").map((t) => t.name),
    config: () => config,
    enabled: (p) => !managedElsewhere.has(p.id),
    usable: (p, account) => bridges.find((b) => b.provider === p.id)?.usable?.(account) ?? true,
  });

  function syncNotifications(source: Config = config): void {
    notifyConfig = source;
    if (!session) return;
    if (notifier) {
      const targets = source.accounts
        .filter(
          (a): a is typeof a & { provider: NotifyProvider } =>
            (a.provider === "whatsapp" || a.provider === "telegram") &&
            a.notifications === true &&
            a.permissions.includes("read") &&
            !managedElsewhere.has(a.provider) &&
            Boolean(source.bridges?.[a.provider]),
        )
        .map((a) => ({
          provider: a.provider,
          account: a.account,
          label: a.label,
          // The notifier reads and notifies only within this scope: Read only from, narrowed by Notify only from.
          readFrom: notificationScope(a),
          bridgePath: source.bridges?.[a.provider],
        }));
      notifier.sync(targets);
    }
    const gmailBridge = bridges.find((b) => b.provider === "gmail");
    const gmailTargets = source.accounts
      .filter(
        (a): a is typeof a & { provider: "gmail" } =>
          a.provider === "gmail" &&
          a.notifications === true &&
          a.permissions.includes("read") &&
          Boolean(gmailBridge?.call) &&
          (gmailBridge?.usable?.(a.account) ?? true),
      )
      .map((a) => ({
        provider: "gmail" as const,
        account: a.account,
        label: a.label,
        readFrom: notificationScope(a),
      }));
    gmailPoller.sync(gmailTargets);
    const slackBridge = bridges.find((b) => b.provider === "slack");
    const slackTargets = source.accounts
      .filter(
        (a): a is typeof a & { provider: "slack" } =>
          a.provider === "slack" &&
          a.notifications === true &&
          a.permissions.includes("read") &&
          Boolean(slackBridge?.call) &&
          (slackBridge?.usable?.(a.account) ?? true),
      )
      .map((a) => ({
        provider: "slack" as const,
        account: a.account,
        label: a.label,
        readFrom: notificationScope(a),
      }));
    slackNotifier.sync(slackTargets);
  }

  /**
   * Single-flight serialized disk sync for notifications: prevents out-of-order reads from
   * applying an older snapshot over a newer one, without touching /messaging's CAS snapshot.
   */
  let diskSyncInFlight: Promise<void> | undefined;
  let diskSyncDirty = false;
  function syncNotificationsFromDisk(): Promise<void> {
    if (!session) return Promise.resolve();
    diskSyncDirty = true;
    if (!diskSyncInFlight) {
      diskSyncInFlight = (async () => {
        try {
          while (diskSyncDirty && session) {
            diskSyncDirty = false;
            try {
              const snap = await loadConfigSnapshot(file);
              syncNotifications(snap.config);
            } catch {
              // Unreadable or corrupt settings file fails closed for notifications too.
              syncNotifications(EMPTY_CONFIG);
            }
          }
        } finally {
          diskSyncInFlight = undefined;
        }
      })();
    }
    return diskSyncInFlight;
  }

  function startConfigWatcher(): void {
    if (configWatcher) return;
    const targetName = basename(file);
    try {
      configWatcher = watch(dirname(file), (_event, name) => {
        if (!name || name === targetName) void syncNotificationsFromDisk();
      });
      configWatcher.on("error", () => {
        configWatcher?.close();
        configWatcher = undefined;
      });
      configWatcher.unref?.();
    } catch {
      // beforeRead still enforces revocations deterministically on every read and emission.
    }
  }

  async function refresh(): Promise<void> {
    if (session) {
      for (const bridge of bridges) {
        const accounts = managedElsewhere.has(bridge.provider) ? [] : config.accounts.filter((a) => a.provider === bridge.provider).map((a) => a.account);
        await bridge.register(session, accounts);
      }
      // Sync notifications from latest on-disk state so an external change during registration is never overwritten by a stale snapshot.
      await syncNotificationsFromDisk();
    }
    registerTools(pi, registry, facadeCalls, registry.accounts(), directCall);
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
    async reload() {
      const problem = await readConfig();
      await refresh();
      return problem;
    },
    async withSnapshot(fn) {
      return runWithConfigSnapshot(file, requireWritable(), fn);
    },
    async withInstanceLock(provider, account, fn) {
      return withInstanceLock(file, provider, account, fn, { physicalLockPath: deps.instanceLockPath?.(provider, account) });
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
    hasOtherInstanceLocks(provider, excludeAccount) {
      return hasOtherInstanceLocks(file, provider, excludeAccount);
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
  const directCall = async (
    ctx: ExtensionContext,
    target: { provider: Provider; account: string },
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const manager = bridges.find((b) => b.provider === target.provider.id);
    if (!manager?.call) throw new Error(`${target.provider.id} does not support direct calls.`);
    return manager.call(ctx, target.account, tool, args, signal);
  };

  // Pi lists tools only after loading, so the accounts are known from session_start on.
  registerTools(pi, registry, facadeCalls, [], directCall);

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
    // Start watching before reading config so no external change between initial read and registration is missed.
    startConfigWatcher();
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
    const inFacade = event.parentToolCallId !== undefined && facadeCalls.has(event.parentToolCallId);
    const facadeContext = event.parentToolCallId !== undefined ? facadeCalls.get(event.parentToolCallId) : undefined;
    const reason = policyBlock(target, input, inFacade, facadeContext);
    if (reason) return { block: true, reason };
    // Allowed by the policy: a send still needs the user's approval, verified by the bridge or
    // given in this package's review. A provider without its setup here is never called.
    const manager = bridges.find((b) => b.provider === target.provider.id);
    if (!manager) return { block: true, reason: `${target.provider.id} is not set up by pi-messaging-bridge, so its tools are blocked.` };
    return manager.approve(event, ctx, target.account, target.tool);
  });

  pi.on("session_shutdown", async (event) => {
    configWatcher?.close();
    configWatcher = undefined;
    notifier?.stop();
    gmailPoller.stop();
    slackNotifier.stop();
    session = undefined;
    for (const bridge of bridges) await bridge.shutdown(event.reason);
  });

  pi.registerMessageRenderer(NOTIFICATION_CUSTOM_TYPE, renderNotificationMessage);

  pi.registerCommand("messaging", {
    description: "Messaging accounts: connect or disconnect WhatsApp, Telegram, Gmail, Asana and Slack accounts, check them, choose what the model may do, or uninstall",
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
        provider === "gmail"
          ? gmailPoller.status(account)
          : provider === "slack"
            ? slackNotifier.status(account)
            : notifier && (provider === "whatsapp" || provider === "telegram")
              ? notifier.status(provider, account)
              : undefined;
      const restartNotifications = (provider: Provider["id"], account: string) => {
        if (notifier && (provider === "whatsapp" || provider === "telegram")) notifier.retry(provider, account);
      };
      // The chat picker reads the recent chats over the same verified loopback connection as notifications.
      const connectEvents = deps.connectEvents;
      const recentChats = connectEvents
        ? async (provider: Provider["id"], account: string, ids?: readonly string[]) => {
            if (provider !== "whatsapp" && provider !== "telegram") return [];
            const signal = AbortSignal.timeout(30_000);
            return listRecentChats(await connectEvents(provider, account, config, signal), provider, 100, signal, ids);
          }
        : undefined;
      await messagingMenu(ctx, {
        registry,
        bridges,
        managedElsewhere: () => managedElsewhere,
        ...access,
        removeConfig,
        reloadConfig,
        notificationStatus,
        restartNotifications,
        recentChats,
      });
    },
  });
}
