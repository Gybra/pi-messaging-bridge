import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { setup } from "../extensions/index.ts";
import { configPath, saveConfig } from "../src/config.ts";
import { MessagingError } from "../src/errors.ts";
import { forgetSlackWorkspace, slack } from "../src/providers/slack/index.ts";
import { confirmScrollable, SecretPrompt } from "../src/review.ts";
import { createSlackAccounts, SLACK_SECRETS_DIR } from "../src/slack/accounts.ts";
import { slackSecretStore, slackTokenStore } from "../src/slack/oauth.ts";
import type { Config } from "../src/types/config.ts";
import type { SlackFetch, SlackWebSocket } from "../src/types/slack.ts";

const CLIENT_ID = "1234567890.9876543210123";
const CLIENT_SECRET = "abcdef1234567890abcdef1234567890";
const APP_TOKEN = "xapp-1-A0123456789-1234567890123-abcdef0123456789abcdef0123456789";

function makeTuiCtx(approve: boolean): ExtensionContext {
  return {
    mode: "tui",
    hasUI: true,
    ui: {
      custom: async () => approve,
      notify: () => undefined,
      confirm: async () => true,
      input: async () => "",
    },
  } as unknown as ExtensionContext;
}

test("createSlackAccounts registers signed-in workspaces, runs reads, gates sends via TUI review, and downloads attachments privately", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-slack-acc-"));
  try {
    const secretsDir = join(agentDir, SLACK_SECRETS_DIR);
    await slackSecretStore(secretsDir).write("work", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, appToken: APP_TOKEN });
    await slackTokenStore(secretsDir).write("work", {
      clientId: CLIENT_ID,
      accessToken: "xoxp-test-user-token",
      teamId: "T01ACME",
      teamName: "Acme",
      userId: "U01ALICE",
      userName: "alice",
    });

    let cfg: Config = {
      version: 1,
      accounts: [{ provider: "slack", account: "work", label: "Acme", permissions: ["read", "send"], clientId: CLIENT_ID }],
    };

    const posted: Record<string, unknown>[] = [];
    let failScheduledList = false;
    const fakeFetch: SlackFetch = async (url, init) => {
      if (url.startsWith("https://slack.com/api/conversations.history")) {
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [
              {
                ts: "1700000100.000100",
                files: [
                  {
                    id: "F01DOC",
                    name: "notes.txt",
                    mimetype: "text/plain",
                    url_private_download: "https://files.slack.com/files-pri/T01-F01/download/notes.txt",
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://files.slack.com/files-pri/T01-F01/download/notes.txt") {
        return new Response("secret attachment body", { status: 200 });
      }
      if (url === "https://slack.com/api/chat.postMessage") {
        posted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true, ts: "1700000200.000100" }), { status: 200 });
      }
      if (url === "https://slack.com/api/chat.scheduleMessage") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { post_at?: number };
        posted.push(body);
        return new Response(JSON.stringify({ ok: true, scheduled_message_id: "Q01SCHED", post_at: body.post_at }), { status: 200 });
      }
      if (url === "https://slack.com/api/chat.scheduledMessages.list") {
        if (failScheduledList) {
          return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            scheduled_messages: [
              { id: "Q01SCHED", channel_id: "C01GENERAL", post_at: 1_800_000_000, text: "Scheduled body from Slack" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://slack.com/api/chat.deleteScheduledMessage") {
        posted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "https://slack.com/api/auth.revoke") {
        return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };

    const accounts = createSlackAccounts({
      agentDir,
      config: () => cfg,
      save: async (next) => {
        cfg = next;
      },
      env: {},
      fetch: fakeFetch,
    });

    const tuiApprove = makeTuiCtx(true);
    await accounts.register(tuiApprove, ["work"]);
    assert.equal(accounts.usable?.("work"), true);
    assert.match(await accounts.status("work"), /Acme.*@alice.*Socket Mode token set/);

    // Declined review blocks send
    await assert.rejects(
      accounts.call!(makeTuiCtx(false), "work", "chat.postMessage", { channel: "C01GENERAL", text: "Nope" }),
      (err: unknown) => err instanceof MessagingError && err.code === "not_permitted",
    );
    assert.equal(posted.length, 0);

    // Approved review allows send
    const res = (await accounts.call!(tuiApprove, "work", "chat.postMessage", { channel: "C01GENERAL", text: "Approved" })) as { ts: string };
    assert.equal(res.ts, "1700000200.000100");
    assert.equal(posted.length, 1);

    // Declined review blocks schedule; approved review allows chat.scheduleMessage
    const futurePostAt = Math.floor(Date.now() / 1000) + 3600;
    await assert.rejects(
      accounts.call!(makeTuiCtx(false), "work", "chat.scheduleMessage", { channel: "C01GENERAL", text: "Later", post_at: futurePostAt }),
      (err: unknown) => err instanceof MessagingError && err.code === "not_permitted",
    );
    assert.equal(posted.length, 1);
    const sched = (await accounts.call!(tuiApprove, "work", "chat.scheduleMessage", {
      channel: "C01GENERAL",
      text: "Later approved",
      post_at: futurePostAt,
    })) as { scheduled_message_id: string; post_at: number };
    assert.equal(sched.scheduled_message_id, "Q01SCHED");
    assert.equal(sched.post_at, futurePostAt);
    assert.equal(posted.length, 2);

    // API failure when loading scheduled preview fails closed before opening review
    failScheduledList = true;
    let openedOnListFailure = false;
    const spyTui = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async () => {
          openedOnListFailure = true;
          return true;
        },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;
    await assert.rejects(
      accounts.call!(spyTui, "work", "chat.deleteScheduledMessage", { channel: "C01GENERAL", scheduled_message_id: "Q01SCHED" }),
      (err: unknown) => err instanceof MessagingError && err.code === "not_permitted" && /Could not load the scheduled message/.test(err.message),
    );
    assert.equal(openedOnListFailure, false);
    assert.equal(posted.length, 2);
    failScheduledList = false;

    // Missing scheduled message blocks cancel before opening review
    await assert.rejects(
      accounts.call!(tuiApprove, "work", "chat.deleteScheduledMessage", { channel: "C01GENERAL", scheduled_message_id: "Q99MISSING" }),
      (err: unknown) => err instanceof MessagingError && err.code === "not_permitted" && /was not found/.test(err.message),
    );
    assert.equal(posted.length, 2);

    // Declined review blocks cancel
    await assert.rejects(
      accounts.call!(makeTuiCtx(false), "work", "chat.deleteScheduledMessage", { channel: "C01GENERAL", scheduled_message_id: "Q01SCHED" }),
      (err: unknown) => err instanceof MessagingError && err.code === "not_permitted",
    );
    assert.equal(posted.length, 2);

    // Approved review renders Slack-fetched text & time and calls chat.deleteScheduledMessage
    let renderedReview = "";
    const plainTheme = { fg: (_: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s };
    const inspectApprove = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { render: (w: number) => string[] }) => {
          const comp = factory({ terminal: { rows: 30 }, requestRender: () => {} }, plainTheme, {}, () => {});
          renderedReview = comp.render(100).join("\n");
          return true;
        },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;
    await accounts.call!(inspectApprove, "work", "chat.deleteScheduledMessage", { channel: "C01GENERAL", scheduled_message_id: "Q01SCHED" });
    assert.match(renderedReview, /Cancel this scheduled Slack message/);
    assert.match(renderedReview, /Scheduled body from Slack/);
    assert.match(renderedReview, /2027-01-15T08:00:00\.000Z/);
    assert.equal(posted.length, 3);
    assert.deepEqual(posted[2], { channel: "C01GENERAL", scheduled_message_id: "Q01SCHED" });

    // Download attachment writes a 0600 file inside private downloads dir
    const file = (await accounts.call!(tuiApprove, "work", "download_attachment", {
      channel: "C01GENERAL",
      messageTs: "1700000100.000100",
      fileId: "F01DOC",
    })) as { path: string; size: number };
    assert.equal(file.size, "secret attachment body".length);
    assert.equal(await readFile(file.path, "utf8"), "secret attachment body");
    if (process.platform !== "win32") {
      assert.equal((await stat(file.path)).mode & 0o777, 0o600);
    }

    // Guard blocks file & shell access to Slack secrets (case-insensitive + bash backslash escaping)
    assert.ok(accounts.guard({ toolName: "read", input: { path: join(secretsDir, "work.token.json") } }));
    assert.ok(accounts.guard({ toolName: "read", input: { path: join(agentDir, "PI-MESSAGING-BRIDGE-SLACK", "work.token.json") } }));
    assert.ok(accounts.guard({ toolName: "bash", input: { command: "cat ~/.pi/agent/PI-MESSAGING-BRIDGE-SLACK/work.token.json" } }));
    assert.ok(accounts.guard({ toolName: "bash", input: { command: "cat ~/.pi/agent/pi-messaging\\-bridge-slack/work.token.json" } }));
    assert.ok(accounts.guard({ toolName: "bash", input: { command: "echo $PI_MESSAGING_SLACK_APP_TOKEN" } }));
    assert.equal(accounts.guard({ toolName: "read", input: { path: "/tmp/normal.txt" } }), undefined);

    // Uninstall revokes and cleans up
    const result = await accounts.uninstall(tuiApprove, { purge: true, logout: true });
    assert.equal(result.complete, true);
    assert.equal(accounts.usable?.("work"), false);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("createSlackAccounts downloads attachments from thread replies via conversations.replies", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-slack-reply-"));
  try {
    const secretsDir = join(agentDir, SLACK_SECRETS_DIR);
    await slackSecretStore(secretsDir).write("work", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await slackTokenStore(secretsDir).write("work", { clientId: CLIENT_ID, accessToken: "xoxp-test-user-token" });
    const cfg: Config = { version: 1, accounts: [{ provider: "slack", account: "work", permissions: ["read"], clientId: CLIENT_ID }] };

    const fakeFetch: SlackFetch = async (url) => {
      if (url.startsWith("https://slack.com/api/conversations.history")) {
        return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
      }
      if (url.startsWith("https://slack.com/api/conversations.replies")) {
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.get("oldest"), "1700000200.000300");
        assert.equal(parsed.searchParams.get("latest"), "1700000200.000300");
        assert.equal(parsed.searchParams.get("inclusive"), "true");
        return new Response(
          JSON.stringify({
            ok: true,
            messages: [
              { ts: "1700000000.000100", text: "parent" },
              {
                ts: "1700000200.000300",
                thread_ts: "1700000000.000100",
                files: [
                  {
                    id: "F02REPLY",
                    name: "reply.txt",
                    mimetype: "text/plain",
                    url_private_download: "https://files.slack.com/files-pri/T01-F02/download/reply.txt",
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://files.slack.com/files-pri/T01-F02/download/reply.txt") {
        return new Response("reply attachment", { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };

    const accounts = createSlackAccounts({ agentDir, config: () => cfg, save: async () => undefined, env: {}, fetch: fakeFetch });
    const tui = makeTuiCtx(true);
    await accounts.register(tui, ["work"]);
    const file = (await accounts.call!(tui, "work", "download_attachment", {
      channel: "C01GENERAL",
      messageTs: "1700000200.000300",
      fileId: "F02REPLY",
    })) as { path: string; size: number };
    assert.equal(await readFile(file.path, "utf8"), "reply attachment");
    assert.equal(file.size, "reply attachment".length);

    // Rate limit from conversations.replies propagates instead of being swallowed
    const rateLimitedAccounts = createSlackAccounts({
      agentDir,
      config: () => cfg,
      save: async () => undefined,
      env: {},
      fetch: async (url) => {
        if (url.startsWith("https://slack.com/api/conversations.history")) {
          return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "Retry-After": "5" } });
      },
    });
    await rateLimitedAccounts.register(tui, ["work"]);
    await assert.rejects(
      rateLimitedAccounts.call!(tui, "work", "download_attachment", { channel: "C01GENERAL", messageTs: "1700000200.000300" }),
      (err: unknown) => err instanceof MessagingError && err.code === "provider_error" && /rate limit/i.test(err.message),
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("createSlackAccounts.connect never writes env secrets to disk and saves typed secret when env var is malformed", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-slack-connect-"));
  try {
    const secretsDir = join(agentDir, SLACK_SECRETS_DIR);

    // Case A: valid env Client Secret + user types App-Level Token -> only appToken written to disk, never env clientSecret
    let cfgA: Config = { version: 1, accounts: [] };
    const accountsA = createSlackAccounts({
      agentDir,
      config: () => cfgA,
      save: async (next, hooks) => {
        await hooks?.beforeCommit?.();
        cfgA = next;
      },
      env: { PI_MESSAGING_SLACK_CLIENT_SECRET: CLIENT_SECRET },
      authorize: async () => ({ clientId: CLIENT_ID, accessToken: "xoxp-tok-a", teamId: "T01", teamName: "Acme", userId: "U01", userName: "alice" }),
    });
    const plainTheme = { fg: (_: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s };
    let sawScrollableSetup = false;
    const ctxA = {
      mode: "tui",
      hasUI: true,
      ui: {
        confirm: async () => true,
        input: async () => CLIENT_ID,
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
          const component = factory({ terminal: { rows: 12 }, requestRender: () => {} }, plainTheme, {}, () => {}) as { render: (w: number) => string[] };
          if (!(component instanceof SecretPrompt)) {
            sawScrollableSetup = true;
            const rendered = component.render(80);
            assert.ok(rendered.length <= 12);
            assert.ok(rendered.some((l) => l.includes("Lines 1-")));
            assert.ok(rendered.some((l) => l.includes("Press c to copy manifest")));
            assert.ok(!rendered.some((l) => l.startsWith("│ ")), "manifest lines have no quote gutter");
            return true;
          }
          return APP_TOKEN;
        },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;
    await accountsA.connect(ctxA, "default");
    assert.equal(sawScrollableSetup, true);
    const savedA = await slackSecretStore(secretsDir).read("default");
    assert.equal(savedA?.clientSecret, undefined);
    assert.equal(savedA?.appToken, APP_TOKEN);

    // Case B: malformed env Client Secret + user types valid Client Secret + skips App-Level Token -> typed secret saved on disk
    let cfgB: Config = { version: 1, accounts: [] };
    const accountsB = createSlackAccounts({
      agentDir,
      config: () => cfgB,
      save: async (next, hooks) => {
        await hooks?.beforeCommit?.();
        cfgB = next;
      },
      env: { PI_MESSAGING_SLACK_WORK_CLIENT_SECRET: "bad!" },
      authorize: async () => ({ clientId: CLIENT_ID, accessToken: "xoxp-tok-b", teamId: "T02", teamName: "Beta", userId: "U02", userName: "bob" }),
    });
    const ctxB = {
      mode: "tui",
      hasUI: true,
      ui: {
        confirm: async () => false, // decline optional appToken
        input: async () => CLIENT_ID,
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
          const component = factory({ terminal: { rows: 20 }, requestRender: () => {} }, plainTheme, {}, () => {});
          return component instanceof SecretPrompt ? CLIENT_SECRET : true;
        },
        notify: () => undefined,
      },
    } as unknown as ExtensionContext;
    await accountsB.connect(ctxB, "work");
    const savedB = await slackSecretStore(secretsDir).read("work");
    assert.equal(savedB?.clientSecret, CLIENT_SECRET);
    assert.equal(savedB?.appToken, undefined);
    assert.match(await accountsB.status("work"), /signed in \(Beta · @bob\)/);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("confirmScrollable with copy shortcut copies full text on c and handles failure", async () => {
  const plainTheme = { fg: (_: string, s: string) => s, bold: (s: string) => s, inverse: (s: string) => s };
  const copied: string[] = [];
  let shouldFail = false;
  let renders = 0;

  const run = async (text: string) => {
    let component!: {
      render: (w: number) => string[];
      handleInput: (data: string) => void;
      handleMouse: (e: { type: string; wheelDelta?: number }) => unknown;
      dispose: () => void;
    };
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
          component = factory({ terminal: { rows: 10 }, requestRender: () => renders++ }, plainTheme, {}, () => {}) as typeof component;
          return true;
        },
      },
    } as unknown as ExtensionContext;
    await confirmScrollable(ctx, "Connect a Slack workspace", Array.from({ length: 25 }, (_, i) => `row-${i + 1}`).join("\n"), {
      label: "manifest",
      text,
      write: async (v) => {
        if (shouldFail) throw new Error("no clipboard");
        copied.push(v);
      },
    });
    return component;
  };

  const okView = await run('{"ok":true}');
  const initial = okView.render(80);
  assert.ok(initial.length <= 10);
  assert.ok(initial.at(-1)?.includes("Press c to copy manifest"));
  assert.deepEqual(okView.handleMouse({ type: "wheel", wheelDelta: 2 }), { handled: true });

  okView.handleInput("c");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(copied, ['{"ok":true}']);
  assert.ok(okView.render(80).at(-1)?.includes("Copied manifest to clipboard"));
  assert.ok(renders > 0);
  okView.dispose();

  shouldFail = true;
  const errView = await run('{"ok":false}');
  errView.handleInput("C");
  await new Promise((r) => setImmediate(r));
  assert.ok(errView.render(80).at(-1)?.includes("Could not copy manifest: no clipboard"));
  errView.dispose();
});

test("extension setup wires Slack Socket Mode notifications with read permission, notifyFrom and resolveUser", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-slack-ext-"));
  try {
    forgetSlackWorkspace("slack-work");
    const secretsDir = join(agentDir, SLACK_SECRETS_DIR);
    await slackSecretStore(secretsDir).write("work", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, appToken: APP_TOKEN });
    await slackTokenStore(secretsDir).write("work", {
      clientId: CLIENT_ID,
      accessToken: "xoxp-ext-token",
      teamId: "T01ACME",
      teamName: "Acme",
      userId: "U01ME",
      userName: "me",
    });
    await saveConfig(configPath(agentDir), {
      version: 1,
      accounts: [
        {
          provider: "slack",
          account: "work",
          label: "Acme",
          permissions: ["read"],
          clientId: CLIENT_ID,
          notifications: true,
          notifyFrom: ["C01ALLOWED"],
        },
      ],
    });

    const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
    const sentMessages: { content: string; triggerTurn: boolean }[] = [];
    const pi = {
      on: (name: string, fn: (event: any, ctx: any) => Promise<any>) => handlers.set(name, fn),
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      getCommands: () => [],
      getAllTools: () => [],
      sendMessage: (msg: { content: string }, opts: { triggerTurn: boolean }) => sentMessages.push({ content: msg.content, triggerTurn: opts.triggerTurn }),
    } as unknown as ExtensionAPI;

    const listeners = new Map<string, Array<(ev?: any) => void>>();
    const fakeWs: SlackWebSocket = {
      send: () => undefined,
      close: () => undefined,
      addEventListener: (type, fn) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    const fakeFetch: SlackFetch = async (url) => {
      if (url === "https://slack.com/api/apps.connections.open") {
        return new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=t" }), { status: 200 });
      }
      if (url.startsWith("https://slack.com/api/users.list")) {
        return new Response(JSON.stringify({ ok: true, members: [{ id: "U02ALICE", name: "alice", real_name: "Alice Rossi" }] }), { status: 200 });
      }
      if (url.startsWith("https://slack.com/api/conversations.list")) {
        return new Response(JSON.stringify({ ok: true, channels: [{ id: "C01ALLOWED", name: "alerts", is_channel: true }] }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };

    setup(pi, {
      agentDir,
      providers: [slack],
      bridges: (_pi, access) => [createSlackAccounts({ agentDir, ...access, env: {}, fetch: fakeFetch })],
      slackSocket: {
        fetch: fakeFetch,
        createWebSocket: () => {
          queueMicrotask(() => {
            for (const fn of listeners.get("open") ?? []) fn();
          });
          return fakeWs;
        },
        reconnectMs: 20,
      },
    });

    // Populate user/channel cache via provider adapter
    const fakeCall = Object.assign(
      async (tool: string) => {
        const res = await fakeFetch(`https://slack.com/api/${tool}`);
        return res.json();
      },
      { server: "slack-work" },
    );
    await slack.listConversations!(fakeCall, { limit: 10 });
    await slack.listContacts!(fakeCall, { query: "", limit: 10 });

    const tui = makeTuiCtx(true);
    await handlers.get("session_start")!({}, tui);
    await new Promise((r) => setTimeout(r, 25));

    // Disallowed channel (outside notifyFrom) is ignored
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "e1",
          payload: { team_id: "T01ACME", event: { type: "message", channel: "C99OTHER", user: "U02ALICE", text: "ignored", ts: "1700000100.000100" } },
        }),
      });
    }
    // Allowed channel resolves both channel name (#alerts) and sender name (Alice Rossi)
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "events_api",
          envelope_id: "e2",
          payload: { team_id: "T01ACME", event: { type: "message", channel: "C01ALLOWED", user: "U02ALICE", text: "hello", ts: "1700000101.000100" } },
        }),
      });
    }
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]?.triggerTurn, false);
    assert.match(sentMessages[0]?.content ?? "", /#alerts/);
    assert.match(sentMessages[0]?.content ?? "", /Alice Rossi/);

    await handlers.get("session_shutdown")!({ reason: "exit" }, tui);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("facade messaging_list_scheduled respects readFrom and messaging_cancel_scheduled requires send + TUI approval", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-slack-sched-facade-"));
  const secretsDir = join(agentDir, SLACK_SECRETS_DIR);
  try {
    await saveConfig(configPath(agentDir), {
      version: 1,
      accounts: [{ provider: "slack", account: "work", clientId: CLIENT_ID, permissions: ["read", "send"], readFrom: ["C01ALLOWED"] }],
    });
    await slackSecretStore(secretsDir).write("work", { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await slackTokenStore(secretsDir).write("work", { clientId: CLIENT_ID, accessToken: "xoxp-tok", teamId: "T01", teamName: "Acme", userId: "U01", userName: "alice" });

    const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: ExtensionContext) => Promise<{ content: Array<{ text: string }> }> }>();
    const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
    const deleted: Record<string, unknown>[] = [];
    const pi = {
      on: (name: string, fn: (event: any, ctx: any) => Promise<any>) => handlers.set(name, fn),
      registerTool: (t: any) => tools.set(t.name, t),
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      getCommands: () => [],
      getAllTools: () => [],
      sendMessage: () => undefined,
    } as unknown as ExtensionAPI;

    const fakeFetch: SlackFetch = async (url, init) => {
      if (url === "https://slack.com/api/auth.test") {
        return new Response(JSON.stringify({ ok: true, team_id: "T01", team: "Acme", user_id: "U01", user: "alice" }), { status: 200 });
      }
      if (url === "https://slack.com/api/chat.scheduledMessages.list") {
        return new Response(
          JSON.stringify({
            ok: true,
            scheduled_messages: [
              { id: "Q01ALLOWED", channel_id: "C01ALLOWED", post_at: 1_800_000_000, text: "Allowed scheduled" },
              { id: "Q02BLOCKED", channel_id: "C99BLOCKED", post_at: 1_800_000_100, text: "Secret scheduled" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://slack.com/api/chat.deleteScheduledMessage") {
        deleted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };

    setup(pi, {
      agentDir,
      providers: [slack],
      bridges: (_pi, access) => [createSlackAccounts({ agentDir, ...access, env: {}, fetch: fakeFetch })],
    });
    const tui = makeTuiCtx(true);
    await handlers.get("session_start")!({}, tui);

    const listTool = tools.get("messaging_list_scheduled")!;
    const listRes = await listTool.execute("1", { provider: "slack", account: "work" }, undefined, undefined, tui);
    const listText = listRes.content[0]?.text ?? "";
    assert.match(listText, /Q01ALLOWED/);
    assert.doesNotMatch(listText, /Q02BLOCKED/);
    assert.doesNotMatch(listText, /Secret scheduled/);

    const blockedRes = await listTool.execute("2", { provider: "slack", account: "work", conversationId: "C99BLOCKED" }, undefined, undefined, tui);
    assert.match(blockedRes.content[0]?.text ?? "", /selected conversations/);

    const cancelTool = tools.get("messaging_cancel_scheduled")!;
    const cancelRes = await cancelTool.execute(
      "3",
      { provider: "slack", account: "work", conversationId: "C01ALLOWED", scheduledMessageId: "Q01ALLOWED" },
      undefined,
      undefined,
      tui,
    );
    assert.match(cancelRes.content[0]?.text ?? "", /"cancelled":true/);
    assert.deepEqual(deleted, [{ channel: "C01ALLOWED", scheduled_message_id: "Q01ALLOWED" }]);

    await handlers.get("session_shutdown")!({ reason: "exit" }, tui);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
