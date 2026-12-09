// Deleting the bridge executables a package downloaded, for the WhatsApp and Telegram accounts.
import { rm } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";

export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Deletes the folder holding the bridge at `path` when this package (`own`) or the package it
 * replaces (pi-whatsapp, pi-tg) downloaded it there; a bridge the user installed elsewhere is kept.
 * The replaced package's settings file goes with its folder: it only points to that bridge.
 * Returns the deleted folder, if any.
 */
export async function deleteDownloadedBridge(path: string | undefined, own: string, replaced: { installDir: string; settings: string }): Promise<string | undefined> {
  if (!path) return undefined;
  if (isInside(own, path)) {
    await rm(own, { recursive: true, force: true });
    return own;
  }
  if (!isInside(replaced.installDir, path)) return undefined;
  await rm(replaced.installDir, { recursive: true, force: true });
  await rm(replaced.settings, { force: true });
  return replaced.installDir;
}
