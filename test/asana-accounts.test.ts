import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ASANA_MCP_URL, createAsanaAccounts, SECRETS_DIR, secretVariable } from "../src/asana/accounts.ts";
import { asana, forgetWorkspace } from "../src/providers/asana/index.ts";
import { asanaReviewLines, asanaWriteProblem } from "../src/review.ts";
import type { Config } from "../src/types/config.ts";

const CLIENT_ID = "1221313202338413";
const OTHER_ID = "1221313202339999";
const SECRET_VALUE = "fictional0123456789abcdef0123456";
const ENV_SECRETS = { PI_MESSAGING_ASANA_CLIENT_SECRET: "fictional", PI_MESSAGING_ASANA_ACME_CLIENT_SECRET: "fictional" };
const workspace = (account: string, extra: Record<string, unknown> = {}) => ({ provider: "asana" as const, account, permissions: ["read" as const], clientId: CLIENT_ID, ...extra });

function fakePi() {
  const servers = new Map<string, Record<string, unknown>>();
  const log: string[] = [];
  const pi = {
    registerMcpServer: (name: string, config: Record<string, unknown>) => void (log.push(`register ${name}`), servers.set(name, config)),
    unregisterMcpServer: (name: string) => void (log.push(`unregister ${name}`), servers.delete(name)),
  };
  return { pi, servers, log };
}

function fakeCtx(answers: { input?: (string | undefined)[]; confirm?: boolean[]; review?: boolean[]; intro?: boolean } = {}, mode = "tui", cwd = mkdtempSync(join(tmpdir(), "pmb-asana-cwd-"))) {
  const notices: string[] = [];
  const shown: string[] = [];
  const ctx = {
    mode,
    cwd,
    hasUI: mode === "tui",
    ui: {
      notify: (m: string) => void notices.push(m),
      input: async (title: string) => (shown.push(title), answers.input?.shift()),
      confirm: async (title: string, message = "") => (shown.push(`${title}\n${message}`), title === "Connect an Asana workspace" ? (answers.intro ?? true) : (answers.confirm?.shift() ?? false)),
      custom: async () => answers.review?.shift() ?? false,
    },
  };
  return { ctx: ctx as never, notices, shown };
}

function setupAccounts(config: Config, env: NodeJS.ProcessEnv = ENV_SECRETS, agentDir = mkdtempSync(join(tmpdir(), "pmb-asana-agent-"))) {
  let current = config;
  const fake = fakePi();
  const cwd = mkdtempSync(join(tmpdir(), "pmb-asana-cwd-"));
  const accounts: ReturnType<typeof createAsanaAccounts> = createAsanaAccounts(fake.pi as never, {
    agentDir,
    config: () => current,
    save: async (next) => {
      current = next;
      await accounts.register(fakeCtx({}, "tui", cwd).ctx, current.accounts.filter((a) => a.provider === "asana").map((a) => a.account));
    },
    env,
  });
  return { ...fake, accounts, agentDir, config: () => current };
}

const comment = (input: Record<string, unknown>) => ({ toolName: "mcp__asana__add_comment", toolCallId: "c1", input }) as never;

test("each workspace with its secret is registered with Pi OAuth, secret only as env reference", async () => {
  const env = setupAccounts({ version: 1, accounts: [workspace("default"), workspace("acme"), workspace("nosecret")] });
  await env.accounts.register(fakeCtx().ctx, ["default", "acme", "nosecret"]);
  assert.deepEqual([...env.servers.keys()], ["asana", "asana-acme"], "no secret, no registration");
  const config = env.servers.get("asana-acme")!;
  assert.equal(config.url, ASANA_MCP_URL);
  assert.deepEqual(config.oauth, { clientId: CLIENT_ID, clientSecret: "${PI_MESSAGING_ASANA_ACME_CLIENT_SECRET}", callbackPort: 53682 });
  assert.equal(config.exposure, "codemode");
  const exposure = config.toolExposure as Record<string, string>;
  assert.equal(exposure["*"], "hidden");
  assert.deepEqual(Object.keys(exposure).filter((k) => exposure[k] === "codemode").sort(), Object.keys(asana.toolClasses).sort());
  assert.ok(!JSON.stringify([...env.servers.values()]).includes("fictional"));
  await env.accounts.register(fakeCtx().ctx, ["acme"]);
  assert.deepEqual([...env.servers.keys()], ["asana-acme"]);
  assert.equal(env.log.filter((l) => l === "register asana-acme").length, 1, "unchanged registration is not repeated");
  assert.equal(secretVariable("my-team"), "PI_MESSAGING_ASANA_MY_TEAM_CLIENT_SECRET");
});

test("connecting saves Client ID and Client Secret in a private file and env var wins when set", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  const flow = fakeCtx({ input: [` ${CLIENT_ID} `, ` ${SECRET_VALUE} `] });
  await env.accounts.connect(flow.ctx, "default");
  assert.match(flow.shown[0], /^Connect an Asana workspace\n[\s\S]*MCP[\s\S]*http:\/\/127\.0\.0\.1:53682\/callback/);
  assert.deepEqual(env.config().accounts, [workspace("default")]);
  const saved = join(env.agentDir, SECRETS_DIR, "default.json");
  assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), { clientId: CLIENT_ID, clientSecret: SECRET_VALUE });
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.agentDir, SECRETS_DIR)).mode & 0o777, 0o700);
  assert.equal((env.servers.get("asana")!.oauth as Record<string, unknown>).clientSecret, SECRET_VALUE);
  assert.match(flow.notices.at(-1)!, /^Saved, with the secret in a private file of Pi\. Now sign in: run \/mcp login asana/);
  assert.ok(!flow.notices.join("").includes(SECRET_VALUE));
  assert.match(await env.accounts.status("default"), /^Asana MCP server "asana"/);

  // When the environment variable is set, it wins over the saved file.
  const both = setupAccounts({ version: 1, accounts: [workspace("default")] }, ENV_SECRETS);
  mkdirSync(join(both.agentDir, SECRETS_DIR));
  writeFileSync(join(both.agentDir, SECRETS_DIR, "default.json"), JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET_VALUE }));
  await both.accounts.register(fakeCtx().ctx, ["default"]);
  assert.equal((both.servers.get("asana")!.oauth as Record<string, unknown>).clientSecret, "${PI_MESSAGING_ASANA_CLIENT_SECRET}");
});

test("bad Client IDs and unsafe secrets are refused without echoing what was typed", async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  const badId = fakeCtx({ input: [SECRET_VALUE] });
  await env.accounts.connect(badId.ctx, "default");
  assert.match(badId.notices[0], /Nothing was changed\.$/);
  assert.ok(!badId.notices[0].includes(SECRET_VALUE), "never echo input that may be a secret");

  for (const badSecret of ["$SHELL_SECRET_1", "!echo_secret_1", "short", "bad secret with spaces"]) {
    const flow = fakeCtx({ input: [CLIENT_ID, badSecret] });
    await env.accounts.connect(flow.ctx, "default");
    assert.match(flow.notices[0], /Nothing was changed\.$/, badSecret);
    assert.ok(!flow.notices[0].includes(badSecret), "never echo rejected secret");
  }
  assert.deepEqual(env.config().accounts, []);
});

test("connect rolls back a written secret on uncommitted save failure (even with same Client ID), and keeps it on post-commit refresh failure", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  await env.accounts.connect(fakeCtx({ input: [CLIENT_ID, SECRET_VALUE] }).ctx, "default");
  const original = readFileSync(join(env.agentDir, SECRETS_DIR, "default.json"), "utf8");

  // Same Client ID, rotated secret, save fails before commit -> previous secret is restored.
  const notSaved = createAsanaAccounts(env.pi as never, {
    agentDir: env.agentDir,
    config: env.config,
    save: async () => {
      throw new Error("disk full");
    },
    env: {},
  });
  const rotated = fakeCtx({ input: ["", "rotated0123456789abcdef012345678"] });
  await notSaved.connect(rotated.ctx, "default");
  assert.match(rotated.notices.at(-1)!, /could not be saved \(disk full\)\. Nothing was changed\./);
  assert.equal(readFileSync(join(env.agentDir, SECRETS_DIR, "default.json"), "utf8"), original);

  // Saved, then refresh fails -> new pair stays and user is told to check setup.
  let persisted = env.config();
  const refreshFails = createAsanaAccounts(env.pi as never, {
    agentDir: env.agentDir,
    config: () => persisted,
    save: async (next) => {
      persisted = next;
      throw new Error("refresh failed");
    },
    env: {},
  });
  const changed = fakeCtx({ input: [OTHER_ID, "other0123456789abcdef01234567890"] });
  await refreshFails.connect(changed.ctx, "default");
  assert.match(changed.notices.at(-1)!, /was saved, but Pi could not refresh its servers \(refresh failed\)/);
  assert.equal(JSON.parse(readFileSync(join(env.agentDir, SECRETS_DIR, "default.json"), "utf8")).clientId, OTHER_ID);
});

test("disconnect keeps secret on uncommitted failure, and deletes it once removal commits even if refresh fails", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  await env.accounts.connect(fakeCtx({ input: [CLIENT_ID, SECRET_VALUE] }).ctx, "default");
  let persisted = env.config();
  const make = (save: (next: Config) => Promise<void>) =>
    createAsanaAccounts(env.pi as never, { agentDir: env.agentDir, config: () => persisted, save, env: {} });

  const notSaved = fakeCtx({ confirm: [true] });
  await make(async () => {
    throw new Error("disk full");
  }).disconnect(notSaved.ctx, "default");
  assert.match(notSaved.notices.at(-1)!, /was not disconnected \(disk full\)/);
  assert.ok(existsSync(join(env.agentDir, SECRETS_DIR, "default.json")));

  const refreshFailed = fakeCtx({ confirm: [true] });
  await make(async (next) => {
    persisted = next;
    throw new Error("refresh failed");
  }).disconnect(refreshFailed.ctx, "default");
  assert.deepEqual(persisted.accounts, []);
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR, "default.json")));
  assert.match(refreshFailed.notices.at(-1)!, /Disconnected .* but Pi could not refresh its servers \(refresh failed\)/);
});

test("uninstall removes saved secrets even with no accounts left, and refuses symlinked secret dirs", { skip: process.platform === "win32" }, async () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  mkdirSync(join(env.agentDir, SECRETS_DIR));
  writeFileSync(join(env.agentDir, SECRETS_DIR, "orphan.json"), JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET_VALUE }));
  const result = await env.accounts.uninstall(fakeCtx().ctx, { purge: false, logout: false });
  assert.equal(result.complete, true);
  assert.ok(!existsSync(join(env.agentDir, SECRETS_DIR)));

  // Symlinked secrets dir is never read or overwritten.
  const linked = setupAccounts({ version: 1, accounts: [workspace("default")] }, {});
  const target = mkdtempSync(join(tmpdir(), "pmb-asana-target-"));
  writeFileSync(join(target, "default.json"), JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET_VALUE }));
  symlinkSync(target, join(linked.agentDir, SECRETS_DIR));
  await linked.accounts.register(fakeCtx().ctx, ["default"]);
  assert.equal(linked.servers.size, 0, "secret inside symlinked dir is ignored");
});

test("mcp.json server name conflict blocks registration and withholds /mcp login", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-asana-agent-"));
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { asana: { url: "https://other.example/mcp" } } }));
  const env = setupAccounts({ version: 1, accounts: [workspace("default")] }, ENV_SECRETS, agentDir);
  const ctx = fakeCtx();
  await env.accounts.register(ctx.ctx, ["default"]);
  assert.equal(env.servers.size, 0);
  assert.equal(env.accounts.usable!("default"), false);
  assert.match(await env.accounts.status("default"), /defines a server Pi uses instead of "asana"/);
  assert.doesNotMatch(await env.accounts.status("default"), /sign in with \/mcp login/);
});

test("comment review validates arguments, escapes hidden characters, includes cached task details and serializes reviews", async () => {
  assert.match(asanaWriteProblem({ task_id: "2001", html_text: "<body>hi</body>" })!, /html_text is not allowed/);
  assert.match(asanaWriteProblem({ task_id: "2001", text: "hi", extra: 1 })!, /extra is not allowed/);
  assert.match(asanaWriteProblem({ task_id: "abc", text: "hi" })!, /task_id must be an Asana task GID/);
  assert.match(asanaWriteProblem({ task_id: "2001", text: "  " })!, /text must be the plain text/);
  assert.match(asanaWriteProblem({ task_id: "2001", text: "hi", is_pinned: "yes" })!, /is_pinned must be true or false/);
  assert.equal(asanaWriteProblem({ task_id: "2001", text: "Looks good", is_pinned: true }), undefined);

  const lines = asanaReviewLines(
    { task_id: "2001", text: "Hello\u202Eworld", is_pinned: true },
    'Asana account "Work (work)"',
    { name: "Ship 0.3", projects: ["Core", "Q4"] },
  );
  const joined = lines.map((l) => l.text).join("\n");
  assert.match(joined, /Task: Ship 0\.3 \(2001\)/);
  assert.match(joined, /Projects: Core, Q4/);
  assert.match(joined, /Pinned: yes/);
  assert.match(joined, /⟨U\+202E⟩/);
  assert.match(joined, /hidden or control characters/);

  const unknownLines = asanaReviewLines({ task_id: "2001", text: "Hi" }, 'Asana account "default"');
  assert.match(unknownLines.map((l) => l.text).join("\n"), /Task ID: 2001[\s\S]*verify the Task ID/);

  // Non-TUI and unregistered accounts are blocked; TUI reviews serialize one at a time.
  const env = setupAccounts({ version: 1, accounts: [workspace("default")] }, ENV_SECRETS);
  const unregRead = await env.accounts.approve({ toolName: "mcp__asana__get_task", toolCallId: "c0", input: { task_id: "2001" } } as never, fakeCtx().ctx, "default", "get_task");
  assert.match(unregRead?.reason ?? "", /not connected through pi-messaging-bridge/, "read blocked before register");
  const unregSend = await env.accounts.approve(comment({ task_id: "2001", text: "Hi" }), fakeCtx({ review: [true] }).ctx, "default", "add_comment");
  assert.match(unregSend?.reason ?? "", /not connected through pi-messaging-bridge/, "send blocked before register");
  await env.accounts.register(fakeCtx().ctx, ["default"]);
  const headless = await env.accounts.approve(comment({ task_id: "2001", text: "Hi" }), fakeCtx({ review: [true] }, "print").ctx, "default", "add_comment");
  assert.match(headless?.reason ?? "", /interactive terminal/, "blocked in headless mode");
  assert.equal(await env.accounts.approve(comment({ task_id: "2001", text: "Hi" }), fakeCtx({ review: [true] }).ctx, "default", "add_comment"), undefined, "approved");
  assert.ok((await env.accounts.approve(comment({ task_id: "2001", text: "Hi" }), fakeCtx({ review: [false] }).ctx, "default", "add_comment"))?.block, "declined");

  // Two simultaneous reviews run one after the other.
  let active = 0;
  let overlap = false;
  const slowCtx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom: async () => {
        active++;
        if (active > 1) overlap = true;
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return true;
      },
    },
  } as never;
  await Promise.all([
    env.accounts.approve(comment({ task_id: "2001", text: "One" }), slowCtx, "default", "add_comment"),
    env.accounts.approve(comment({ task_id: "2001", text: "Two" }), slowCtx, "default", "add_comment"),
  ]);
  assert.equal(overlap, false, "reviews never overlap");
  forgetWorkspace("asana");
});

test("guard blocks file and shell access to Asana secrets and env vars, but allows writing notes mentioning them", () => {
  const env = setupAccounts({ version: 1, accounts: [] }, {});
  for (const [toolName, input] of [
    ["read", { path: `/home/u/.pi/agent/${SECRETS_DIR}/default.json` }],
    ["bash", { command: `cat ~/.pi/agent/${SECRETS_DIR}/default.json` }],
    ["bash", { command: "echo $PI_MESSAGING_ASANA_CLIENT_SECRET" }],
    ["powershell", { command: "echo $env:PI_MESSAGING_ASANA_ACME_CLIENT_SECRET" }],
  ] as const) {
    assert.match(env.accounts.guard({ toolName, input: input as Record<string, unknown> }) ?? "", /Blocked:/, `${toolName} ${JSON.stringify(input)}`);
  }
  assert.equal(env.accounts.guard({ toolName: "write", input: { path: "notes.md", content: `see ${SECRETS_DIR} and PI_MESSAGING_ASANA_CLIENT_SECRET` } }), undefined);
});
