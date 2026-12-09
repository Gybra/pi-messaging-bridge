// Copied from pi-whatsapp (541a222), src/config.ts; keep in sync (CONTRIBUTING.md).
import { constants } from "node:fs";
import { access, lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ConfiguredServer } from "../../types/whatsapp.ts";

const APP_NAME = "whatsapp-mcp";

/** The bridge's per-user data directory, resolved exactly as the Go bridge does. */
export function bridgeDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === "win32") {
    if (!env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA)) throw new Error("LOCALAPPDATA is not set to an absolute path");
    return join(env.LOCALAPPDATA, APP_NAME);
  }
  if (!isAbsolute(home)) throw new Error("the home directory is not an absolute path");
  if (platform === "darwin") return join(home, "Library", "Application Support", APP_NAME);
  if (env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)) return join(env.XDG_DATA_HOME, APP_NAME);
  return join(home, ".local", "share", APP_NAME);
}

/** Reads the bridge's API token, refusing files another user could have written or read. */
export async function loadBridgeToken(dataDir: string): Promise<Uint8Array> {
  const path = join(dataDir, "api-token");
  const info = await lstat(path);
  const foreign = process.getuid !== undefined && info.uid !== process.getuid();
  if (!info.isFile() || foreign || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error(`${path} is not a private file owned by you`);
  }
  const text = await readFile(path, "utf8");
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`${path} is not a whatsapp-mcp API token`);
  return Buffer.from(text, "hex");
}

/**
 * The bridge pi-whatsapp was set up with, from its settings file, so switching to this
 * package keeps the installed bridge and its linked account. Read-only; undefined when
 * the file is missing or not a valid pi-whatsapp config.
 */
export async function legacyBridgePath(agentDir: string): Promise<string | undefined> {
  try {
    const value = JSON.parse(await readFile(join(agentDir, "pi-whatsapp.json"), "utf8")) as Record<string, unknown>;
    if (Object.keys(value).join() === "bridgePath" && typeof value.bridgePath === "string" && isAbsolute(value.bridgePath)) return value.bridgePath;
  } catch {
    // missing or invalid: nothing to reuse
  }
  return undefined;
}

/** Describes why path cannot be the bridge executable, or returns undefined if it can. */
export async function checkBridgeExecutable(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return "the path must be absolute";
  try {
    if (!(await stat(path)).isFile()) return `${path} is not a file`;
    await access(path, constants.X_OK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? `${path} was not found` : `${path} is not executable`;
  }
  return undefined;
}

/** Finds a server with this name in Pi's MCP files (project first, as Pi does). Read-only. */
export async function findConfiguredServer(agentDir: string, cwd: string, name: string): Promise<ConfiguredServer | undefined> {
  for (const source of [join(cwd, ".pi", "mcp.json"), join(agentDir, "mcp.json")]) {
    try {
      const servers = (JSON.parse(await readFile(source, "utf8")) as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> }).mcpServers;
      const entry = servers?.[name];
      if (entry && typeof entry === "object") return { source, command: entry.command, args: entry.args };
    } catch {
      // Missing or malformed files are Pi's to report.
    }
  }
  return undefined;
}

export function isSameBridge(server: ConfiguredServer, bridgePath: string, args: string[]): boolean {
  return server.command === bridgePath && Array.isArray(server.args) && server.args.join("\0") === args.join("\0");
}
