import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AccountConfig, AccountSettings, BridgePaths, Config, SaveConfigOptions } from "./types/config.ts";
import type { Operation, ProviderId } from "./types/provider.ts";

export const PROVIDER_IDS = ["whatsapp", "telegram", "gmail", "asana", "slack"] as const;
export const OPERATIONS = ["read", "send", "draft", "mark_read", "labels"] as const;

// The bridges' instance-name rule: an account name is also a whatsapp-mcp/tg-mcp instance.
const ACCOUNT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BRIDGE_PROVIDERS = ["whatsapp", "telegram"];
const NOTIFY_PROVIDERS = ["whatsapp", "telegram", "gmail", "slack"];
const REQUIRED_KEYS = ["account", "permissions", "provider"];
const OPTIONAL_KEYS = ["label", "readFrom", "clientId", "notifications", "notifyFrom"];
// Configs written before the send allowlist was removed; the field is dropped on load.
const LEGACY_KEYS = ["sendTo"];
const MAX_LIST = 500;

export const EMPTY_CONFIG: Config = { version: 1, accounts: [] };
/** What an account may do until the user grants more. */
export const READ_ONLY: AccountSettings = { permissions: ["read"] };

export function configPath(agentDir: string): string {
  return join(agentDir, "pi-messaging-bridge.json");
}

/** Reads this extension's settings together with the raw file content (or null if missing) for compare-and-swap saves. */
export async function loadConfigSnapshot(path: string): Promise<{ config: Config; raw: string | null }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: EMPTY_CONFIG, raw: null };
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const problem = configProblem(value);
  if (problem) throw new Error(`${path} is not a valid pi-messaging-bridge config (${problem})`);
  const config = value as Config;
  for (const account of config.accounts) for (const key of LEGACY_KEYS) delete (account as Record<string, unknown>)[key];
  return { config, raw: text };
}

/** Reads this extension's settings. A missing file means no account has more than read access. */
export async function loadConfig(path: string): Promise<Config> {
  return (await loadConfigSnapshot(path)).config;
}

/** Formats a validated config exactly as saveConfig writes it. */
export const serializeConfig = (config: Config): string => `${JSON.stringify(config, null, 2)}\n`;

const LOCK_TIMEOUT_MS = 5_000;

async function readRawIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Fail-closed cross-process lock: never unlinks another holder's lockfile, so a paused owner or
// concurrent contenders can never break a live lock and commit twice against one snapshot.
async function withLockFile<T>(lockPath: string, label: string, fn: () => Promise<T>, lockTimeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(nonce, "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await rm(lockPath, { force: true }).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error(`${label} is locked by another session (lock file: ${lockPath}); wait and try again, or remove the lock file if no other Pi session is running`);
      }
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)));
    }
  }
  try {
    return await fn();
  } finally {
    const current = await readRawIfExists(lockPath).catch(() => null);
    if (current === nonce) await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

async function withConfigLock<T>(path: string, fn: () => Promise<T>, lockTimeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
  return withLockFile(`${path}.lock`, path, fn, lockTimeoutMs);
}

const instanceLockPath = (configFile: string, provider: ProviderId, account: string) => `${configFile}.${provider}-${account}.lock`;

async function tryCreateLockFile(lockPath: string, nonce: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, "wx", 0o600);
    try {
      await handle.writeFile(nonce, "utf8");
    } catch (writeErr) {
      await handle.close().catch(() => undefined);
      await rm(lockPath, { force: true }).catch(() => undefined);
      throw writeErr;
    }
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Reserves one (provider, account) instance across processes during connect, disconnect or uninstall.
 * Lock acquisition runs inside withConfigLock so admission of new connectors is strictly serialized
 * with commitBridgeRemovalIfUnused's lock check and bridge deletion.
 */
export async function withInstanceLock<T>(
  configFile: string,
  provider: ProviderId,
  account: string,
  fn: () => Promise<T>,
  options?: { lockTimeoutMs?: number; physicalLockPath?: string },
): Promise<T> {
  // Pi profiles (--agent-dir) have separate settings files but share one bridge instance per OS user:
  // serialize on a lock beside the instance's data directory first (never inside it, since purge deletes it).
  if (options?.physicalLockPath) {
    const { physicalLockPath, ...rest } = options;
    return withLockFile(physicalLockPath, `The ${provider} account "${account}"`, () => withInstanceLock(configFile, provider, account, fn, rest), options.lockTimeoutMs);
  }
  const lockPath = instanceLockPath(configFile, provider, account);
  const nonce = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
  const timeoutMs = options?.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = Math.max(1, deadline - Date.now());
    const acquired = await withConfigLock(configFile, () => tryCreateLockFile(lockPath, nonce), remaining);
    if (acquired) break;
    if (Date.now() >= deadline) {
      throw new Error(`${provider} account "${account}" is locked by another session (lock file: ${lockPath}); wait and try again, or remove the lock file if no other Pi session is running`);
    }
    await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)));
  }
  try {
    return await fn();
  } finally {
    const current = await readRawIfExists(lockPath).catch(() => null);
    if (current === nonce) await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

/** Checks whether any other instance lock for provider exists in the config directory; fails closed on read errors. */
export async function hasOtherInstanceLocks(configFile: string, provider: ProviderId, excludeAccount?: string): Promise<boolean> {
  const prefix = `${basename(configFile)}.${provider}-`;
  const exclude = excludeAccount ? basename(instanceLockPath(configFile, provider, excludeAccount)) : undefined;
  let entries: string[];
  try {
    entries = await readdir(dirname(configFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return entries.some((name) => name.startsWith(prefix) && name.endsWith(".lock") && name !== exclude);
}

async function writeAtomic(path: string, next: Config): Promise<string> {
  const serialized = serializeConfig(next);
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, serialized, { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
    return serialized;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Removes one account against the latest on-disk config under the config lock. Callers hold
 * withInstanceLock for that account, so unrelated concurrent additions to other accounts are preserved.
 */
export async function commitAccountRemoval(
  path: string,
  provider: ProviderId,
  account: string,
  options?: { lockTimeoutMs?: number },
): Promise<{ config: Config; raw: string | null }> {
  return withConfigLock(
    path,
    async () => {
      const snap = await loadConfigSnapshot(path);
      const next = withoutAccount(snap.config, provider, account);
      const problem = configProblem(next);
      if (problem) throw new Error(`refusing to save an invalid config: ${problem}`);
      if (snap.raw === null && next.accounts.length === 0 && !next.bridges) return { config: next, raw: null };
      const raw = await writeAtomic(path, next);
      return { config: next, raw };
    },
    options?.lockTimeoutMs,
  );
}

/**
 * Deletes a provider's downloaded bridge and forgets its path ONLY when no accounts of that
 * provider remain on disk and no other instance lock for that provider is active.
 */
export async function commitBridgeRemovalIfUnused(
  path: string,
  provider: keyof BridgePaths,
  deleteBridge: () => Promise<void>,
  options?: { excludeAccount?: string; lockTimeoutMs?: number },
): Promise<{ config: Config; raw: string | null; deleted: boolean }> {
  return withConfigLock(
    path,
    async () => {
      const snap = await loadConfigSnapshot(path);
      if (snap.config.accounts.some((a) => a.provider === provider) || (await hasOtherInstanceLocks(path, provider, options?.excludeAccount))) {
        return { config: snap.config, raw: snap.raw, deleted: false };
      }
      await deleteBridge();
      const next = withBridge(snap.config, provider, undefined);
      if (snap.raw === null && !snap.config.bridges?.[provider]) return { config: next, raw: null, deleted: true };
      const raw = await writeAtomic(path, next);
      return { config: next, raw, deleted: true };
    },
    options?.lockTimeoutMs,
  );
}

function assertSnapshot(path: string, current: string | null, expectedRaw: string | null): void {
  if (current !== expectedRaw) {
    throw new Error(`${path} was changed by another session; reopen /messaging and try again`);
  }
}

/** Runs work while holding the cross-process config lock only if the file still matches expectedRaw. */
export async function runWithConfigSnapshot<T>(path: string, expectedRaw: string | null, fn: () => Promise<T>, options?: { lockTimeoutMs?: number }): Promise<T> {
  return withConfigLock(
    path,
    async () => {
      assertSnapshot(path, await readRawIfExists(path), expectedRaw);
      return fn();
    },
    options?.lockTimeoutMs,
  );
}

/** Deletes the settings file under the cross-process lock, checking expectedRaw when given. */
export async function removeConfigFile(path: string, options?: { expectedRaw?: string | null; lockTimeoutMs?: number }): Promise<void> {
  await withConfigLock(
    path,
    async () => {
      if (options && "expectedRaw" in options) {
        assertSnapshot(path, await readRawIfExists(path), options.expectedRaw ?? null);
      }
      await rm(path, { force: true });
    },
    options?.lockTimeoutMs,
  );
}

/** Writes the settings atomically under a cross-process lock, readable only by the user. The file never holds secrets. */
export async function saveConfig(path: string, config: Config, options?: SaveConfigOptions): Promise<void> {
  const problem = configProblem(config);
  if (problem) throw new Error(`refusing to save an invalid config: ${problem}`);
  await withConfigLock(
    path,
    async () => {
      if (options && "expectedRaw" in options) {
        assertSnapshot(path, await readRawIfExists(path), options.expectedRaw ?? null);
      }
      let beforeRan = false;
      if (options?.beforeCommit) {
        await options.beforeCommit();
        beforeRan = true;
      }
      const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, serializeConfig(config), { mode: 0o600, flag: "wx" });
        await rename(tmp, path);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined);
        if (beforeRan && options?.rollback) {
          try {
            await options.rollback();
          } catch (undo) {
            throw new Error(`${(error as Error).message} (rollback failed: ${(undo as Error).message})`);
          }
        }
        throw error;
      }
      if (options?.afterCommit) await options.afterCommit();
    },
    options?.lockTimeoutMs,
  );
}

export function accountSettings(config: Config, provider: ProviderId, account: string): AccountSettings {
  const entry = config.accounts.find((a) => a.provider === provider && a.account === account);
  return entry ? { permissions: entry.permissions, readFrom: entry.readFrom } : READ_ONLY;
}

/** Returns a copy of the config with one account's entry replaced or added. */
/** The chats an account's notifications may come from (and be read for): Read only from, narrowed by Notify only from. */
export function notificationScope(entry: Pick<AccountConfig, "readFrom" | "notifyFrom">): string[] | undefined {
  if (!entry.notifyFrom) return entry.readFrom;
  return entry.readFrom ? entry.notifyFrom.filter((id) => entry.readFrom!.includes(id)) : entry.notifyFrom;
}

export function withAccount(config: Config, entry: AccountConfig): Config {
  const others = config.accounts.filter((a) => !(a.provider === entry.provider && a.account === entry.account));
  return { ...config, accounts: [...others, entry] };
}

/** Returns a copy of the config without one account. */
export function withoutAccount(config: Config, provider: ProviderId, account: string): Config {
  return { ...config, accounts: config.accounts.filter((a) => !(a.provider === provider && a.account === account)) };
}

/** Returns a copy of the config with a bridge path set, or removed when path is undefined. */
export function withBridge(config: Config, provider: keyof BridgePaths, path: string | undefined): Config {
  const bridges = { ...config.bridges, [provider]: path };
  if (path === undefined) delete bridges[provider];
  const { bridges: _old, ...rest } = config;
  return Object.keys(bridges).length ? { ...rest, bridges } : rest;
}

/** Whether value looks like a Google OAuth Client ID. */
export function isGoogleClientId(value: string): boolean {
  return value.length <= 200 && /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(value);
}

/** Whether value looks like an Asana OAuth Client ID (numeric GID). */
export function isAsanaClientId(value: string): boolean {
  return /^[0-9]{5,64}$/.test(value);
}

/** Whether value looks like a Slack OAuth Client ID (digits.digits). */
export function isSlackClientId(value: string): boolean {
  return value.length <= 80 && /^[0-9]{4,32}\.[0-9]{4,32}$/.test(value);
}

/** Whether value looks like a Slack App-Level Token (xapp-...) for Socket Mode. */
export function isSlackAppToken(value: string): boolean {
  return /^xapp-[A-Za-z0-9-]{20,300}$/.test(value);
}

/** Whether name can be an account name (and so a bridge instance name). */
export function isAccountName(name: string): boolean {
  return name.length <= 32 && ACCOUNT_NAME.test(name);
}

function configProblem(value: unknown): string | undefined {
  const keys = isObject(value) ? Object.keys(value).sort().join() : "";
  if (!isObject(value) || (keys !== "accounts,version" && keys !== "accounts,bridges,version") || value.version !== 1 || !Array.isArray(value.accounts)) {
    return "expected { version: 1, accounts: [...], bridges?: {...} }";
  }
  if (value.bridges !== undefined) {
    const bridges = value.bridges;
    if (!isObject(bridges) || !Object.entries(bridges).every(([k, v]) => BRIDGE_PROVIDERS.includes(k) && typeof v === "string" && v.length <= 4096 && isAbsolute(v))) {
      return "bridges must map whatsapp and telegram to absolute paths";
    }
  }
  const seen = new Set<string>();
  for (const [i, account] of value.accounts.entries()) {
    const problem = accountProblem(account);
    if (problem) return `accounts[${i}]: ${problem}`;
    const key = `${account.provider}/${account.account}`;
    if (seen.has(key)) return `accounts[${i}]: duplicate ${key}`;
    seen.add(key);
  }
  return undefined;
}

function accountProblem(value: unknown): string | undefined {
  if (!isObject(value)) return "not an object";
  const keys = Object.keys(value);
  if (!REQUIRED_KEYS.every((k) => keys.includes(k)) || !keys.every((k) => REQUIRED_KEYS.includes(k) || OPTIONAL_KEYS.includes(k) || LEGACY_KEYS.includes(k))) {
    return `fields must be ${REQUIRED_KEYS.join(", ")} and optionally ${OPTIONAL_KEYS.join(", ")}`;
  }
  if (!PROVIDER_IDS.includes(value.provider as ProviderId)) return "unknown provider";
  if (typeof value.account !== "string" || !isAccountName(value.account)) return "account must be 1-32 lowercase letters and digits, optionally separated by single hyphens";
  if (value.label !== undefined && (typeof value.label !== "string" || value.label.length > 100)) return "label must be a short string";
  const permissions = value.permissions;
  if (!Array.isArray(permissions) || new Set(permissions).size !== permissions.length || !permissions.every((p) => OPERATIONS.includes(p as Operation))) {
    return `permissions must be distinct values of ${OPERATIONS.join(", ")}`;
  }
  if (value.readFrom !== undefined && !isStringList(value.readFrom)) return "readFrom must be a list of non-empty strings";
  if (value.clientId !== undefined) {
    const valid =
      typeof value.clientId === "string" &&
      ((value.provider === "gmail" && isGoogleClientId(value.clientId)) ||
        (value.provider === "asana" && isAsanaClientId(value.clientId)) ||
        (value.provider === "slack" && isSlackClientId(value.clientId)));
    if (!valid) return "clientId must be a Google OAuth Client ID (Gmail), Asana Client ID (Asana) or Slack Client ID (Slack)";
  }
  if (value.notifications !== undefined && (typeof value.notifications !== "boolean" || !NOTIFY_PROVIDERS.includes(value.provider as string))) {
    return "notifications must be true or false, for WhatsApp, Telegram, Gmail and Slack accounts only";
  }
  if (value.notifyFrom !== undefined && (!isStringList(value.notifyFrom) || !NOTIFY_PROVIDERS.includes(value.provider as string))) {
    return "notifyFrom must be a list of non-empty strings, for WhatsApp, Telegram, Gmail and Slack accounts only";
  }
  return undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_LIST && value.every((s) => typeof s === "string" && s.trim() !== "" && s.length <= 320);
