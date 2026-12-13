import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MessagingError } from "../src/errors.ts";
import { createSlackAccounts, SLACK_SECRETS_DIR } from "../src/slack/accounts.ts";
import { slackSecretStore, slackTokenStore } from "../src/slack/oauth.ts";
import type { Config } from "../src/types/config.ts";
import type { SlackFetch } from "../src/types/slack.ts";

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

    // Guard blocks file & shell access to Slack secrets
    assert.ok(accounts.guard({ toolName: "read", input: { path: join(secretsDir, "work.token.json") } }));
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
