import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setup } from "../extensions/index.ts";
import { configPath } from "../src/config.ts";
import { createGmailAccounts, GMAIL_MCP_URL, secretVariable } from "../src/gmail/accounts.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { gmailReviewLines, gmailWriteProblem } from "../src/review.ts";
import type { Config } from "../src/types/config.ts";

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
function fakeCtx(answers: { input?: (string | undefined)[]; confirm?: boolean[]; review?: boolean[] } = {}, mode = "tui") {
  const notices: string[] = [];
  const shown: string[] = [];
  const ctx = {
    mode,
    hasUI: mode === "tui",
    ui: {
      notify: (m: string) => void notices.push(m),
      input: async (title: string) => (shown.push(title), answers.input?.shift()),
      confirm: async (title: string, message = "") => (shown.push(`${title}\n${message}`), answers.confirm?.shift() ?? false),
      custom: async () => answers.review?.shift() ?? false,
    },
  };
  return { ctx: ctx as never, notices, shown };
}

function setupAccounts(config: Config, env: NodeJS.ProcessEnv = SECRET) {
  let current = config;
  const fake = fakePi();
  const accounts = createGmailAccounts(fake.pi as never, { config: () => current, save: async (next) => void (current = next), env });
  return { ...fake, accounts, config: () => current };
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
  assert.match(flow.shown[0], /Desktop app.*\n.*\n3\. .*export PI_MESSAGING_GMAIL_CLIENT_SECRET=/s);
  assert.match(flow.notices.at(-1)!, /\/mcp login gmail\b/);
  // Without the secret in the environment, it says what to do first.
  const missing = setupAccounts({ version: 1, accounts: [] }, {});
  const later = fakeCtx({ input: [CLIENT_ID] });
  await missing.accounts.connect(later.ctx, "work");
  assert.match(later.notices.at(-1)!, /until PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET holds the Client Secret/);
});

test("a wrong Client ID or Escape changes nothing; an empty answer keeps the saved one", async () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  await env.accounts.connect(fakeCtx({ input: ["my-secret-value"] }).ctx, "default");
  await env.accounts.connect(fakeCtx({ input: [undefined] }).ctx, "default");
  assert.deepEqual(env.config().accounts, []);
  const saved = setupAccounts({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"], label: "Personal" })] });
  await saved.accounts.connect(fakeCtx({ input: [""] }).ctx, "default");
  assert.deepEqual(saved.config().accounts, [mailbox("default", { permissions: ["read", "send"], label: "Personal" })], "permissions and label kept");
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
  assert.equal(gmailWriteProblem("send_message", { ...ok, cc: ["b@example.com"], bcc: ["c@example.co.uk"], subject: "S", replyToMessageId: "m1", replyThreadId: "t1" }), undefined);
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
    [{ subject: 3 }, /subject must be a string/],
  ] as const) {
    assert.match(gmailWriteProblem("send_message", { ...ok, ...extra })!, why, JSON.stringify(extra));
  }
  assert.match(gmailWriteProblem("create_draft", { ...ok, replyThreadId: "t1" })!, /replyThreadId is not allowed/);
});

test("the review shows the account, every recipient, the subject, the reply and the exact text, escaped", () => {
  const lines = gmailReviewLines("send_message", { to: ["ada@example.com"], cc: ["b@example.com"], bcc: ["c@example.com"], subject: "Re‮: x", body: "Line 1\nLine\u0007 2", replyToMessageId: "m1" }, 'Gmail account "Work (work)"').map((l) => l.text);
  assert.equal(lines[0], "Send this email");
  assert.ok(lines.includes('From your Gmail account "Work (work)"'));
  assert.ok(lines.includes("To: ada@example.com"));
  assert.ok(lines.includes("Cc: b@example.com"));
  assert.ok(lines.includes("Bcc (hidden from the other recipients): c@example.com"));
  assert.ok(lines.includes("Subject: Re⟨U+202E⟩: x"));
  assert.ok(lines.some((l) => /Reply to message m1: Gmail adds that message below your text/.test(l)));
  assert.ok(lines.some((l) => /Contains 2 hidden or control characters/.test(l)));
  assert.deepEqual(lines.slice(-2), ["Line 1", "Line⟨U+0007⟩ 2"]);
  assert.equal(gmailReviewLines("create_draft", { to: ["a@example.com"], body: "x" }, "x")[0].text, "Save this email as a Gmail draft (it is not sent)");
});

test("a send or draft runs only after the user approves it in the review; reads need no review", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default", { label: "Personal" })] });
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
});

test("reviews are shown one at a time", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  let open = 0;
  let most = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: { custom: async () => (open++, (most = Math.max(most, open)), await new Promise((r) => setTimeout(r, 5)), open--, true) },
  } as never;
  const input = { to: ["ada@example.com"], body: "Hello" };
  await Promise.all([1, 2, 3].map(() => env.accounts.approve(send(input), ctx, "default", "send_message")));
  assert.equal(most, 1);
});

test("the Client Secret variable is off limits to shell commands", () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  for (const command of ["echo $PI_MESSAGING_GMAIL_CLIENT_SECRET", "printenv pi_messaging_gmail_work_client_secret"]) {
    assert.match(env.accounts.guard({ toolName: "bash", input: { command } })!, /Client Secret is off limits/);
  }
  assert.equal(env.accounts.guard({ toolName: "bash", input: { command: "ls" } }), undefined);
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: "PI_MESSAGING_GMAIL_CLIENT_SECRET" } }), undefined);
});

test("messaging_send to Gmail goes through the policy, then the review, then the server", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(agentDir), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"] })] }));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__send_message", "mcp__gmail__search_threads", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, access) => [createGmailAccounts(p, { ...access, env: SECRET })] });
  const answers = [false, true];
  const reviewed: string[] = [];
  const ctx = { mode: "tui", hasUI: true, ui: { notify: () => {}, custom: async () => (reviewed.push("review"), answers.shift()) } };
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
  assert.deepEqual(reviewed, ["review", "review"]);
  // A provider whose setup is missing is blocked outright, never sent unreviewed.
  const noSetup = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(noSetup), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"] })] }));
  const bare = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  setup({ ...pi, on: (event: string, handler: never) => void bare.set(event, [...(bare.get(event) ?? []), handler]) } as never, { agentDir: noSetup, providers: [gmail], bridges: () => [] });
  await bare.get("session_start")![0]({}, ctx);
  const blocked = await bare.get("tool_call")![0]({ toolName: "mcp__gmail__send_message", input: { to: ["a@example.com"], body: "x" }, toolCallId: "c" }, ctx);
  assert.match(blocked!.reason, /not set up by pi-messaging-bridge/);
});
