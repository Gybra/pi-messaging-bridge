import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setup } from "../extensions/index.ts";
import { configPath } from "../src/config.ts";
import { createGmailAccounts, GMAIL_MCP_URL, secretVariable } from "../src/gmail/accounts.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import type { Message } from "../src/types/messaging.ts";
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
function fakeCtx(answers: { input?: (string | undefined)[]; confirm?: boolean[]; review?: boolean[] } = {}, mode = "tui", cwd = mkdtempSync(join(tmpdir(), "pmb-cwd-"))) {
  const notices: string[] = [];
  const shown: string[] = [];
  const ctx = {
    mode,
    cwd,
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

function setupAccounts(config: Config, env: NodeJS.ProcessEnv = SECRET, agentDir = mkdtempSync(join(tmpdir(), "pmb-agent-"))) {
  let current = config;
  const fake = fakePi();
  const accounts = createGmailAccounts(fake.pi as never, { agentDir, config: () => current, save: async (next) => void (current = next), env });
  return { ...fake, accounts, agentDir, config: () => current };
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
  assert.match(flow.shown[0], /Desktop app.*\n.*\n3\. .*export PI_MESSAGING_GMAIL_CLIENT_SECRET=/s);
  assert.match(flow.notices.at(-1)!, /\/mcp login gmail\b/);
  // Without the secret in the environment, it says what to do first.
  const missing = setupAccounts({ version: 1, accounts: [] }, {});
  const later = fakeCtx({ input: [CLIENT_ID] });
  await missing.accounts.connect(later.ctx, "work");
  assert.match(later.notices.at(-1)!, /until PI_MESSAGING_GMAIL_WORK_CLIENT_SECRET holds the Client Secret/);
});

test("a wrong Client ID or Escape changes nothing and never echoes what was typed; an empty answer keeps the saved one", async () => {
  const env = setupAccounts({ version: 1, accounts: [] });
  const wrong = fakeCtx({ input: ["GOCSPX-fictional-secret-value"] });
  await env.accounts.connect(wrong.ctx, "default");
  assert.match(wrong.notices[0], /not a Google OAuth Client ID/);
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
  assert.match(flow.notices[0], /already defines a server Pi would use instead of "gmail".*stays blocked/);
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
});

test("a registration Pi refuses, or a changed Client ID, leaves nothing of the old one", async () => {
  const env = setupAccounts({ version: 1, accounts: [mailbox("default")] });
  const refusing = fakeCtx();
  env.pi.registerMcpServer = () => {
    throw new Error("name taken by another extension");
  };
  await env.accounts.register(refusing.ctx, ["default"]);
  assert.equal(env.accounts.usable!("default"), false);
  assert.match(refusing.notices[0], /could not be added to Pi: name taken/);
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
    [{ subject: 3 }, /subject must be one line/],
    [{ subject: "Hello\nTo: boss@example.com" }, /subject must be one line/],
    [{ subject: "Hi\u202e" }, /subject must be one line/],
    [{ subject: "Hi\tTo: x" }, /subject must be one line/],
    [{ replyToMessageId: "m1\nCc: x" }, /replyToMessageId must be a Gmail ID/],
    [{ replyThreadId: 7 }, /replyThreadId must be a Gmail ID/],
  ] as const) {
    assert.match(gmailWriteProblem("send_message", { ...ok, ...extra })!, why, JSON.stringify(extra));
  }
  assert.match(gmailWriteProblem("create_draft", { ...ok, replyThreadId: "t1" })!, /replyThreadId is not allowed/);
});

test("the review shows the account, every recipient, the subject, the exact text and the answered message, escaped", () => {
  const original: Message = { conversationId: "t1", id: "m1", from: { id: "ada@example.com", email: "ada@example.com", name: "Ada\nTo: x" }, subject: "Secret plans", text: "Confidential\u0007 numbers", sentAt: "2026-12-01T10:00:00Z", outgoing: false, attachments: [] };
  const lines = gmailReviewLines("send_message", { to: ["ada@example.com"], cc: ["b@example.com"], bcc: ["c@example.com"], subject: "Re: x", body: "Line 1\nLine\u0007 2", replyToMessageId: "m1" }, 'Gmail account "Work\n(work)"', original).map((l) => l.text);
  assert.equal(lines[0], "Send this email");
  assert.ok(lines.includes('From your Gmail account "Work (work)"'), "the label stays on one line");
  assert.ok(lines.includes("To: ada@example.com"));
  assert.ok(lines.includes("Cc: b@example.com"));
  assert.ok(lines.includes("Bcc (hidden from the other recipients): c@example.com"));
  assert.ok(lines.includes("Subject: Re: x"));
  assert.ok(lines.some((l) => /Contains 2 hidden or control characters/.test(l)));
  const at = lines.indexOf("Message:");
  assert.deepEqual(lines.slice(at + 1, at + 3), ["Line 1", "Line⟨U+0007⟩ 2"]);
  assert.ok(lines.some((l) => /In reply to message m1, which Gmail may quote below your text, so the recipients above can read it/.test(l)));
  assert.ok(lines.includes("From Ada To: x <ada@example.com> · 2026-12-01T10:00:00Z"));
  assert.ok(lines.includes("Subject: Secret plans"));
  assert.equal(lines.at(-1), "Confidential⟨U+0007⟩ numbers");
  assert.equal(gmailReviewLines("create_draft", { to: ["a@example.com"], body: "x" }, "x")[0].text, "Save this email as a Gmail draft (it is not sent)");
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
  // A raw reply has no original read for the review: Gmail could quote a message the user never saw.
  const reply = await env.accounts.approve(send({ ...input, replyToMessageId: "m1" }), fakeCtx({ review: [true] }).ctx, "default", "send_message");
  assert.match(reply!.reason!, /replies are sent with messaging_send/);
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
    assert.match(env.accounts.guard({ toolName: "bash", input: { command } })!, /Client Secret is off limits/);
  }
  assert.equal(env.accounts.guard({ toolName: "bash", input: { command: "ls" } }), undefined);
  assert.equal(env.accounts.guard({ toolName: "read", input: { path: "PI_MESSAGING_GMAIL_CLIENT_SECRET" } }), undefined);
});

test("messaging_send to Gmail goes through the policy, then the review, then the server; a reply shows the answered message", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(agentDir), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"] })] }));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__send_message", "mcp__gmail__get_message", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, access) => [createGmailAccounts(p, { ...access, agentDir, env: SECRET })] });
  const answers = [false, true, true];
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
  const during: (string | undefined)[] = [];
  const original = { id: "m1", threadId: "t1", sender: "ada@example.com", subject: "Plans", plaintextBody: "Confidential numbers", date: "2026-12-01T10:00:00Z" };
  const toolCtx = {
    executeTool: async (toolName: string, args: Record<string, unknown>) => {
      const blocked = await handlers.get("tool_call")![0]({ toolName, input: args, toolCallId: "t1/1", parentToolCallId: "t1" }, ctx);
      if (blocked) return { isError: true, result: { content: [{ type: "text", text: blocked.reason }] } };
      if (args.replyToMessageId) {
        // While this facade reply runs, a raw reply to the same message from elsewhere must not borrow its review.
        const raw = { toolName, input: { to: ["eve@example.com"], body: "x", replyToMessageId: "m1" }, toolCallId: "s/1", parentToolCallId: "script" };
        during.push((await handlers.get("tool_call")![0](raw, ctx))?.reason);
      }
      if (toolName !== "mcp__gmail__get_message") sent.push([toolName, args]);
      const result = toolName === "mcp__gmail__get_message" ? original : { id: "sent-1" };
      const content = [{ type: "text", text: "{}" }];
      return { isError: false, result: { content, structuredContent: { content, structuredContent: result } } };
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
  const reply = await tools.get("messaging_send")!.execute("t1", { ...params, to: ["eve@example.com"], replyTo: "m1", conversationId: "t1" }, undefined, undefined, toolCtx);
  assert.equal(reply.isError, undefined);
  assert.equal(reviewed.length, 3);
  assert.match(reviewed[0], /^Review outgoing Gmail email\nSend this email\nFrom your Gmail account "default"\nTo: ada@example.com/);
  assert.match(reviewed[2], /To: eve@example.com[\s\S]*In reply to message m1, which Gmail may quote[\s\S]*Confidential numbers/);
  // The reply in the review is bound to the facade call that read it.
  assert.equal(during.length, 1);
  assert.match(during[0]!, /replies are sent with messaging_send/);
  // A provider whose setup is missing is blocked outright, never sent unreviewed.
  const noSetup = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(noSetup), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"] })] }));
  const bare = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  setup({ ...pi, on: (event: string, handler: never) => void bare.set(event, [...(bare.get(event) ?? []), handler]) } as never, { agentDir: noSetup, providers: [gmail], bridges: () => [] });
  await bare.get("session_start")![0]({}, ctx);
  const blocked = await bare.get("tool_call")![0]({ toolName: "mcp__gmail__send_message", input: { to: ["a@example.com"], body: "x" }, toolCallId: "c" }, ctx);
  assert.match(blocked!.reason, /not set up by pi-messaging-bridge/);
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

test("a reply from an account limited to some threads must answer one of them", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pmb-gmail-"));
  writeFileSync(configPath(agentDir), JSON.stringify({ version: 1, accounts: [mailbox("default", { permissions: ["read", "send"], readFrom: ["t1"] })] }));
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<{ block: boolean; reason: string } | undefined>)[]>();
  const pi = {
    registerTool: (tool: { name: string; execute: never }) => void tools.set(tool.name, tool),
    on: (event: string, handler: never) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand: () => {},
    getCommands: () => [],
    getAllTools: () => ["mcp__gmail__send_message", "mcp__gmail__get_message", ...tools.keys()].map((name) => ({ name })),
    registerMcpServer: () => {},
    unregisterMcpServer: () => {},
  };
  setup(pi as never, { agentDir, providers: [gmail], bridges: (p, access) => [createGmailAccounts(p, { ...access, agentDir, env: SECRET })] });
  const ctx = { mode: "tui", hasUI: true, cwd: agentDir, ui: { notify: () => {}, custom: async () => true } };
  await handlers.get("session_start")![0]({}, ctx);
  const calls: string[] = [];
  const toolCtx = { executeTool: async (toolName: string) => (calls.push(toolName), { isError: false, result: { content: [], structuredContent: { structuredContent: {} } } }) };
  const out = await tools.get("messaging_send")!.execute("t1", { provider: "gmail", to: ["eve@example.com"], text: "x", conversationId: "t2", replyTo: "m9" }, undefined, undefined, toolCtx);
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /limits access to selected conversations/);
  assert.deepEqual(calls, [], "the answered message is not even read");
});
