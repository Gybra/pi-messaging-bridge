// The OAuth client file Google lets the user download ("Download JSON"), and the private copy of
// its Client Secret this package keeps per account. Both hold a secret: their content is never
// shown, and paths are escaped before they reach the terminal.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isGoogleClientId } from "../config.ts";
import { MessagingError } from "../errors.ts";
import { escapeReviewText } from "../bridges/telegram/review.ts";
import type { ResolvedGmailAttachment } from "../types/gmail.ts";

// OAuth Client Secrets are letters, digits, - and _: nothing Pi could read as a $VAR or a !command.
const CLIENT_SECRET = /^[A-Za-z0-9_-]{10,200}$/;
export const isClientSecret = (value: string): boolean => CLIENT_SECRET.test(value);
const MAX_CLIENT_FILE = 64 * 1024;
const MAX_FILENAME_BYTES = 120;
const BIDI_AND_CONTROL = /[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/g;
export const DOWNLOADS_DIR = "pi-messaging-bridge-downloads";
export const OUTBOX_DIR = "pi-messaging-bridge-outbox";
export const MAX_GMAIL_MESSAGE_BYTES = 25 * 1024 * 1024;
export const MAX_GMAIL_ATTACHMENTS = 20;

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".xml": "application/xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".ics": "text/calendar",
};

/** Whether a string is a plain single filename safe to resolve inside an outbox folder. */
export function isOutboxFilename(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (Buffer.byteLength(name, "utf8") > 255) return false;
  if (/[/\\\x00-\x1f\x7f]/.test(name)) return false;
  return true;
}

/** Infers a MIME type from a filename's extension, falling back to application/octet-stream. */
export function guessMimeType(filename: string): string {
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

/** Per-account outbox folder for Gmail outbound attachments. */
export const outboxDir = (agentDir: string, account: string): string => join(agentDir, OUTBOX_DIR, "gmail", account);

/** Reads and freezes one or more regular files from the Gmail outbox without following links. */
export async function readOutboxFiles(
  agentDir: string,
  account: string,
  names: readonly string[],
  maxTotalBytes = MAX_GMAIL_MESSAGE_BYTES,
): Promise<ResolvedGmailAttachment[]> {
  if (!names.length || names.length > MAX_GMAIL_ATTACHMENTS) {
    throw new MessagingError("invalid_request", `attachments must list between 1 and ${MAX_GMAIL_ATTACHMENTS} files.`);
  }
  const rootDir = join(agentDir, OUTBOX_DIR);
  const providerDir = join(rootDir, "gmail");
  const accountDir = join(providerDir, account);
  for (const dir of [rootDir, providerDir, accountDir]) {
    if (!(await isSafeDir(dir))) throw new MessagingError("invalid_request", `Gmail outbox path ${shownPath(dir)} is not a regular folder.`);
  }
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const out: ResolvedGmailAttachment[] = [];
  let total = 0;

  for (const name of names) {
    if (!isOutboxFilename(name)) {
      throw new MessagingError("invalid_request", `Invalid attachment filename "${shownPath(name)}": pass plain file names from the Gmail outbox folder.`);
    }
    const filePath = join(accountDir, name);
    let pre: Awaited<ReturnType<typeof lstat>> | undefined;
    if (!noFollowFlag) {
      try {
        pre = await lstat(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" was not found in the Gmail outbox (${shownPath(accountDir)}). Copy it there first.`);
        }
        throw new MessagingError("invalid_request", `Could not access attachment "${shownPath(name)}" in the Gmail outbox.`);
      }
      if (!pre.isFile()) throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" must be a regular file in the Gmail outbox.`);
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(filePath, constants.O_RDONLY | noFollowFlag | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" was not found in the Gmail outbox (${shownPath(accountDir)}). Copy it there first.`);
      }
      if (code === "ELOOP") {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" cannot be a symbolic link.`);
      }
      throw new MessagingError("invalid_request", `Could not open attachment "${shownPath(name)}" in the Gmail outbox.`);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" must be a regular file in the Gmail outbox.`);
      }
      if (pre && pre.ino !== 0 && info.ino !== 0 && (info.ino !== pre.ino || info.dev !== pre.dev)) {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" changed while opening.`);
      }
      const remaining = maxTotalBytes - total;
      if (info.size > remaining) {
        throw new MessagingError("invalid_request", `Attachments exceed the Gmail 25 MB size limit.`);
      }
      const chunks: Buffer[] = [];
      let readSoFar = 0;
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        readSoFar += bytesRead;
        if (readSoFar > remaining) {
          throw new MessagingError("invalid_request", `Attachments exceed the Gmail 25 MB size limit.`);
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      const bytes = Buffer.concat(chunks, readSoFar);
      total += bytes.length;
      out.push({
        name,
        mime: guessMimeType(name),
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      });
    } finally {
      await handle.close();
    }
  }
  return out;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/** Sanitizes an inbound attachment filename and prefixes it with a stable hash to prevent traversal or collisions. */
export function safeAttachmentName(raw: string | undefined, messageId: string, attachmentId: string): string {
  const cleaned = basename(String(raw ?? "").replace(/\\/g, "/"))
    .replace(BIDI_AND_CONTROL, "_")
    .replace(/^\.+/, "")
    .trim();
  const base = truncateUtf8(cleaned, MAX_FILENAME_BYTES);
  const prefix = createHash("sha256").update(`${messageId}\0${attachmentId}`).digest("hex").slice(0, 12);
  return `${prefix}-${base || "attachment"}`;
}

/** Saves downloaded bytes atomically with mode 0600 inside a verified 0700 private downloads folder. */
export async function writeDownloadedFile(
  agentDir: string,
  provider: string,
  account: string,
  filename: string,
  bytes: Uint8Array,
): Promise<string> {
  const rootDir = join(agentDir, DOWNLOADS_DIR);
  const providerDir = join(rootDir, provider);
  const accountDir = join(providerDir, account);
  for (const dir of [rootDir, providerDir, accountDir]) {
    if (!(await isSafeDir(dir))) throw new Error(`${dir} is not a folder.`);
  }
  await mkdir(accountDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(accountDir, 0o700);
  const filePath = join(accountDir, filename);
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, bytes, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return filePath;
}
export const CLIENT_FILE = /^client_secret_.*\.json$/;
/** A downloaded client file named anywhere in a path or a shell command, also "client_secret_… (1).json". */
export const NAMES_CLIENT_FILE = /client_secret_[^/\\]*?\.json/i;

type Client = { clientId: string; clientSecret: string };

/** A path as the terminal may show it: spaces kept, every control or invisible character (tabs and line breaks too) made visible. */
export const shownPath = (path: string) =>
  escapeReviewText(path.replace(/[\t\n]/g, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`)).text;

const notAClientFile = (path: string) => new Error(`${shownPath(basename(path))} is not the file of a Desktop app OAuth client`);

/** Reads a small regular JSON file without following links or blocking on FIFOs. */
export async function readSmallJson(path: string, maxBytes: number, noFollowFlag = constants.O_NOFOLLOW ?? 0): Promise<unknown> {
  // On Windows O_NOFOLLOW is 0: reject links with lstat first, then verify the opened handle is a regular file.
  let pre: Awaited<ReturnType<typeof lstat>> | undefined;
  if (!noFollowFlag) {
    pre = await lstat(path);
    if (!pre.isFile()) throw new Error("not a regular file");
  }
  // Not through a link, and without waiting: opening a named pipe for reading would block until a writer comes.
  const handle = await open(path, constants.O_RDONLY | noFollowFlag | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("not a small regular file");
    if (pre && pre.ino !== 0 && info.ino !== 0 && (info.ino !== pre.ino || info.dev !== pre.dev)) throw new Error("file changed while opening");
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new Error("file too large");
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally {
    await handle.close();
  }
}

/** Reads a client file without following a link, and never more than a small file's bytes. */
export async function readClientFile(path: string): Promise<Client> {
  let value: unknown;
  try {
    value = await readSmallJson(path, MAX_CLIENT_FILE);
  } catch {
    throw notAClientFile(path);
  }
  const client = (value as { installed?: Record<string, unknown> } | null)?.installed;
  if (!isClient(client)) throw notAClientFile(path);
  return { clientId: client.client_id, clientSecret: client.client_secret };
}

const isClient = (value: Record<string, unknown> | undefined): value is { client_id: string; client_secret: string } =>
  typeof value?.client_id === "string" && isGoogleClientId(value.client_id) && typeof value.client_secret === "string" && CLIENT_SECRET.test(value.client_secret);

/** The newest regular client_secret_*.json in a folder (links are not followed), if any. */
export async function newestClientFile(dir: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => CLIENT_FILE.test(name));
  } catch {
    return undefined;
  }
  const dated = await Promise.all(
    names.map(async (name) => {
      const info = await lstat(join(dir, name)).catch(() => undefined);
      return info?.isFile() ? { path: join(dir, name), time: info.mtimeMs } : undefined;
    }),
  );
  return dated.filter((d) => d !== undefined).sort((a, b) => b.time - a.time)[0]?.path;
}

/** Whether the folder is missing or a real folder: never act through a link put in its place. */
export async function isSafeDir(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch(() => undefined);
  return info === undefined || info.isDirectory();
}

/** Writes JSON to a private 0600 file inside a 0700 folder via exclusive temp file + atomic rename. */
export async function writePrivateJson(dir: string, filePath: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error(`${shownPath(dir)} is not a folder`);
  await chmod(dir, 0o700);
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Keeps each account's Client ID and Secret, so a secret is only used with its own Client ID. */
export function secretStore(dir: string, isClientId: (value: string) => boolean = isGoogleClientId) {
  const file = (account: string) => join(dir, `${account}.json`);
  const validPair = (value: { clientId?: unknown; clientSecret?: unknown }): value is Client =>
    typeof value.clientId === "string" && isClientId(value.clientId) && typeof value.clientSecret === "string" && CLIENT_SECRET.test(value.clientSecret);

  async function read(account: string): Promise<Client | undefined> {
    if (!(await isSafeDir(dir))) return undefined;
    try {
      const value = (await readSmallJson(file(account), MAX_CLIENT_FILE)) as { clientId?: unknown; clientSecret?: unknown } | null;
      return value && validPair(value) ? { clientId: value.clientId, clientSecret: value.clientSecret } : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    /** The account's secret, only when it belongs to this Client ID. */
    async secretFor(account: string, clientId: string): Promise<string | undefined> {
      const saved = await read(account);
      return saved?.clientId === clientId ? saved.clientSecret : undefined;
    },
    read,
    write: (account: string, client: Client) => writePrivateJson(dir, file(account), client),
    async remove(account: string): Promise<void> {
      if (!(await isSafeDir(dir))) throw new Error(`${shownPath(dir)} is not a folder`);
      await rm(file(account), { force: true });
    },
    removeAll: () => rm(dir, { recursive: true, force: true }),
  };
}
