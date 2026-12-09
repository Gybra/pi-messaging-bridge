// Deleting the bridge executables a package downloaded, for the WhatsApp and Telegram accounts.
import { readFile, rm } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

type Replaced = { installDir: string; settings: string };

export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The folder holding the bridge at `path` when this package (`own`) or the package it replaces
 * (pi-whatsapp, pi-tg) downloaded it there; undefined for a bridge the user installed elsewhere.
 */
export function downloadedBridgeDir(path: string | undefined, own: string, replaced: Replaced): string | undefined {
  if (!path) return undefined;
  if (isInside(own, path)) return own;
  return isInside(replaced.installDir, path) ? replaced.installDir : undefined;
}

/**
 * Deletes the folder `downloadedBridgeDir` names, if any, and returns it. The replaced package's
 * settings file goes with its folder only when it points into it. A failure throws, so the
 * caller keeps the bridge path for a retry.
 */
export async function deleteDownloadedBridge(path: string | undefined, own: string, replaced: Replaced): Promise<string | undefined> {
  const dir = downloadedBridgeDir(path, own, replaced);
  if (!dir) return undefined;
  if (dir === replaced.installDir && (await pointsInside(replaced.settings, dir))) await rm(replaced.settings, { force: true });
  await rm(dir, { recursive: true, force: true });
  return dir;
}

/** Whether a pi-whatsapp/pi-tg settings file names a bridge inside dir; any doubt keeps the file. */
async function pointsInside(settings: string, dir: string): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(settings, "utf8")) as { bridgePath?: unknown };
    return typeof value.bridgePath === "string" && isInside(dir, value.bridgePath);
  } catch {
    return false;
  }
}
