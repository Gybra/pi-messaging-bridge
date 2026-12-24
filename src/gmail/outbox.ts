// Safe reader for Gmail outbound attachments staged in ~/.pi/agent/pi-messaging-bridge-outbox/gmail/<account>/.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { MessagingError } from "../errors.ts";
import type { ResolvedGmailAttachment } from "../types/gmail.ts";
import { shownPath } from "./client-file.ts";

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

type DirIdentity = { path: string; dev: number; ino: number };

async function snapshotDirs(dirs: readonly string[]): Promise<DirIdentity[] | undefined> {
  const out: DirIdentity[] = [];
  for (const dir of dirs) {
    const info = await lstat(dir).catch(() => undefined);
    if (info === undefined) return undefined;
    if (!info.isDirectory()) throw new MessagingError("invalid_request", `Gmail outbox path ${shownPath(dir)} is not a regular folder.`);
    out.push({ path: dir, dev: info.dev, ino: info.ino });
  }
  return out;
}

async function verifyDirsUnchanged(before: readonly DirIdentity[]): Promise<void> {
  for (const expected of before) {
    const after = await lstat(expected.path).catch(() => undefined);
    if (!after?.isDirectory() || (expected.ino !== 0 && after.ino !== 0 && (after.ino !== expected.ino || after.dev !== expected.dev))) {
      throw new MessagingError("invalid_request", `Gmail outbox path ${shownPath(expected.path)} changed while opening.`);
    }
  }
}

/** Reads and freezes one or more regular files from the Gmail outbox without following links or hard links. */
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
  const chain = [rootDir, providerDir, accountDir];
  const dirSnapshot = await snapshotDirs(chain);
  const realAgentDir = await realpath(agentDir).catch(() => undefined);
  const expectedRealAccountDir = realAgentDir ? join(realAgentDir, OUTBOX_DIR, "gmail", account) : undefined;
  if (dirSnapshot && expectedRealAccountDir) {
    const actualRealAccountDir = await realpath(accountDir).catch(() => undefined);
    if (actualRealAccountDir !== expectedRealAccountDir) {
      throw new MessagingError("invalid_request", `Gmail outbox path ${shownPath(accountDir)} is not a regular folder.`);
    }
  }
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const out: ResolvedGmailAttachment[] = [];
  let total = 0;

  for (const name of names) {
    if (!isOutboxFilename(name)) {
      throw new MessagingError("invalid_request", `Invalid attachment filename "${shownPath(name)}": pass plain file names from the Gmail outbox folder.`);
    }
    if (!dirSnapshot) {
      throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" was not found in the Gmail outbox (${shownPath(accountDir)}). Copy it there first.`);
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
      if (info.nlink > 1) {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" cannot be a hard link.`);
      }
      if (pre && pre.ino !== 0 && info.ino !== 0 && (info.ino !== pre.ino || info.dev !== pre.dev)) {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" changed while opening.`);
      }
      // Re-verify the parent directory chain and file identity after opening to catch folder-swap races.
      await verifyDirsUnchanged(dirSnapshot);
      const post = await lstat(filePath).catch(() => undefined);
      if (!post?.isFile() || (post.ino !== 0 && info.ino !== 0 && (post.ino !== info.ino || post.dev !== info.dev))) {
        throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" changed while opening.`);
      }
      if (expectedRealAccountDir) {
        const realFile = await realpath(filePath).catch(() => undefined);
        if (!realFile || dirname(realFile) !== expectedRealAccountDir) {
          throw new MessagingError("invalid_request", `Attachment "${shownPath(name)}" resolved outside the Gmail outbox.`);
        }
      }
      const remaining = maxTotalBytes - total;
      if (info.size > remaining) {
        throw new MessagingError("invalid_request", "Attachments exceed the Gmail 25 MB size limit.");
      }
      const chunks: Buffer[] = [];
      let readSoFar = 0;
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        readSoFar += bytesRead;
        if (readSoFar > remaining) {
          throw new MessagingError("invalid_request", "Attachments exceed the Gmail 25 MB size limit.");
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
