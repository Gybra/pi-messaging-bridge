import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { AccountConfig, AccountSettings, BridgePaths, Config } from "./types/config.ts";
import type { Operation, ProviderId } from "./types/provider.ts";

export const PROVIDER_IDS = ["whatsapp", "telegram", "gmail", "asana"] as const;
export const OPERATIONS = ["read", "send", "draft", "mark_read", "labels"] as const;

// The bridges' instance-name rule: an account name is also a whatsapp-mcp/tg-mcp instance.
const ACCOUNT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BRIDGE_PROVIDERS = ["whatsapp", "telegram"];
const REQUIRED_KEYS = ["account", "permissions", "provider"];
const OPTIONAL_KEYS = ["label", "readFrom", "clientId", "notifications"];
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

/** Writes the settings atomically, readable only by the user. The file never holds secrets. */
export async function saveConfig(path: string, config: Config, options?: { expectedRaw?: string | null }): Promise<void> {
  const problem = configProblem(config);
  if (problem) throw new Error(`refusing to save an invalid config: ${problem}`);
  if (options && "expectedRaw" in options) {
    let current: string | null;
    try {
      current = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") current = null;
      else throw error;
    }
    if (current !== options.expectedRaw) {
      throw new Error(`${path} was changed by another session; reload /messaging and try again`);
    }
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, serializeConfig(config), { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } catch (error) {
    const { rm } = await import("node:fs/promises");
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function accountSettings(config: Config, provider: ProviderId, account: string): AccountSettings {
  const entry = config.accounts.find((a) => a.provider === provider && a.account === account);
  return entry ? { permissions: entry.permissions, readFrom: entry.readFrom } : READ_ONLY;
}

/** Returns a copy of the config with one account's entry replaced or added. */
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
      ((value.provider === "gmail" && isGoogleClientId(value.clientId)) || (value.provider === "asana" && isAsanaClientId(value.clientId)));
    if (!valid) return "clientId must be a Google OAuth Client ID (Gmail) or Asana Client ID (Asana)";
  }
  if (value.notifications !== undefined && (typeof value.notifications !== "boolean" || !BRIDGE_PROVIDERS.includes(value.provider as string))) {
    return "notifications must be true or false, for WhatsApp and Telegram accounts only";
  }
  return undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MAX_LIST && value.every((s) => typeof s === "string" && s.trim() !== "" && s.length <= 320);
