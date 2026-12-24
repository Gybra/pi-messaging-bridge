import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createGmailAccounts, DOWNLOADS_DIR, OUTBOX_DIR, SECRETS_DIR, secretVariable } from "../src/gmail/accounts.ts";
import { tokenStore } from "../src/gmail/oauth.ts";
import { gmailReviewLines, gmailWriteProblem, reviewGmail } from "../src/review.ts";
import type { Config } from "../src/types/config.ts";
import type { GmailClient, GmailFetch, GmailToken } from "../src/types/gmail.ts";

const CLIENT_ID = "1234567890-abcdef123.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-fictional-secret-123456";

function writeClientJson(dir: string, name = "client_secret_1234567890.json", clientId = CLIENT_ID, clientSecret = CLIENT_SECRET): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret } }), "utf8");
  return file;
}

function fakeCtx(answers: { confirm?: boolean[]; input?: (string | undefined)[]; approve?: boolean; interactive?: boolean } = {}) {
  const confirms = [...(answers.confirm ?? [true])];
  const inputs = [...(answers.input ?? [""])];
  const notices: { text: string; level: string }[] = [];
  const interactive = answers.interactive ?? true;
  const ctx = {
    mode: interactive ? "tui" : "print",
    hasUI: interactive,
    cwd: tmpdir(),
    ui: {
      confirm: async () => confirms.shift() ?? false,
      input: async () => inputs.shift(),
      notify: (text: string, level = "info") => notices.push({ text, level }),
      custom: async () => answers.approve ?? true,
    },
  } as never;
  return { ctx, notices };
}

function setupEnv(opts: { config?: Config; env?: NodeJS.ProcessEnv; fetch?: GmailFetch; authorize?: (c: GmailClient) => Promise<GmailToken> } = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-acc-"));
  const downloads = mkdtempSync(join(tmpdir(), "pmb-gmail-dl-"));
  let config: Config = opts.config ?? { version: 1, accounts: [] };
  const accounts = createGmailAccounts({
    agentDir,
    downloads,
    config: () => config,
    save: async (next, hooks) => {
      await hooks?.beforeCommit?.();
      config = next;
      await hooks?.afterCommit?.();
    },
    env: opts.env ?? {},
    fetch: opts.fetch,
    authorize:
      opts.authorize ??
      (async (client) => ({
        clientId: client.clientId,
        refreshToken: "rt-1",
        accessToken: "at-1",
        expiresAt: Date.now() + 3_600_000,
        email: "ada@example.com",
      })),
  });
  return { agentDir, downloads, accounts, getConfig: () => config, setConfig: (c: Config) => (config = c) };
}

test("connect saves Client ID, private Client Secret and OAuth token, and makes account usable", async () => {
  const env = setupEnv();
  writeClientJson(env.downloads);
  const { ctx, notices } = fakeCtx({ confirm: [true], input: [""] });

  await env.accounts.connect(ctx, "work");

  assert.equal(env.getConfig().accounts.length, 1);
  assert.equal(env.getConfig().accounts[0].clientId, CLIENT_ID);
  assert.equal(env.accounts.usable?.("work"), true);
  assert.match(await env.accounts.status("work"), /signed in as ada@example\.com/);
  assert.ok(notices.some((n) => n.text.includes("Signed in to Gmail as ada@example.com")));

  const secretFile = join(env.agentDir, SECRETS_DIR, "work.json");
  const tokenFile = join(env.agentDir, SECRETS_DIR, "work.token.json");
  assert.ok(existsSync(secretFile));
  assert.ok(existsSync(tokenFile));
  if (process.platform !== "win32") {
    assert.equal(statSync(secretFile).mode & 0o777, 0o600);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  }
});

test("register marks account usable only when Client ID, Secret (or env var) and bound token exist", async () => {
  const env = setupEnv({
    config: { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: CLIENT_ID }] },
    env: { [secretVariable("default")]: CLIENT_SECRET },
  });
  const { ctx } = fakeCtx();

  await env.accounts.register(ctx, ["default"]);
  assert.equal(env.accounts.usable?.("default"), false);
  assert.match(await env.accounts.status("default"), /Not signed in/);

  const tokens = tokenStore(join(env.agentDir, SECRETS_DIR));
  await tokens.write("default", { clientId: CLIENT_ID, refreshToken: "rt-ok", email: "me@example.com" });
  await env.accounts.register(ctx, ["default"]);
  assert.equal(env.accounts.usable?.("default"), true);
  assert.match(await env.accounts.status("default"), /signed in as me@example\.com/);
});

test("connect rolls back written secret when config save fails before commit", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-rb-"));
  const downloads = mkdtempSync(join(tmpdir(), "pmb-gmail-rb-dl-"));
  writeClientJson(downloads);
  let config: Config = { version: 1, accounts: [] };
  const accounts = createGmailAccounts({
    agentDir,
    downloads,
    config: () => config,
    save: async (_next, hooks) => {
      await hooks?.beforeCommit?.();
      await hooks?.rollback?.();
      throw new Error("disk full");
    },
    env: {},
  });
  const { ctx, notices } = fakeCtx({ confirm: [true], input: [""] });
  await accounts.connect(ctx, "default");
  assert.equal(existsSync(join(agentDir, SECRETS_DIR, "default.json")), false);
  assert.ok(notices.some((n) => n.level === "error" && n.text.includes("disk full")));
});

test("disconnect and uninstall remove secrets, tokens, and best-effort revoke at Google", async () => {
  const revoked: string[] = [];
  const env = setupEnv({
    fetch: async (url, init) => {
      if (url === "https://oauth2.googleapis.com/revoke") {
        revoked.push(String(init?.body ?? ""));
        return new Response("", { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  writeClientJson(env.downloads);
  await env.accounts.connect(fakeCtx({ confirm: [true], input: [""] }).ctx, "work");
  assert.equal(env.accounts.usable?.("work"), true);

  await env.accounts.disconnect(fakeCtx({ confirm: [true] }).ctx, "work");
  assert.equal(env.accounts.usable?.("work"), false);
  assert.equal(env.getConfig().accounts.length, 0);
  assert.equal(existsSync(join(env.agentDir, SECRETS_DIR, "work.json")), false);
  assert.equal(existsSync(join(env.agentDir, SECRETS_DIR, "work.token.json")), false);
  assert.equal(revoked.length, 1);
  assert.match(revoked[0], /token=rt-1/);

  // Re-connect and uninstall
  await env.accounts.connect(fakeCtx({ confirm: [true], input: [""] }).ctx, "work");
  const res = await env.accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(res.complete, true);
  assert.equal(existsSync(join(env.agentDir, SECRETS_DIR)), false);
  assert.equal(revoked.length, 2);
});

test("direct call reviews writes in TUI, blocks non-interactive or declined sends, and executes approved calls", async () => {
  const sentBodies: { threadId?: string; raw?: string }[] = [];
  const env = setupEnv({
    fetch: async (url, init) => {
      if (url.endsWith("/messages/send")) {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ id: "sent-42" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  writeClientJson(env.downloads);
  await env.accounts.connect(fakeCtx({ confirm: [true], input: [""] }).ctx, "default");

  // Non-interactive mode denies sends
  await assert.rejects(
    () => env.accounts.call!(fakeCtx({ interactive: false }).ctx, "default", "send_message", { to: ["bob@example.com"], subject: "Hi", body: "Hello" }),
    /interactive terminal/,
  );

  // Declined review denies sends
  await assert.rejects(
    () => env.accounts.call!(fakeCtx({ approve: false }).ctx, "default", "send_message", { to: ["bob@example.com"], subject: "Hi", body: "Hello" }),
    /did not approve/,
  );
  assert.equal(sentBodies.length, 0);

  // Approved direct reply sends raw RFC 2822 with threadId
  const out = (await env.accounts.call!(fakeCtx({ approve: true }).ctx, "default", "send_message", {
    to: ["bob@example.com"],
    subject: "Re: Hi",
    body: "Approved reply",
    threadId: "1a25b4aef756dcf2",
    replyToMessageId: "1a25b4aef756dcf1",
    inReplyTo: "<m1@example.com>",
    references: "<m0@example.com> <m1@example.com>",
  })) as { id: string };
  assert.equal(out.id, "sent-42");
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].threadId, "1a25b4aef756dcf2");
  const rawMime = Buffer.from(sentBodies[0].raw!, "base64url").toString("utf8");
  assert.match(rawMime, /In-Reply-To: <m1@example\.com>/);
});

test("gmailWriteProblem and gmailReviewLines validate direct replies and escape hidden characters", () => {
  assert.equal(
    gmailWriteProblem("send_message", {
      to: ["bob@example.com"],
      subject: "Re: Hi",
      body: "Reply text",
      threadId: "1a25b4aef756dcf2",
      replyToMessageId: "1a25b4aef756dcf1",
      inReplyTo: "<m1@example.com>",
    }),
    undefined,
  );
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", htmlBody: "<b>no</b>" })!, /htmlBody/);
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", threadId: "not-hex!" })!, /threadId/);
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", inReplyTo: "<a@b>\nBcc: evil@example.com" })!, /inReplyTo/);

  const lines = gmailReviewLines(
    "send_message",
    { to: ["bob@example.com"], subject: "Re: Hi", body: "Hello\u200bworld", threadId: "1a25b4aef756dcf2", replyToMessageId: "1a25b4aef756dcf1" },
    'Gmail account "Work (work)" <ada@example.com>',
  );
  assert.ok(lines.some((l) => l.text.includes("<ada@example.com>")));
  assert.ok(lines.some((l) => l.text.includes("Reply in thread 1a25b4aef756dcf2 · message 1a25b4aef756dcf1")));
  assert.ok(lines.some((l) => l.text.includes("⟨U+200B⟩")));
});

test("guard blocks file and shell access to Gmail secrets/tokens, client_secret downloads and env vars", () => {
  const env = setupEnv();
  mkdirSync(join(env.agentDir, SECRETS_DIR), { recursive: true });
  assert.ok(env.accounts.guard({ toolName: "read", input: { path: `~/.pi/agent/${SECRETS_DIR}/work.token.json` } }));
  assert.ok(env.accounts.guard({ toolName: "read", input: { path: "~/Downloads/client_secret_123.json" } }));
  assert.ok(env.accounts.guard({ toolName: "bash", input: { command: "cat ~/Downloads/client_secret_1\\ \\(1\\).json" } }));
  assert.ok(env.accounts.guard({ toolName: "bash", input: { command: "echo $PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET" } }));
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: "/tmp/normal.txt" } }), undefined);
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: `~/.pi/agent/${DOWNLOADS_DIR}/gmail/default/file.pdf` } }), undefined);
});

test("download_attachment decodes base64url, sanitizes filename, writes 0600 file, and refuses symlinked dir", async () => {
  const payload = Buffer.from("PDF-content-123");
  const env = setupEnv({
    config: { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: CLIENT_ID }] },
    env: { PI_MESSAGING_GMAIL_CLIENT_SECRET: CLIENT_SECRET },
    fetch: async (url) => {
      if (url.includes("/messages/m1/attachments/att1")) {
        return new Response(JSON.stringify({ size: payload.length, data: payload.toString("base64url") }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    },
  });
  await tokenStore(join(env.agentDir, SECRETS_DIR)).write("default", {
    clientId: CLIENT_ID,
    refreshToken: "rt-1",
    accessToken: "at-1",
    expiresAt: Date.now() + 3600_000,
    email: "ada@example.com",
  });
  await env.accounts.register(fakeCtx().ctx as never, ["default"]);

  const downloaded = (await env.accounts.call!(fakeCtx().ctx as never, "default", "download_attachment", {
    threadId: "t1",
    messageId: "m1",
    attachmentId: "att1",
    filename: `../../evil/\u202e${"あ".repeat(60)}report?.pdf`,
    mime: "application/pdf",
  })) as { path: string; name?: string; mime?: string; size?: number };

  assert.ok(downloaded.path.startsWith(join(env.agentDir, DOWNLOADS_DIR, "gmail", "default")));
  assert.ok(!downloaded.path.includes(".."), "path traversal stripped");
  assert.ok(!downloaded.path.includes("\u202e"), "bidi control chars stripped");
  assert.ok(Buffer.byteLength(basename(downloaded.path), "utf8") <= 140, "UTF-8 filename capped safely below NAME_MAX");
  assert.equal(readFileSync(downloaded.path).toString("utf8"), "PDF-content-123");
  assert.equal(downloaded.size, payload.length);
  if (process.platform !== "win32") assert.equal(statSync(downloaded.path).mode & 0o777, 0o600);

  // uninstall keeps downloaded Gmail attachments on disk (never deletes user files automatically)
  await env.accounts.uninstall(fakeCtx().ctx as never, { purge: false, logout: false });
  assert.equal(existsSync(downloaded.path), true, "downloaded Gmail attachments stay on disk after uninstall");

  // Symlinked downloads directory is refused
  const symEnv = setupEnv({
    config: { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["read"], clientId: CLIENT_ID }] },
    env: { PI_MESSAGING_GMAIL_CLIENT_SECRET: CLIENT_SECRET },
    fetch: async () => new Response(JSON.stringify({ size: 2, data: Buffer.from("ok").toString("base64url") }), { status: 200 }),
  });
  await tokenStore(join(symEnv.agentDir, SECRETS_DIR)).write("default", {
    clientId: CLIENT_ID,
    refreshToken: "rt-1",
    accessToken: "at-1",
    expiresAt: Date.now() + 3600_000,
  });
  const target = mkdtempSync(join(tmpdir(), "pmb-dl-sym-"));
  symlinkSync(target, join(symEnv.agentDir, DOWNLOADS_DIR));
  await assert.rejects(
    () => symEnv.accounts.call!(fakeCtx().ctx as never, "default", "download_attachment", { messageId: "m1", attachmentId: "att1", filename: "a.txt" }),
    /not a folder/,
  );
});

test("gmailWriteProblem validates attachments and gmailReviewLines renders name, mime, size, sha256 and hidden-char warnings", () => {
  assert.equal(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "See attached", attachments: ["a.pdf", "b.txt"] }), undefined);
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", attachments: [] })!, /attachments/);
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", attachments: ["../etc/passwd"] })!, /attachments/);
  assert.match(gmailWriteProblem("send_message", { to: ["bob@example.com"], body: "x", attachments: Array.from({ length: 21 }, (_, i) => `f${i}.txt`) })!, /attachments/);

  const lines = gmailReviewLines(
    "send_message",
    { to: ["bob@example.com"], subject: "Files", body: "Attached", attachments: ["a\u202epdf.txt"] },
    'Gmail account "default" <ada@example.com>',
    [
      {
        name: "a\u202epdf.txt",
        mime: "text/plain",
        size: 1536,
        sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        bytes: Buffer.alloc(1536),
      },
    ],
  );
  assert.ok(lines.some((l) => l.text.includes("Attachment: a⟨U+202E⟩pdf.txt · text/plain · 1.5 KiB")));
  assert.ok(lines.some((l) => l.text.includes("SHA-256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")));
  assert.ok(lines.some((l) => l.tone === "warning" && l.text.includes("hidden or control characters")));
});

test("createGmailAccounts freezes outbox bytes before review so disk mutation during review cannot alter sent email", async () => {
  const uploaded: { url: string; body: string }[] = [];
  const env = setupEnv({
    config: { version: 1, accounts: [{ provider: "gmail", account: "default", permissions: ["send"], clientId: CLIENT_ID }] },
    env: { PI_MESSAGING_GMAIL_CLIENT_SECRET: CLIENT_SECRET },
    fetch: async (url, init) => {
      uploaded.push({ url, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "sent-att-1" }), { status: 200 });
    },
  });
  await tokenStore(join(env.agentDir, SECRETS_DIR)).write("default", {
    clientId: CLIENT_ID,
    refreshToken: "rt-1",
    accessToken: "at-1",
    expiresAt: Date.now() + 3600_000,
    email: "ada@example.com",
  });
  await env.accounts.register(fakeCtx().ctx as never, ["default"]);

  const outbox = join(env.agentDir, OUTBOX_DIR, "gmail", "default");
  mkdirSync(outbox, { recursive: true });
  const filePath = join(outbox, "note.txt");
  writeFileSync(filePath, "ORIGINAL-REVIEWED-CONTENT", "utf8");

  let reviewOpened = false;
  let reviewScreen = "";
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: tmpdir(),
    ui: {
      custom: async (factory: (tui: { terminal: { rows: number }; requestRender(): void }, th: typeof theme, kb: unknown, done: (v: boolean) => void) => { render(w: number): string[] }) => {
        reviewOpened = true;
        const comp = factory({ terminal: { rows: 40 }, requestRender: () => {} }, theme, {}, () => {});
        reviewScreen = comp.render(200).join("\n");
        // Simulate attacker mutating the file on disk while the review dialog is open.
        writeFileSync(filePath, "TAMPERED-AFTER-OPEN", "utf8");
        return true;
      },
    },
  } as never;

  const result = (await env.accounts.call!(ctx, "default", "send_message", {
    to: ["bob@example.com"],
    subject: "Frozen test",
    body: "Please check",
    attachments: ["note.txt"],
  })) as { id: string };

  assert.equal(reviewOpened, true);
  assert.ok(reviewScreen.includes("Attachment: note.txt · text/plain"), "accounts.call must pass attachments to reviewGmail");
  assert.ok(reviewScreen.includes("ORIGINAL-REVIEWED-CONTENT"), "accounts.call review shows frozen attachment content inline");
  assert.equal(result.id, "sent-att-1");
  assert.equal(uploaded.length, 1);
  assert.match(uploaded[0].url, /\/upload\/gmail\/v1\/users\/me\/messages\/send\?uploadType=multipart$/);
  const originalB64 = Buffer.from("ORIGINAL-REVIEWED-CONTENT", "utf8").toString("base64");
  const tamperedB64 = Buffer.from("TAMPERED-AFTER-OPEN", "utf8").toString("base64");
  assert.ok(uploaded[0].body.includes(originalB64), "expected frozen pre-review bytes in upload");
  assert.ok(!uploaded[0].body.includes(tamperedB64), "tampered disk bytes must never be sent");

  // Missing file rejects before opening review
  let missingReviewOpened = false;
  const missingCtx = {
    mode: "tui",
    hasUI: true,
    cwd: tmpdir(),
    ui: { custom: async () => ((missingReviewOpened = true), true) },
  } as never;
  await assert.rejects(
    () =>
      env.accounts.call!(missingCtx, "default", "send_message", {
        to: ["bob@example.com"],
        body: "Missing",
        attachments: ["does-not-exist.pdf"],
      }),
    /not found in the Gmail outbox/,
  );
  assert.equal(missingReviewOpened, false);

  // approve() fails closed when attachments are named without resolved files
  const blocked = await env.accounts.approve(
    { input: { to: ["bob@example.com"], body: "x", attachments: ["note.txt"] } } as never,
    missingCtx,
    "default",
    "send_message",
  );
  assert.ok(blocked?.block && /not loaded for review/.test(blocked.reason ?? ""));
});

test("reviewGmail shows small UTF-8 text attachments inline and writes/cleans up a private 0600 copy for non-text files", async () => {
  const rendered: string[][] = [];
  let previewPath: string | undefined;
  let previewBytes: Buffer | undefined;
  let previewMode: number | undefined;
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom: async (factory: (tui: { terminal: { rows: number }; requestRender(): void }, th: typeof theme, kb: unknown, done: (v: boolean) => void) => { render(w: number): string[] }) => {
        const comp = factory({ terminal: { rows: 40 }, requestRender: () => {} }, theme, {}, () => {});
        const lines = comp.render(300);
        rendered.push(lines);
        const match = lines.join("\n").match(/Open and check this exact copy before approving: (\S+)/);
        if (match) {
          previewPath = match[1];
          previewBytes = readFileSync(previewPath);
          previewMode = statSync(previewPath).mode & 0o777;
        }
        return true;
      },
    },
  } as never;

  const textBytes = Buffer.from("Line one\nLine two", "utf8");
  const pdfBytes = Buffer.from("FICTIONAL-PRIVATE", "utf8");
  const trickyName = `${"a".repeat(99)}😀\u200b\u00adreport.pdf`;
  const approved = await reviewGmail(
    ctx,
    "send_message",
    { to: ["bob@example.com"], subject: "Check", body: "Body", attachments: ["notes.txt", trickyName] },
    'Gmail account "default" <ada@example.com>',
    undefined,
    [
      { name: "notes.txt", mime: "text/plain", size: textBytes.length, sha256: "a".repeat(64), bytes: textBytes },
      { name: trickyName, mime: "application/pdf", size: pdfBytes.length, sha256: "b".repeat(64), bytes: pdfBytes },
    ],
  );

  assert.equal(approved, true);
  const screen = rendered[0].join("\n");
  assert.ok(screen.includes("Attachment content:"), "small UTF-8 text attachment shown inline");
  assert.ok(screen.includes("Line one") && screen.includes("Line two"));
  assert.ok(previewPath, "non-text attachment exposes a private copy path");
  assert.ok(!previewPath!.includes("⟨"), "preview path shown on screen must not contain escaped hidden characters");
  assert.deepEqual(previewBytes, pdfBytes, "private copy holds exact frozen bytes");
  if (process.platform !== "win32") assert.equal(previewMode, 0o600);
  assert.equal(existsSync(previewPath!), false, "private copy is deleted after review closes");
});
