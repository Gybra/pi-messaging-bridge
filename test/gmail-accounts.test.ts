import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setup } from "../extensions/index.ts";
import { configPath } from "../src/config.ts";
import { createGmailAccounts, GMAIL_MCP_URL, SECRETS_DIR, secretVariable } from "../src/gmail/accounts.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import type { ConfigAccess } from "../src/types/bridges.ts";
import { gmailReviewLines, gmailWriteProblem } from "../src/review.ts";
import type { Config } from "../src/types/config.ts";
import { runSaveHooks } from "./helpers.ts";

const CLIENT_ID = "1234567890-abcdef123.apps.googleusercontent.com";
const SECRET = { PI_MESSAGING_GMAIL_CLIENT_SECRET: "fictional", PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET: "fictional" };
const mailbox = (account: string, extra: Record<string, unknown> = {}) => ({ provider: "gmail" as const, account, permissions: ["read" as const], clientId: CLIENT_ID, ...extra });

function fakePi() {
  const servers = new Map<string, Record<string, unknown>>();
  const log: string[] = [];
  const pi = {
    registerMcpServer: (name: string, config: Record<string, unknown>) => void (log.push(`register ${name}`), servers.set(name, config)),
    unregisterMcpServer: (name: string) => void (log.push(`unregister ${name}`), servers.delete(name)),
  };
  return { pi, servers, log };
}

/** A TUI context with scripted answers; ui.custom stands for the review screen. */
function fakeCtx(answers: { input?: (string | undefined)[]; confirm?: boolean[]; review?: boolean[]; intro?: boolean } = {}, mode = "tui", cwd = mkdtempSync(join(tmpdir(), "pmb-cwd-"))) {
  const notices: string[] = [];
  const shown: string[] = [];
  const ctx = {
    mode,
    cwd,
    hasUI: mode === "tui",
    ui: {
      notify: (m: string) => void notices.push(m),
      input: async (title: string) => (shown.push(title), answers.input?.shift()),
      confirm: async (title: string, message = "") => (shown.push(`${title}\n${message}`), title === "Connect a Gmail account" ? (answers.intro ?? true) : (answers.confirm?.shift() ?? false)),
      custom: async () => answers.review?.shift() ?? false,
    },
  };
  return { ctx: ctx as never, notices, shown };
}

function setupAccounts(config: Config, env: NodeJS.ProcessEnv = SECRET, agentDir = mkdtempSync(join(tmpdir(), "pmb-agent-"))) {
  let current = config;
  const fake = fakePi();
  const cwd = mkdtempSync(join(tmpdir(), "pmb-cwd-"));
  // Like the extension: saving the config registers the accounts again.
  const downloads = mkdtempSync(join(tmpdir(), "pmb-downloads-")); // never the user's real Downloads
  const accounts: ReturnType<typeof createGmailAccounts> = createGmailAccounts(fake.pi as never, {
    agentDir,
    downloads,
    config: () => current,
    save: async (next, hooks) => {
      await runSaveHooks(hooks, () => {
        current = next;
      });
      await accounts.register(fakeCtx({}, "tui", cwd).ctx, current.accounts.filter((a) => a.provider === "gmail").map((a) => a.account));
    },
    env,
  });
  return { ...fake, accounts, agentDir, downloads, config: () => current };
}

/** Registers the configured mailboxes, as the extension does at session start. */
async function registered(config: Config) {
  const env = setupAccounts(config);
  await env.accounts.register(fakeCtx().ctx, config.accounts.map((a) => a.account));
  return env;
}

const send = (input: Record<string, unknown>, tool = "send_message") => ({ toolName: `mcp__gmail__${tool}`, toolCallId: "c1", input }) as never;

test("each mailbox with its secret is registered with Pi's OAuth, the secret only as a reference", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default"), mailbox("work"), mailbox("nosecret")] });
  await env.accounts.register(fakeCtx().ctx, ["default", "work", "nosecret"]);
  assert.deepEqual([...env.servers.keys()], ["gmail", "gmail-work"], "no secret, no registration");
  const config = env.servers.get("gmail-work")!;
  assert.equal(config.url, GMAIL_MCP_URL);
  assert.deepEqual(config.oauth, { clientId: CLIENT_ID, clientSecret: "${PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET}", callbackPort: 53682 });
  assert.equal(config.exposure, "codemode");
  const exposure = config.toolExposure as Record<string, string>;
  assert.equal(exposure["*"], "hidden");
  assert.deepEqual(Object.keys(exposure).filter((k) => exposure[k] === "codemode").sort(), Object.keys(gmail.toolClasses).sort());
  assert.ok(!JSON.stringify([...env.servers.values()]).includes("fictional"));
  await env.accounts.register(fakeCtx().ctx, ["work"]);
  assert.deepEqual([...env.servers.keys()], ["gmail-work"]);
  assert.equal(env.log.filter((l) => l === "register gmail-work").length, 1, "an unchanged registration is not repeated");
  assert.equal(secretVariable("my-work"), "PI_MESSAGING_GMAIL_MY_WORK_CLIENT_SECRET");
});

test("connecting asks the Client ID, saves it read-only and says how to sign in", async () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  const flow = fakeCtx({ input: [` ${CLIENT_ID} `] });
  await env.accounts.connect(flow.ctx, "default");
  assert.deepEqual(env.config().accounts, [mailbox("default")]);
  assert.match(flow.shown[0], /^Connect a Gmail account\n[\s\S]*Desktop app[\s\S]*3\. Click "Download JSON"[\s\S]*Continue when the file is downloaded\.$/);
  assert.match(flow.shown[1], /^Type the path of the downloaded client file[\s\S]*Using PI_MESSAGING_GMAIL_CLIENT_SECRET in your shell profile instead\? Type the Client ID\./);
  assert.match(flow.notices.at(-1)!, /\/mcp login gmail\b/);
  // Without the secret in the environment, it says what to do first.
  const missing = setupAccounts({ version: 1, accounts: [] }, {});
  const later = fakeCtx({ input: [CLIENT_ID] });
  await missing.accounts.connect(later.ctx, "work");
  assert.match(later.notices.at(-1)!, /^Saved\. Pi has no Client Secret for this Client ID: choose Check the setup and give its downloaded client file, or set PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET/);
  assert.doesNotMatch(later.notices.at(-1)!, /\/mcp login/, "no sign-in before the server is registered");
});

// A fictional Desktop app client file, as Google's "Download JSON" saves it.
const SECRET_VALUE = "GOCSPX-fictional0123456789";
const clientFile = (dir: string, name = "client_secret_123.apps.googleusercontent.com.json", kind = "installed", secret = SECRET_VALUE, clientId = CLIENT_ID) => {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify({ [kind]: { client_id: clientId, client_secret: secret, redirect_uris: ["http://localhost"] } }));
  return path;
};

test("connecting with the downloaded client file keeps its secret in a private file and needs no shell profile", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  clientFile(env.downloads);
  const flow = fakeCtx({ input: [""] }); // Enter: the newest client file in Downloads
  await env.accounts.connect(flow.ctx, "default");
  assert.match(flow.shown[1], /^Press Enter to use .*client_secret_123/);
  assert.deepEqual(env.config().accounts, [mailbox("default")]);
  const saved = join(env.agentDir, SECRETS_DIR, "default.json");
  assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), { clientId: CLIENT_ID, clientSecret: SECRET_VALUE });
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.agentDir, SECRETS_DIR)).mode & 0o777, 0o700);
  assert.deepEqual((env.servers.get("gmail")!.oauth as Record<string, unknown>).clientSecret, SECRET_VALUE, "given to Pi in memory");
  assert.match(flow.notices.at(-1)!, /^Saved, with the secret in a private file of Pi\. Now sign in: run \/mcp login gmail/);
  assert.ok(!flow.notices.join("").includes(SECRET_VALUE));
  assert.match(await env.accounts.status("default"), /^Gmail MCP server "gmail"/);
  // The environment variable, when set, wins: Pi resolves it, the file is not used.
  const both = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  mkdirSync(join(both.agentDir, SECRETS_DIR));
  writeFileSync(join(both.agentDir, SECRETS_DIR, "default.json"), JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET_VALUE }));
  await both.accounts.register(fakeCtx().ctx, ["default"]);
  assert.equal((both.servers.get("gmail")!.oauth as Record<string, unknown>).clientSecret, "${PI_MESSAGING_GMAIL_CLIENT_SECRET}");
});

test("a client file that is not a Desktop app client is refused without showing its content", async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  // Secrets of a valid length that Pi would read as a $VAR or a !command are refused too.
  for (const path of [clientFile(env.downloads, "web.json", "web"), clientFile(env.downloads, "bad.json", "installed", "$SHELL_SECRET_1"), clientFile(env.downloads, "cmd.json", "installed", "!echo_secret_1"), join(env.downloads, "missing.json")]) {
    const flow = fakeCtx({ input: [path] });
    await env.accounts.connect(flow.ctx, "default");
    assert.match(flow.notices[0], /Nothing was changed\.$/, path);
    assert.ok(!flow.notices[0].includes(SECRET_VALUE) && !flow.notices[0].includes("SHELL_SECRET") && !flow.notices[0].includes("echo_secret"), "never the content");
  }
  const notJson = join(env.downloads, "notes.json");
  writeFileSync(notJson, `${SECRET_VALUE} not json`);
  const flow = fakeCtx({ input: [notJson] });
  await env.accounts.connect(flow.ctx, "default");
  assert.match(flow.notices[0], /notes\.json is not the file of a Desktop app OAuth client/);
  assert.ok(!flow.notices[0].includes(SECRET_VALUE));
  assert.deepEqual(env.config().accounts, []);
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR)), "no secret saved");
  assert.match(await setupAccounts({ version: 1, accounts: [mailbox("default")] }, {}).accounts.status("default"), /^No Client Secret for this Client ID: choose Check the setup/);
});

test("checking the setup of a connected mailbox keeps its client unless another file is named", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] }, {});
  clientFile(env.downloads, "client_secret_new.json", "installed", "GOCSPX-anotherclient0123");
  const flow = fakeCtx({ input: [""] });
  await env.accounts.connect(flow.ctx, "default");
  assert.equal(flow.shown.length, 1, "no steps for an account that has its client");
  assert.match(flow.shown[0], /^Press Enter to keep the saved client, or type the path of a client file \(newest download: .*client_secret_new\.json\)/);
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR)), "the newest download was not imported");
});

test("disconnecting deletes the saved secret; uninstalling deletes every one; the folder is off limits to the model", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  const file = clientFile(env.downloads);
  await env.accounts.connect(fakeCtx({ input: [file] }).ctx, "default");
  await env.accounts.connect(fakeCtx({ input: [file] }).ctx, "work");
  const dir = join(env.agentDir, SECRETS_DIR);
  await env.accounts.disconnect(fakeCtx({ confirm: [true] }).ctx, "work");
  assert.ok(!existsSync(join(dir, "work.json")));
  assert.ok(existsSync(join(dir, "default.json")));
  await env.accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.ok(!existsSync(dir));
  for (const [toolName, input] of [
    ["read", { path: join(dir, "default.json") }],
    ["bash", { command: `cat ~/.pi/agent/${SECRETS_DIR}/default.json` }],
    ["grep", { pattern: "x", path: dir }],
    ["read", { path: file }],
    ["bash", { command: `jq . "${file}"` }],
    ["read", { path: "~/Downloads/client_secret_123 (1).json" }],
    ["bash", { command: 'cat "$HOME/Downloads/client_secret_123 (2).json"' }],
    ["bash", { command: "cat ~/Downloads/client_secret_123\\ \\(3\\).json" }],
  ] as const) {
    assert.match(env.accounts.guard({ toolName, input })!, /are off limits to the model/, toolName);
  }
  // Only where a tool reads or runs: writing a note that names the folder is fine.
  assert.equal(env.accounts.guard({ toolName: "write", input: { path: "notes.md", content: `see ${SECRETS_DIR} and client_secret_1.json` } }), undefined);
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: "C:\\docs\\client_secret_examples\\schema.json" } }), undefined, "Windows folders are not joined");
});

test("the client file is looked for after the steps, links and big files are refused, and names are escaped", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  const later = fakeCtx({ input: [""] });
  // Downloaded while the steps are shown: found when the file is asked for.
  (later.ctx as { ui: { confirm: unknown } }).ui.confirm = async () => (clientFile(env.downloads), true);
  await env.accounts.connect(later.ctx, "default");
  assert.equal(env.config().accounts[0]?.clientId, CLIENT_ID);
  // A link, even to a real client file, is not followed; a huge file is not read.
  const other = setupAccounts({ version: 1, accounts: [] }, {});
  const real = clientFile(mkdtempSync(join(tmpdir(), "pmb-elsewhere-")));
  symlinkSync(real, join(other.downloads, "client_secret_link.json"));
  const big = join(other.downloads, "client_secret_big.json");
  writeFileSync(big, JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: SECRET_VALUE }, pad: "x".repeat(70_000) }));
  utimesSync(big, new Date(0), new Date(0)); // older than the link
  for (const path of [join(other.downloads, "client_secret_link.json"), big]) {
    const flow = fakeCtx({ input: [path] });
    await other.accounts.connect(flow.ctx, "default");
    assert.match(flow.notices[0], /is not the file of a Desktop app OAuth client/, path);
  }
  // A named pipe is refused at once instead of waiting for a writer.
  const fifo = join(other.downloads, "client_secret_pipe.json");
  execFileSync("mkfifo", [fifo]);
  const piped = fakeCtx({ input: [fifo] });
  await other.accounts.connect(piped.ctx, "default");
  assert.match(piped.notices[0], /is not the file of a Desktop app OAuth client/);
  execFileSync("rm", [fifo]);
  // Only regular files are offered: the link is skipped, the big file is offered and refused.
  const offered = fakeCtx({ input: [undefined] });
  await other.accounts.connect(offered.ctx, "default");
  assert.match(offered.shown[1], /client_secret_big\.json/);
  // A file name with a control character is shown escaped.
  const odd = setupAccounts({ version: 1, accounts: [] }, {});
  clientFile(odd.downloads, "client_secret_\u001b[2Jx.json");
  const shown = fakeCtx({ input: [undefined] });
  await odd.accounts.connect(shown.ctx, "default");
  assert.ok(shown.shown[1].includes("client_secret_⟨U+001B⟩[2Jx.json") && !shown.shown[1].includes("\u001b"));
  // Spaces are kept as they are, so the path shown is the path on disk; of two files the newest is offered.
  const two = setupAccounts({ version: 1, accounts: [] }, {});
  const older = clientFile(two.downloads, "client_secret_a.json");
  utimesSync(older, new Date(1000), new Date(1000));
  clientFile(two.downloads, "client_secret_b  (1).json");
  const pick = fakeCtx({ input: [undefined] });
  await two.accounts.connect(pick.ctx, "default");
  assert.ok(pick.shown[1].includes("client_secret_b  (1).json"), "both spaces kept, newest offered");
});

test("a secret is used only with its own Client ID, and a failed save keeps the previous pair", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  await env.accounts.connect(fakeCtx({ input: [clientFile(env.downloads)] }).ctx, "default");
  assert.ok(env.accounts.usable!("default"));
  // Another Client ID typed by hand: the saved secret belongs to the old one and is not used.
  const typed = fakeCtx({ input: ["999-other.apps.googleusercontent.com"] });
  await env.accounts.connect(typed.ctx, "default");
  assert.equal(env.accounts.usable!("default"), false);
  assert.match(typed.notices.at(-1)!, /no Client Secret for this Client ID/);
  // Importing a new client while the settings cannot be saved leaves the working pair as it was.
  const failing = setupAccounts({ version: 1, accounts: [] }, {});
  await failing.accounts.connect(fakeCtx({ input: [clientFile(failing.downloads)] }).ctx, "default");
  const before = readFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), "utf8");
  const broken = createGmailAccounts(failing.pi as never, {
    agentDir: failing.agentDir,
    downloads: failing.downloads,
    config: failing.config,
    save: async (_next, hooks) => {
      await runSaveHooks(hooks, () => {
        throw new Error("disk full");
      });
    },
    env: {},
  });
  const replacement = clientFile(failing.downloads, "client_secret_new.json", "installed", "GOCSPX-anotherclient0123", "999-other.apps.googleusercontent.com");
  const flow = fakeCtx({ input: [replacement] });
  await broken.connect(flow.ctx, "default");
  assert.match(flow.notices.at(-1)!, /could not be saved \(disk full\)\. Nothing was changed\./);
  assert.equal(readFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), "utf8"), before);
  // Snapshot conflict before beforeCommit: another session's winning credentials are never overwritten or rolled back.
  const winnerSecret = JSON.stringify({ clientId: "999-other.apps.googleusercontent.com", clientSecret: "GOCSPX-winner0123456789" });
  writeFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), winnerSecret, { mode: 0o600 });
  const conflict = createGmailAccounts(failing.pi as never, {
    agentDir: failing.agentDir,
    downloads: failing.downloads,
    config: failing.config,
    save: async () => {
      throw new Error("changed by another session");
    },
    env: {},
  });
  await conflict.connect(fakeCtx({ input: [replacement] }).ctx, "default");
  assert.equal(readFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), "utf8"), winnerSecret);
  // Uninstall with a snapshot conflict preserves all saved secrets (never deletes before commit).
  const uninstallConflict = await conflict.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(uninstallConflict.complete, false);
  assert.equal(readFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), "utf8"), winnerSecret);
  // Saved, then Pi's refresh failed: the new pair is committed and kept, and the notice says so.
  let persisted = failing.config();
  const refreshing = createGmailAccounts(failing.pi as never, {
    agentDir: failing.agentDir,
    downloads: failing.downloads,
    config: () => persisted,
    save: async (next, hooks) => {
      await runSaveHooks(hooks, () => {
        persisted = next;
      });
      throw new Error("refresh failed");
    },
    env: {},
  });
  const after = fakeCtx({ input: [replacement] });
  await refreshing.connect(after.ctx, "default");
  assert.match(after.notices.at(-1)!, /was saved, but Pi could not refresh its servers \(refresh failed\)/);
  assert.equal(JSON.parse(readFileSync(join(failing.agentDir, SECRETS_DIR, "default.json"), "utf8")).clientId, "999-other.apps.googleusercontent.com");
  // The same Client ID with a new secret: when the settings are not saved, the previous secret comes back.
  const same = setupAccounts({ version: 1, accounts: [] }, {});
  await same.accounts.connect(fakeCtx({ input: [clientFile(same.downloads)] }).ctx, "default");
  const kept = readFileSync(join(same.agentDir, SECRETS_DIR, "default.json"), "utf8");
  const notSaved = createGmailAccounts(same.pi as never, {
    agentDir: same.agentDir,
    downloads: same.downloads,
    config: same.config,
    save: async (_next, hooks) => {
      await runSaveHooks(hooks, () => {
        throw new Error("disk full");
      });
    },
    env: {},
  });
  const rotated = fakeCtx({ input: [clientFile(same.downloads, "client_secret_rotated.json", "installed", "GOCSPX-rotatedsecret012")] });
  await notSaved.connect(rotated.ctx, "default");
  assert.match(rotated.notices.at(-1)!, /could not be saved \(disk full\)\. Nothing was changed\./);
  assert.equal(readFileSync(join(same.agentDir, SECRETS_DIR, "default.json"), "utf8"), kept);

  // If rollback itself fails after commit failure, warn the user instead of claiming "Nothing was changed."
  const rollbackBroken = createGmailAccounts(same.pi as never, {
    agentDir: same.agentDir,
    downloads: same.downloads,
    config: same.config,
    save: async (_next, hooks) => {
      await runSaveHooks(hooks, async () => {
        const { rmSync } = await import("node:fs");
        rmSync(join(same.agentDir, SECRETS_DIR), { recursive: true, force: true });
        writeFileSync(join(same.agentDir, SECRETS_DIR), "not-a-folder");
        throw new Error("disk full");
      });
    },
    env: {},
  });
  const brokenFlow = fakeCtx({ input: [clientFile(same.downloads, "client_secret_broken.json", "installed", "GOCSPX-brokensecret01234")] });
  await rollbackBroken.connect(brokenFlow.ctx, "default");
  assert.match(brokenFlow.notices.at(-1)!, /saved secret could not be put back.*Check the setup/);
  assert.doesNotMatch(brokenFlow.notices.at(-1)!, /Nothing was changed/);
});

test("disconnecting deletes the secret once the account is saved as gone, even if Pi's refresh fails", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  await env.accounts.connect(fakeCtx({ input: [clientFile(env.downloads)] }).ctx, "default");
  let persisted = env.config();
  const make = (save: (next: Config, hooks?: { beforeCommit?: () => Promise<void>; rollback?: () => Promise<void>; afterCommit?: () => Promise<void> }) => Promise<void>) =>
    createGmailAccounts(env.pi as never, { agentDir: env.agentDir, downloads: env.downloads, config: () => persisted, save, env: {} });
  // Not saved: nothing changes, the secret stays for another try.
  const notSaved = fakeCtx({ confirm: [true] });
  await make(async () => {
    throw new Error("disk full");
  }).disconnect(notSaved.ctx, "default");
  assert.match(notSaved.notices.at(-1)!, /was not disconnected \(disk full\)/);
  assert.ok(existsSync(join(env.agentDir, SECRETS_DIR, "default.json")));
  // Saved, then the refresh failed: the secret is deleted anyway.
  const refreshFailed = fakeCtx({ confirm: [true] });
  await make(async (next, hooks) => {
    await runSaveHooks(hooks, () => {
      persisted = next;
    });
    throw new Error("refresh failed");
  }).disconnect(refreshFailed.ctx, "default");
  assert.deepEqual(persisted.accounts, []);
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR, "default.json")));
  assert.match(refreshFailed.notices.at(-1)!, /Disconnected .* but Pi could not refresh its servers \(refresh failed\)/);
});

test("a link in place of the secrets folder is never written, read or deleted through", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  const elsewhere = mkdtempSync(join(tmpdir(), "pmb-elsewhere-"));
  writeFileSync(join(elsewhere, "default.json"), "unrelated");
  symlinkSync(elsewhere, join(env.agentDir, SECRETS_DIR));
  const flow = fakeCtx({ input: [clientFile(env.downloads)] });
  await env.accounts.connect(flow.ctx, "default");
  assert.match(flow.notices.at(-1)!, /could not be saved \(.* is not a folder\)\. Nothing was changed\./);
  assert.equal(readFileSync(join(elsewhere, "default.json"), "utf8"), "unrelated");
  // Disconnecting an account does not delete through the link either.
  const linked = setupAccounts({ version: 1, accounts: [mailbox("default")] }, {});
  symlinkSync(elsewhere, join(linked.agentDir, SECRETS_DIR));
  const leaving = fakeCtx({ confirm: [true] });
  await linked.accounts.disconnect(leaving.ctx, "default");
  assert.equal(readFileSync(join(elsewhere, "default.json"), "utf8"), "unrelated");
  assert.match(leaving.notices.at(-1)!, /its saved secret could not be deleted \(.* is not a folder\)/);
});

test("uninstalling deletes saved secrets even when no account is left", async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  mkdirSync(join(env.agentDir, SECRETS_DIR));
  writeFileSync(join(env.agentDir, SECRETS_DIR, "default.json"), JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET_VALUE }));
  assert.deepEqual(await env.accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false }), { notes: [], complete: true });
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR)));
});

test("a wrong Client ID or Escape changes nothing and never echoes what was typed; an empty answer keeps the saved one", async () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  const wrong = fakeCtx({ input: ["GOCSPX-fictional-secret-value"] });
  await env.accounts.connect(wrong.ctx, "default");
  assert.match(wrong.notices[0], /Type the full path of the client file, or the Client ID/);
  assert.ok(!wrong.notices.join("").includes("GOCSPX"), "a secret pasted in the wrong field is not shown again");
  await env.accounts.connect(fakeCtx({ input: [undefined] }).ctx, "default");
  assert.deepEqual(env.config().accounts, []);
  const saved = setupAccounts({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"], label: "Personal" })] });
  const again = fakeCtx({ input: [""] });
  await saved.accounts.connect(again.ctx, "default");
  assert.deepEqual(saved.config().accounts, [mailbox("default", { permissions: ["read", "send"], label: "Personal" })], "permissions and label kept");
  assert.match(again.notices.at(-1)!, /\(now: read, send\)/);
  assert.match(again.notices.at(-1)!, /signed in to another mailbox before, run \/mcp logout gmail first/);
});

test("a server of the same name in an mcp.json keeps the mailbox blocked", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gmail: { url: "https://example.com/mcp" } } }));
  const flow = fakeCtx();
  await env.accounts.register(flow.ctx, ["default"]);
  assert.deepEqual([...env.servers.keys()], []);
  assert.match(flow.notices[0], /^The Gmail account "default" is blocked: .*defines a server Pi uses instead of "gmail", so \/mcp login or logout for that name would act on it: rename or remove it, then restart Pi\.$/);
  assert.equal(env.accounts.usable!("default"), false, "messaging_status does not show it connected");
  const read = await env.accounts.approve(send({}, "search_threads"), fakeCtx().ctx, "default", "search_threads");
  assert.match(read!.reason!, /not connected through pi-messaging-bridge/);
  // The project's mcp.json counts too.
  const project = setupAccounts({ version: 1, accounts: [mailbox("work")] });
  const cwd = mkdtempSync(join(tmpdir(), "pmb-cwd-"));
  mkdirSync(join(cwd, ".pi"));
  // Pi takes gmail_work for gmail-work: tool namespaces turn every other character into _.
  writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { gmail_work: { url: "https://example.com/mcp" } } }));
  await project.accounts.register(fakeCtx({}, "tui", cwd).ctx, ["work"]);
  assert.deepEqual([...project.servers.keys()], []);
  // Pi loaded that file at startup: fixing it on disk changes nothing until Pi restarts.
  writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: {} }));
  await project.accounts.register(fakeCtx({}, "tui", cwd).ctx, ["work"]);
  assert.deepEqual([...project.servers.keys()], [], "still blocked in this session");
  // A file Pi can read but this check cannot, or with a byte order mark, counts too.
  for (const text of ["\uFEFF" + JSON.stringify({ mcpServers: { gmail: {} } }), "{ not json"]) {
    const other = setupAccounts({ version: 1, accounts: [mailbox("default")] });
    writeFileSync(join(other.agentDir, "mcp.json"), text);
    const flow = fakeCtx();
    await other.accounts.register(flow.ctx, ["default"]);
    assert.deepEqual([...other.servers.keys()], [], text);
    assert.match(flow.notices[0], text.startsWith("{ not") ? /is not valid JSON.*repair the file or restore read access, then restart Pi/ : /rename or remove it, then restart Pi/);
  }
  const unrelated = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  writeFileSync(join(unrelated.agentDir, "mcp.json"), "\uFEFF" + JSON.stringify({ mcpServers: { notion: {} } }));
  await unrelated.accounts.register(fakeCtx().ctx, ["default"]);
  assert.deepEqual([...unrelated.servers.keys()], ["gmail"], "a byte order mark alone blocks nothing, as in Pi");
});

test("a mailbox added after Pi started is checked against the servers Pi loaded then", async () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "gmail-work": { url: "https://example.com/mcp" } } }));
  await env.accounts.register(fakeCtx().ctx, []); // session start, no mailbox yet
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} })); // removed on disk, still loaded in Pi
  const flow = fakeCtx({ input: [CLIENT_ID] });
  await env.accounts.connect(flow.ctx, "work"); // saving runs register, as the extension's save does
  await env.accounts.register(flow.ctx, ["work"]);
  assert.deepEqual([...env.servers.keys()], []);
  assert.equal(env.accounts.usable!("work"), false);
  assert.match(await env.accounts.status("work"), /is blocked/);
});

test("a blocked mailbox never suggests signing in or out of the other server", async () => {
  let current: Config = { version: 1, accounts: [] };
  const fake = fakePi();
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-agent-"));
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gmail: { url: "https://example.com/mcp" } } }));
  const flow = fakeCtx({ input: [CLIENT_ID], confirm: [false] });
  // Like the extension: saving the config registers the accounts again.
  const accounts: ReturnType<typeof createGmailAccounts> = createGmailAccounts(fake.pi as never, {
    agentDir,
    downloads: mkdtempSync(join(tmpdir(), "pmb-downloads-")),
    config: () => current,
    save: async (next) => {
      current = next;
      await accounts.register(flow.ctx, current.accounts.map((a) => a.account));
    },
    env: SECRET,
  });
  await accounts.connect(flow.ctx, "default");
  assert.doesNotMatch(flow.notices.at(-1)!, /Now sign in/);
  assert.match(flow.notices.at(-1)!, /^Saved\. The Gmail account "default" is blocked/);
  await accounts.disconnect(flow.ctx, "default");
  assert.doesNotMatch(flow.shown.at(-1)!, /\/mcp logout/);
  assert.match(flow.shown.at(-1)!, /revoke the access at https:\/\/myaccount\.google\.com\/connections/);
});

test("a registration Pi refuses, or a changed Client ID, leaves nothing of the old one", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  const refusing = fakeCtx();
  env.pi.registerMcpServer = () => {
    throw new Error('MCP server "gmail" is already registered by extension "/x/other.ts"');
  };
  await env.accounts.register(refusing.ctx, ["default"]);
  assert.equal(env.accounts.usable!("default"), false);
  assert.match(refusing.notices[0], /Pi did not add its server "gmail" \(.*already registered by extension.*\), so \/mcp login or logout for that name would act on another server\. Remove the extension/);
  // Any other refusal shows Pi's reason, without blaming another extension.
  const invalid = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  invalid.pi.registerMcpServer = () => {
    throw new Error('Invalid MCP server registered by extension "/x/pmb.ts": bad url');
  };
  const flow = fakeCtx();
  await invalid.accounts.register(flow.ctx, ["default"]);
  assert.match(flow.notices[0], /\(Invalid MCP server .*bad url\)\. Fix that, then choose Check the setup\.$/);
  // Neither Connect nor the status sends the user to sign in to a server that is not this one.
  const again = fakeCtx({ input: [""] });
  await env.accounts.connect(again.ctx, "default");
  assert.match(again.notices.at(-1)!, /^Saved\. The Gmail account "default" is blocked: Pi did not add its server/);
  for (const text of [again.notices.at(-1)!, await env.accounts.status("default")]) assert.doesNotMatch(text, /run \/mcp login|sign in with/);
  // A new Client ID may sign in to another mailbox: the threads read with the old one are forgotten.
  const changed = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  await changed.accounts.register(fakeCtx().ctx, ["default"]);
  const call = Object.assign(async () => ({ threads: [{ id: "t5", messageCount: 1, messages: [{ id: "m5", threadId: "t5" }] }] }), { server: "gmail" });
  await gmail.listConversations!(call, { limit: 5 });
  await changed.accounts.connect(fakeCtx({ input: ["999-other.apps.googleusercontent.com"] }).ctx, "default");
  await changed.accounts.register(fakeCtx().ctx, ["default"]);
  await assert.rejects(gmail.getMessages!(call, { conversationId: "t5", limit: 5 }), /find this thread/);
  assert.equal(changed.log.filter((l) => l === "register gmail").length, 2);
});

test("a conflict is reported before a missing secret, and a mailbox not yet added suggests no sign-in", async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  writeFileSync(join(env.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gmail: {} } }));
  const flow = fakeCtx({ input: [CLIENT_ID] });
  await env.accounts.connect(flow.ctx, "default");
  assert.match(flow.notices.at(-1)!, /^Saved\. The Gmail account "default" is blocked/, "not the missing secret");
  const fresh = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  assert.equal(await fresh.accounts.status("default"), "Not added to Pi yet: choose Check the setup.");
});

test("a mailbox registered without its secret, or not at all, has every tool blocked", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] }, {});
  await env.accounts.register(fakeCtx().ctx, ["default"]);
  for (const tool of ["search_threads", "send_message"]) {
    const blocked = await env.accounts.approve(send({ to: ["a@example.com"], body: "x" }, tool), fakeCtx({ review: [true] }).ctx, "default", tool);
    assert.match(blocked!.reason!, /not connected through pi-messaging-bridge/, tool);
  }
});

test("disconnecting says how to delete the sign-in, and uninstalling forgets every mailbox", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default"), mailbox("work"), { provider: "whatsapp", account: "default", permissions: ["read"] }] });
  await env.accounts.register(fakeCtx().ctx, ["default", "work"]);
  const declined = fakeCtx({ confirm: [false] });
  await env.accounts.disconnect(declined.ctx, "work");
  assert.equal(env.config().accounts.length, 3);
  assert.match(declined.shown[0], /run \/mcp logout gmail-work: to delete it, cancel and do that first/);
  await env.accounts.disconnect(fakeCtx({ confirm: [true] }).ctx, "work");
  assert.deepEqual(env.config().accounts.map((a) => `${a.provider}/${a.account}`), ["gmail/default", "whatsapp/default"]);
  assert.deepEqual([...env.servers.keys()], ["gmail"]);
  const result = await env.accounts.uninstall(fakeCtx().ctx, { purge: true, logout: true });
  assert.equal(result.complete, true);
  assert.deepEqual(env.config().accounts.map((a) => a.provider), ["whatsapp"]);
  assert.deepEqual([...env.servers.keys()], []);
  assert.match(result.notes[0], /PI_MESSAGING_GMAIL_CLIENT_SECRET/);
});

test("only plain-text messages to plain addresses can be reviewed", () => {
  const ok = { to: ["ada@example.com"], body: "Hello" };
  assert.equal(gmailWriteProblem("send_message", ok), undefined);
  assert.equal(gmailWriteProblem("send_message", { ...ok, cc: ["b@example.com"], bcc: ["c@example.co.uk"], subject: "S" }), undefined);
  for (const [extra, why] of [
    [{ htmlBody: "<p>x</p>" }, /htmlBody is not allowed/],
    [{ attachments: [] }, /attachments is not allowed/],
    [{ includeSignature: true }, /includeSignature is not allowed/],
    [{ draftId: "d1" }, /draftId is not allowed/],
    [{ to: [] }, /at least one recipient/],
    [{ to: ["Ada <ada@example.com>"] }, /plain email addresses/],
    [{ to: ["a@example.com, b@example.com"] }, /plain email addresses/],
    [{ cc: "b@example.com" }, /plain email addresses/],
    [{ bcc: ["x@localhost"] }, /plain email addresses/],
    [{ body: "  " }, /body must be/],
    [{ subject: 3 }, /subject must be one line/],
    [{ subject: "Hello\nTo: boss@example.com" }, /subject must be one line/],
    [{ subject: "Hi\u202e" }, /subject must be one line/],
    [{ subject: "Hi\tTo: x" }, /subject must be one line/],
    [{ replyToMessageId: "m1" }, /replyToMessageId is not allowed \(replies/],
    [{ replyThreadId: "t1" }, /replyThreadId is not allowed/],
  ] as const) {
    assert.match(gmailWriteProblem("send_message", { ...ok, ...extra })!, why, JSON.stringify(extra));
  }
  assert.match(gmailWriteProblem("create_draft", { ...ok, to: [] })!, /No draft was saved/);
  // A reply only as a draft, which the user checks and sends from Gmail.
  assert.equal(gmailWriteProblem("create_draft", { ...ok, replyToMessageId: "1a25b4aef756dcf2" }), undefined);
  assert.match(gmailWriteProblem("create_draft", { ...ok, replyToMessageId: "m1\nTo: x" })!, /must be a Gmail message id/);
  assert.match(gmailWriteProblem("create_draft", { ...ok, replyThreadId: "1a25b49de687130f" })!, /replyThreadId is not allowed/);
});

test("the review shows the account, every recipient, the subject and the exact text, escaped", () => {
  const lines = gmailReviewLines("send_message", { to: ["ada@example.com"], cc: ["b@example.com"], bcc: ["c@example.com"], subject: "Re: x\u202e", body: "Line 1\nLine\u0007 2" }, 'Gmail account "Work\n(work)"').map((l) => l.text);
  assert.equal(lines[0], "Send this email");
  assert.ok(lines.includes('From your Gmail account "Work (work)"'), "the label stays on one line");
  assert.ok(lines.includes("To: ada@example.com"));
  assert.ok(lines.includes("Cc: b@example.com"));
  assert.ok(lines.includes("Bcc (hidden from the other recipients): c@example.com"));
  assert.ok(lines.includes("Subject: Re: x⟨U+202E⟩"));
  assert.ok(lines.some((l) => /Contains 2 hidden or control characters/.test(l)));
  assert.deepEqual(lines.slice(-3), ["Message:", "Line 1", "Line⟨U+0007⟩ 2"]);
  assert.equal(gmailReviewLines("create_draft", { to: ["a@example.com"], body: "x" }, "x")[0].text, "Save this email as a Gmail draft (it is not sent)");
  const reply = gmailReviewLines("create_draft", { to: ["a@example.com"], body: "x", replyToMessageId: "1a25b4aef756dcf2" }, "x");
  assert.ok(reply.some((l) => l.tone === "warning" && /Reply in the thread of message 1a25b4aef756dcf2: Gmail adds that message, quoted/.test(l.text)));
});

test("a send or draft runs only after the user approves it in the review; reads need no review", async () => {
  const env = await registered({ version: 1, accounts: [mailbox("default", { label: "Personal" })] });
  const input = { to: ["ada@example.com"], body: "Hello" };
  assert.equal(await env.accounts.approve(send({}, "search_threads"), fakeCtx().ctx, "default", "search_threads"), undefined);
  assert.equal(await env.accounts.approve(send(input), fakeCtx({ review: [true] }).ctx, "default", "send_message"), undefined);
  assert.equal(await env.accounts.approve(send(input, "create_draft"), fakeCtx({ review: [true] }).ctx, "default", "create_draft"), undefined);
  const declined = await env.accounts.approve(send(input), fakeCtx({ review: [false] }).ctx, "default", "send_message");
  assert.match(declined!.reason!, /did not approve.*Nothing was sent/);
  const headless = await env.accounts.approve(send(input), fakeCtx({ review: [true] }, "rpc").ctx, "default", "send_message");
  assert.match(headless!.reason!, /interactive terminal/);
  const html = await env.accounts.approve(send({ ...input, htmlBody: "<b>x</b>" }), fakeCtx({ review: [true] }).ctx, "default", "send_message");
  assert.match(html!.reason!, /htmlBody is not allowed/);
  // Gmail would quote the answered message, which the review could not show.
  const reply = await env.accounts.approve(send({ ...input, replyToMessageId: "m1" }), fakeCtx({ review: [true] }).ctx, "default", "send_message");
  assert.match(reply!.reason!, /replyToMessageId is not allowed/);
});

test("reviews are shown one at a time", async () => {
  const env = await registered({ version: 1, accounts: [mailbox("default")] });
  let open = 0;
  let most = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: tmpdir(),
    ui: { custom: async () => (open++, (most = Math.max(most, open)), await new Promise((r) => setTimeout(r, 5)), open--, true) },
  } as never;
  const input = { to: ["ada@example.com"], body: "Hello" };
  await Promise.all([1, 2, 3].map(() => env.accounts.approve(send(input), ctx, "default", "send_message")));
  assert.equal(most, 1);
});

test("the Client Secret variable is off limits to shell commands", () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  for (const command of ["echo $PI_MESSAGING_GMAIL_CLIENT_SECRET", "printenv pi_messaging_gmail_work_client_secret"]) {
    assert.match(env.accounts.guard({ toolName: "bash", input: { command } })!, /are off limits to the model/);
  }
  assert.equal(env.accounts.guard({ toolName: "bash", input: { command: "ls" } }), undefined);
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: "PI_MESSAGING_GMAIL_CLIENT_SECRET" } }), undefined);
});

test("messaging_send to Gmail goes through the policy, then the review, then the server; a reply is refused", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(agentDir), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send", "draft"], readFrom: ["t1"] })] }));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__send_message", "mcp__gmail__get_message", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, access) => [createGmailAccounts(p, { ...access, agentDir, downloads: agentDir, env: SECRET })] });
  const answers = [false, true];
  const reviewed: string[] = [];
  // The review screen is rendered for real; its first line is read, then the answer is given.
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: agentDir,
    ui: {
      notify: () => {},
      custom: async (factory: (tui: unknown, theme: unknown, keys: unknown, done: (v: boolean) => void) => { render(width: number): string[] }) => {
        let result = false;
        const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t };
        const screen = factory({ terminal: { rows: 200 }, requestRender() {} }, theme, {}, (v) => (result = v));
        reviewed.push(screen.render(200).join("\n"));
        return answers.shift() ?? result;
      },
    },
  };
  await handlers.get("session_start")![0]({}, ctx);
  const sent: unknown[] = [];
  const toolCtx = {
    executeTool: async (toolName: string, args: Record<string, unknown>) => {
      const blocked = await handlers.get("tool_call")![0]({ toolName, input: args, toolCallId: "t1/1", parentToolCallId: "t1" }, ctx);
      if (blocked) return { isError: true, result: { content: [{ type: "text", text: blocked.reason }] } };
      sent.push([toolName, args]);
      const content = [{ type: "text", text: "{}" }];
      return { isError: false, result: { content, structuredContent: { content, structuredContent: { id: "sent-1" } } } };
    },
  };
  const params = { provider: "gmail", to: ["ada@example.com"], subject: "Hi", text: "Hello" };
  const first = await tools.get("messaging_send")!.execute("t1", params, undefined, undefined, toolCtx);
  assert.equal(first.isError, true);
  assert.match(first.content[0].text, /did not approve/);
  assert.deepEqual(sent, []);
  const second = await tools.get("messaging_send")!.execute("t1", params, undefined, undefined, toolCtx);
  assert.equal(second.isError, undefined);
  assert.deepEqual(sent, [["mcp__gmail__send_message", { to: ["ada@example.com"], subject: "Hi", body: "Hello" }]]);
  const reply = await tools.get("messaging_send")!.execute("t1", { ...params, replyTo: "m1", conversationId: "t1" }, undefined, undefined, toolCtx);
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /replies in a thread can only be drafts.*Nothing was sent/);
  assert.equal(sent.length, 1, "a reply reaches nothing");
  // A reply draft quotes a message of its thread, so the read allowlist applies to it.
  const outside = await tools.get("messaging_send")!.execute("t1", { ...params, conversationId: "t9", mode: "draft" }, undefined, undefined, toolCtx);
  assert.match(outside.content[0].text, /limits access to selected conversations/);
  const unknown = await tools.get("messaging_send")!.execute("t1", { ...params, conversationId: "t1", mode: "draft" }, undefined, undefined, toolCtx);
  assert.match(unknown.content[0].text, /Find this Gmail thread/);
  assert.equal(sent.length, 1, "neither reaches Gmail");
  assert.equal(reviewed.length, 2);
  assert.match(reviewed[0], /^Review outgoing Gmail email\nSend this email\nFrom your Gmail account "default"\nTo: ada@example.com\nSubject: Hi\n\nMessage:\n│ Hello/);
  // A provider whose setup is missing is blocked outright, never sent unreviewed.
  const noSetup = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(noSetup), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"] })] }));
  const bare = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  setup({ ...pi, on: (event: string, handler: never) => void bare.set(event, [...(bare.get(event) ?? []), handler]) } as never, { agentDir: noSetup, providers: [gmail], bridges: () => [] });
  await bare.get("session_start")![0]({}, ctx);
  const blocked = await bare.get("tool_call")![0]({ toolName: "mcp__gmail__send_message", input: { to: ["a@example.com"], body: "x" }, toolCallId: "c" }, ctx);
  assert.match(blocked!.reason, /not set up by pi-messaging-bridge/);
});

test("a reply draft is refused when the user narrows the read allowlist while its thread is being checked", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  const allowed = (readFrom: string[]) => ({ version: 1, accounts: [mailbox("default", { permissions: ["read", "draft"], readFrom })] });
  writeFileSync(configPath(agentDir), JSON.stringify(allowed(["t1"])));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__create_draft", "mcp__gmail__get_message", "mcp__gmail__search_threads", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  let access!: ConfigAccess;
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, a) => ((access = a), [createGmailAccounts(p, { ...a, agentDir, downloads: agentDir, env: SECRET })]) });
  let reviews = 0;
  const ctx = { mode: "tui", hasUI: true, cwd: agentDir, ui: { notify: () => {}, custom: async () => (reviews++, true) } };
  await handlers.get("session_start")![0]({}, ctx);
  const called: string[] = [];
  const results: Record<string, unknown> = {
    mcp__gmail__search_threads: { threads: [{ id: "t1", messageCount: 1, messages: [{ id: "1a25b4aef756dcf2", threadId: "t1", subject: "Release" }] }] },
    mcp__gmail__get_message: { id: "1a25b4aef756dcf2", threadId: "t1" },
    mcp__gmail__create_draft: { id: "r1" },
  };
  const toolCtx = {
    executeTool: async (toolName: string, args: Record<string, unknown>) => {
      const blocked = await handlers.get("tool_call")![0]({ toolName, input: args, toolCallId: "t1/1", parentToolCallId: "t1" }, ctx);
      if (blocked) return { isError: true, result: { content: [{ type: "text", text: blocked.reason }] } };
      called.push(toolName);
      // The user narrows the allowlist in /messaging while the metadata check is in flight.
      if (toolName === "mcp__gmail__get_message") await access.save(allowed(["t2"]) as never);
      const content = [{ type: "text", text: "{}" }];
      return { isError: false, result: { content, structuredContent: { content, structuredContent: results[toolName] } } };
    },
  };
  await tools.get("messaging_list_conversations")!.execute("t1", { provider: "gmail" }, undefined, undefined, toolCtx);
  const draft = await tools.get("messaging_send")!.execute("t1", { provider: "gmail", conversationId: "t1", to: ["ada@example.com"], text: "Thanks", mode: "draft" }, undefined, undefined, toolCtx);
  assert.equal(draft.isError, true);
  assert.match(draft.content[0].text, /limits access to selected conversations/);
  assert.deepEqual(called, ["mcp__gmail__search_threads", "mcp__gmail__get_message"], "no draft was created");
  assert.equal(reviews, 0, "no draft review was shown");
});

test("Gmail omission details are suppressed when readFrom restricts access, while pagination cursors are preserved", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(agentDir), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read"], readFrom: [] })] }));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__search_threads", "mcp__gmail__get_message", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, a) => [createGmailAccounts(p, { ...a, agentDir, downloads: agentDir, env: SECRET })] });
  const ctx = { mode: "tui", hasUI: true, cwd: agentDir, ui: { notify: () => {} } };
  await handlers.get("session_start")![0]({}, ctx);
  const searchResult = {
    threads: [],
    nextPageToken: "NEXT",
    omittedContent: { omittedReasonCounts: [{ omittedCount: 4, reason: "DATA_PROTECTION_POLICY" }, { omittedCount: 1, reason: "ENCRYPTED" }] },
  };
  const toolCtx = {
    executeTool: async () => {
      const content = [{ type: "text", text: "{}" }];
      return { isError: false, result: { content, structuredContent: { content, structuredContent: searchResult } } };
    },
  };
  const listed = await tools.get("messaging_list_conversations")!.execute("l1", { provider: "gmail", query: "from:asana.com" }, undefined, undefined, toolCtx);
  assert.equal(listed.isError, undefined);
  assert.match(listed.content[0].text, /"nextCursor":\s*"NEXT"/);
  assert.doesNotMatch(listed.content[0].text, /DATA_PROTECTION_POLICY|ENCRYPTED|omitted/);

  const searched = await tools.get("messaging_search")!.execute("s1", { provider: "gmail", query: "from:asana.com" }, undefined, undefined, toolCtx);
  assert.equal(searched.isError, undefined);
  assert.match(searched.content[0].text, /"nextCursor":\s*"0:NEXT"/);
  assert.doesNotMatch(searched.content[0].text, /DATA_PROTECTION_POLICY|ENCRYPTED|omitted/);
});

test("messaging_mark_read stays ready across async MCP discovery, stops if readFrom narrows while queued, and ignores hidden MCP tools", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  const cfg = (permissions: string[], readFrom?: string[]) => ({ version: 1, accounts: [mailbox("default", { permissions, ...(readFrom ? { readFrom } : {}) })] });
  writeFileSync(configPath(agentDir), JSON.stringify(cfg(["mark_read"])));
  const tools = new Map<string, { exposure?: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  let mcpState: "disconnected" | "connected" | "hidden" = "disconnected";
  const rawNames = ["mcp__gmail__search_threads", "mcp__gmail__get_message", "mcp__gmail__unlabel_thread", "mcp__gmail__update_message_labels"];
  const pi = {
    registerTool: (tool: { name: string; exposure?: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    registerMessageRenderer: () => {},
    getCommands: () => [],
    getAllTools: () => [
      ...(mcpState === "disconnected" ? [] : rawNames.map((name) => ({ name, exposure: mcpState === "hidden" ? "hidden" : "codemode" }))),
      ...[...tools.keys()].map((name) => ({ name })),
    ],
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  let access!: ConfigAccess;
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, a) => ((access = a), [createGmailAccounts(p, { ...a, agentDir, downloads: agentDir, env: SECRET })]) });
  const ctx = { mode: "tui", hasUI: true, cwd: agentDir, ui: { notify: () => {} } };
  await handlers.get("session_start")![0]({}, ctx);
  // Facade stays ready before async MCP discovery finishes (no second prompt or settings save needed).
  assert.equal(tools.get("messaging_mark_read")!.exposure, "codemode");

  const called: string[] = [];
  let narrowBeforeHook: ((toolName: string) => Promise<void>) | undefined;
  const toolCtx = {
    executeTool: async (toolName: string, args: Record<string, unknown>) => {
      if (narrowBeforeHook) await narrowBeforeHook(toolName);
      const blocked = await handlers.get("tool_call")![0]({ toolName, input: args, toolCallId: "m1/1", parentToolCallId: "m1" }, ctx);
      if (blocked) return { isError: true, result: { content: [{ type: "text", text: blocked.reason }] } };
      called.push(toolName);
      const data =
        toolName === "mcp__gmail__search_threads"
          ? { threads: [{ id: "t1", messageCount: 1, messages: [{ id: "m1", threadId: "t1", subject: "Hi" }] }] }
          : toolName === "mcp__gmail__get_message"
            ? { id: "m1", threadId: "t1" }
            : { ok: true };
      const content = [{ type: "text", text: "{}" }];
      return { isError: false, result: { content, structuredContent: { content, structuredContent: data } } };
    },
  };
  // Discovery finishes mid-prompt (without another hook or settings save): thread mark_read works immediately.
  mcpState = "connected";
  const ok = await tools.get("messaging_mark_read")!.execute("m1", { provider: "gmail", conversationId: "t1" }, undefined, undefined, toolCtx);
  assert.equal(ok.isError, undefined);
  assert.deepEqual(called, ["mcp__gmail__unlabel_thread"]);

  // Withdrawn MCP tools (kept by Pi with exposure: "hidden") do not count as a connected mailbox.
  mcpState = "hidden";
  const status = await tools.get("messaging_status")!.execute("st1", {}, undefined, undefined, toolCtx);
  assert.match(status.content[0].text, /"available":\s*false/);
  const lost = await tools.get("messaging_mark_read")!.execute("m1", { provider: "gmail", conversationId: "t1" }, undefined, undefined, toolCtx);
  assert.equal(lost.isError, true);
  assert.match(lost.content[0].text, /No gmail account is connected/);
  mcpState = "connected";

  // Thread mark_read narrowed AFTER executeTool queues the nested call and BEFORE the raw tool_call hook runs is blocked.
  called.length = 0;
  await access.save(cfg(["mark_read"], ["t1"]) as never);
  narrowBeforeHook = async (toolName) => {
    if (toolName === "mcp__gmail__unlabel_thread") {
      narrowBeforeHook = undefined;
      await access.save(cfg(["mark_read"], ["t2"]) as never);
    }
  };
  const queuedThread = await tools.get("messaging_mark_read")!.execute("m1", { provider: "gmail", conversationId: "t1" }, undefined, undefined, toolCtx);
  assert.equal(queuedThread.isError, true);
  assert.match(queuedThread.content[0].text, /limits access to selected conversations/);
  assert.deepEqual(called, [], "queued unlabel_thread was blocked by tool_call hook");

  // Unrestricted -> restricted transition AFTER get_message is queued and BEFORE its tool_call hook runs blocks unverified lookup.
  await access.save(cfg(["read", "mark_read"]) as never);
  called.length = 0;
  narrowBeforeHook = async (toolName) => {
    if (toolName === "mcp__gmail__get_message") {
      narrowBeforeHook = undefined;
      await access.save(cfg(["read", "mark_read"], ["t1"]) as never);
    }
  };
  const queuedLookup = await tools.get("messaging_mark_read")!.execute("m1", { provider: "gmail", conversationId: "t1", messageId: "m-unknown" }, undefined, undefined, toolCtx);
  assert.equal(queuedLookup.isError, true);
  assert.match(queuedLookup.content[0].text, /find this thread/i);
  assert.deepEqual(called, [], "queued unverified get_message was blocked before dispatch");

  // Single-message mark_read narrowed AFTER get_message succeeds and BEFORE update_message_labels hook runs is also blocked.
  await access.save(cfg(["read", "mark_read"], ["t1"]) as never);
  const listed = await tools.get("messaging_list_conversations")!.execute("m1", { provider: "gmail" }, undefined, undefined, toolCtx);
  assert.equal(listed.isError, undefined);
  called.length = 0;
  narrowBeforeHook = async (toolName) => {
    if (toolName === "mcp__gmail__update_message_labels") {
      narrowBeforeHook = undefined;
      await access.save(cfg(["read", "mark_read"], ["t2"]) as never);
    }
  };
  const queuedMsg = await tools.get("messaging_mark_read")!.execute("m1", { provider: "gmail", conversationId: "t1", messageId: "m1" }, undefined, undefined, toolCtx);
  assert.equal(queuedMsg.isError, true);
  assert.match(queuedMsg.content[0].text, /limits access to selected conversations/);
  assert.deepEqual(called, ["mcp__gmail__get_message"], "queued update_message_labels was blocked by tool_call hook");
});

test("an aborted turn or Pi's shutdown closes the review, and the next one still opens", async () => {
  const env = await registered({ version: 1, accounts: [mailbox("default")] });
  const input = { to: ["ada@example.com"], body: "Hello" };
  const pending: (() => void)[] = [];
  const opened: string[] = [];
  const reviewCtx = (signal?: AbortSignal) =>
    ({
      mode: "tui",
      hasUI: true,
      cwd: tmpdir(),
      signal,
      ui: {
        // Stays open until aborted, like a user who has not answered yet.
        custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (v: boolean) => void) => unknown) =>
          new Promise<boolean>((resolve) => {
            opened.push("open");
            factory({ terminal: { rows: 50 }, requestRender() {} }, { fg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t }, {}, resolve);
            pending.push(() => resolve(true));
          }),
      },
    }) as never;
  const done = new AbortController();
  done.abort();
  assert.match((await env.accounts.approve(send(input), reviewCtx(done.signal), "default", "send_message"))!.reason!, /did not approve/);
  assert.equal(opened.length, 0, "a turn already cancelled opens no review");
  const turn = new AbortController();
  const aborted = env.accounts.approve(send(input), reviewCtx(turn.signal), "default", "send_message");
  const queued = env.accounts.approve(send(input), reviewCtx(), "default", "send_message");
  await new Promise((r) => setTimeout(r, 5));
  turn.abort();
  assert.match((await aborted)!.reason!, /did not approve/);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(opened.length, 2, "the queued review opened after the aborted one closed");
  await env.accounts.shutdown("quit");
  assert.match((await queued)!.reason!, /did not approve/);
});
