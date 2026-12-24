import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { guessMimeType, isOutboxFilename, OUTBOX_DIR, outboxDir, readOutboxFiles } from "../src/gmail/outbox.ts";

test("isOutboxFilename accepts plain filenames and rejects traversal or control chars", () => {
  assert.equal(isOutboxFilename("report.pdf"), true);
  assert.equal(isOutboxFilename("Q4 summary (final).xlsx"), true);
  assert.equal(isOutboxFilename("resumé.txt"), true);

  for (const bad of ["", ".", "..", "../secret.txt", "sub/file.txt", "sub\\file.txt", "a\0b.txt", "a\nb.txt", "a\tb.txt", "a".repeat(256)]) {
    assert.equal(isOutboxFilename(bad), false, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("guessMimeType maps common extensions and falls back to application/octet-stream", () => {
  assert.equal(guessMimeType("invoice.PDF"), "application/pdf");
  assert.equal(guessMimeType("photo.jpeg"), "image/jpeg");
  assert.equal(guessMimeType("notes.txt"), "text/plain");
  assert.equal(guessMimeType("data.csv"), "text/csv");
  assert.equal(guessMimeType("archive.zip"), "application/zip");
  assert.equal(guessMimeType("unknown.xyz"), "application/octet-stream");
  assert.equal(guessMimeType("noext"), "application/octet-stream");
});

test("readOutboxFiles reads one or more regular files with size, mime and sha256", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gmail-outbox-"));
  try {
    const dir = outboxDir(agentDir, "default");
    await mkdir(dir, { recursive: true });
    const aBytes = Buffer.from("Hello attachment\n", "utf8");
    const bBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    await writeFile(join(dir, "notes.txt"), aBytes);
    await writeFile(join(dir, "report.pdf"), bBytes);

    const files = await readOutboxFiles(agentDir, "default", ["notes.txt", "report.pdf"]);
    assert.equal(files.length, 2);
    assert.equal(files[0].name, "notes.txt");
    assert.equal(files[0].mime, "text/plain");
    assert.equal(files[0].size, aBytes.length);
    assert.equal(files[0].sha256, createHash("sha256").update(aBytes).digest("hex"));
    assert.deepEqual(Buffer.from(files[0].bytes), aBytes);

    assert.equal(files[1].name, "report.pdf");
    assert.equal(files[1].mime, "application/pdf");
    assert.equal(files[1].size, bBytes.length);
    assert.equal(files[1].sha256, createHash("sha256").update(bBytes).digest("hex"));
    assert.deepEqual(Buffer.from(files[1].bytes), bBytes);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("readOutboxFiles rejects missing files, symlinks, directories, traversal and oversized totals", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gmail-outbox-"));
  try {
    const dir = outboxDir(agentDir, "work");
    await mkdir(dir, { recursive: true });
    const outside = join(agentDir, "secret.txt");
    await writeFile(outside, "top-secret");
    await symlink(outside, join(dir, "link.txt"));
    await mkdir(join(dir, "subdir"));
    await writeFile(join(dir, "big.bin"), Buffer.alloc(100, 1));

    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["missing.pdf"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /outbox/i.test(err.message),
    );
    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["../secret.txt"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
    );
    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["link.txt"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
    );
    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["subdir"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
    );
    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["big.bin"], 50),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /size|limit|MB/i.test(err.message),
    );
    // Hard link from outside outbox is refused
    await link(outside, join(dir, "hardlink.txt"));
    await assert.rejects(
      () => readOutboxFiles(agentDir, "work", ["hardlink.txt"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /hard link/i.test(err.message),
    );
    // Named pipe (FIFO) must fail immediately without blocking (O_NONBLOCK)
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(dir, "pipe.txt")]);
      await assert.rejects(
        () => readOutboxFiles(agentDir, "work", ["pipe.txt"]),
        (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /regular file/i.test(err.message),
      );
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("readOutboxFiles refuses a symlinked outbox folder", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gmail-outbox-sym-"));
  const realDir = await mkdtemp(join(tmpdir(), "pi-gmail-outbox-real-"));
  try {
    await mkdir(join(realDir, "gmail", "default"), { recursive: true });
    await writeFile(join(realDir, "gmail", "default", "a.txt"), "hello");
    await symlink(realDir, join(agentDir, OUTBOX_DIR));
    await assert.rejects(
      () => readOutboxFiles(agentDir, "default", ["a.txt"]),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /not a regular folder/i.test(err.message),
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
    await rm(realDir, { recursive: true, force: true });
  }
});
