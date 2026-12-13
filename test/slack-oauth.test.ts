import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isSlackAppToken, isSlackClientId, loadConfig, saveConfig } from "../src/config.ts";
import {
  authorizeSlack,
  refreshSlackToken,
  revokeSlackToken,
  SLACK_CALLBACK_PORT,
  slackAppManifest,
  slackSecretStore,
  slackTokenStore,
} from "../src/slack/oauth.ts";
import type { SlackClient, SlackFetch } from "../src/types/slack.ts";

const CLIENT: SlackClient = {
  clientId: "1234567890.9876543210123",
  clientSecret: "abcdef1234567890abcdef1234567890",
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("Slack Client ID, App-Level Token and config validation", async () => {
  assert.equal(isSlackClientId("1234567890.9876543210123"), true);
  assert.equal(isSlackClientId("not-a-client-id"), false);
  assert.equal(isSlackAppToken("xapp-1-A0123456789-1234567890123-abcdef0123456789abcdef0123456789"), true);
  assert.equal(isSlackAppToken("xoxp-1234567890-1234567890"), false);

  const dir = await mkdtemp(join(tmpdir(), "pi-slack-cfg-"));
  try {
    const file = join(dir, "pi-messaging-bridge.json");
    await saveConfig(file, {
      version: 1,
      accounts: [
        {
          provider: "slack",
          account: "work",
          label: "Acme Workspace",
          permissions: ["read", "send"],
          clientId: CLIENT.clientId,
          notifications: true,
          notifyFrom: ["C01GENERAL"],
        },
      ],
    });
    const loaded = await loadConfig(file);
    assert.equal(loaded.accounts[0]?.provider, "slack");
    assert.equal(loaded.accounts[0]?.clientId, CLIENT.clientId);
    assert.equal(loaded.accounts[0]?.notifications, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("slackAppManifest includes fixed loopback redirect, user scopes and Socket Mode user_events", () => {
  const manifest = slackAppManifest();
  assert.deepEqual(manifest.oauth_config.redirect_urls, [`http://127.0.0.1:${SLACK_CALLBACK_PORT}/callback`]);
  assert.equal(manifest.settings.socket_mode_enabled, true);
  assert.ok(manifest.oauth_config.scopes.user.includes("channels:history"));
  assert.ok(manifest.oauth_config.scopes.user.includes("chat:write"));
  assert.ok(manifest.settings.event_subscriptions.user_events.includes("message.im"));
  assert.ok(manifest.settings.event_subscriptions.user_events.includes("message.channels"));
});

test("authorizeSlack completes loopback OAuth, verifies state, exchanges code and fetches auth.test", async () => {
  const calls: string[] = [];
  const fakeFetch: SlackFetch = async (url, init) => {
    calls.push(url);
    if (url === "https://slack.com/api/oauth.v2.access") {
      const body = String(init?.body ?? "");
      assert.match(body, /code=test-auth-code/);
      assert.match(body, /client_id=1234567890\.9876543210123/);
      return jsonResponse({
        ok: true,
        team: { id: "T01TESTTEAM", name: "Acme" },
        authed_user: {
          id: "U01ALICE",
          access_token: "xoxp-test-access-token",
          refresh_token: "xoxe-1-test-refresh-token",
          expires_in: 43200,
        },
      });
    }
    if (url === "https://slack.com/api/auth.test") {
      assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer xoxp-test-access-token");
      return jsonResponse({ ok: true, team_id: "T01TESTTEAM", team: "Acme", user_id: "U01ALICE", user: "alice" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const token = await authorizeSlack(CLIENT, {
    port: 0,
    fetch: fakeFetch,
    openBrowser: async (authUrl) => {
      const parsed = new URL(authUrl);
      assert.equal(parsed.origin, "https://slack.com");
      assert.equal(parsed.pathname, "/oauth/v2/authorize");
      const redirectUri = parsed.searchParams.get("redirect_uri")!;
      const state = parsed.searchParams.get("state")!;
      const res = await fetch(`${redirectUri}?code=test-auth-code&state=${encodeURIComponent(state)}`);
      assert.equal(res.status, 200);
    },
  });

  assert.equal(token.clientId, CLIENT.clientId);
  assert.equal(token.accessToken, "xoxp-test-access-token");
  assert.equal(token.refreshToken, "xoxe-1-test-refresh-token");
  assert.equal(token.teamId, "T01TESTTEAM");
  assert.equal(token.teamName, "Acme");
  assert.equal(token.userId, "U01ALICE");
  assert.equal(token.userName, "alice");
  assert.ok(token.expiresAt && token.expiresAt > Date.now());
  assert.deepEqual(calls, ["https://slack.com/api/oauth.v2.access", "https://slack.com/api/auth.test"]);
});

test("authorizeSlack rejects OAuth state mismatch", async () => {
  await assert.rejects(
    authorizeSlack(CLIENT, {
      port: 0,
      openBrowser: async (authUrl) => {
        const redirectUri = new URL(authUrl).searchParams.get("redirect_uri")!;
        const res = await fetch(`${redirectUri}?code=abc&state=wrong-state`);
        assert.equal(res.status, 400);
      },
    }),
    /state mismatch/i,
  );
});

test("refreshSlackToken and revokeSlackToken handle Slack responses", async () => {
  const fakeFetch: SlackFetch = async (url, init) => {
    if (url === "https://slack.com/api/oauth.v2.access") {
      const body = String(init?.body ?? "");
      assert.match(body, /grant_type=refresh_token/);
      assert.match(body, /refresh_token=xoxe-old/);
      return jsonResponse({ ok: true, access_token: "xoxe.xoxp-new", refresh_token: "xoxe-new", expires_in: 3600 });
    }
    if (url === "https://slack.com/api/auth.revoke") {
      return jsonResponse({ ok: true, revoked: true });
    }
    throw new Error(`unexpected: ${url}`);
  };

  const fresh = await refreshSlackToken(CLIENT, "xoxe-old", fakeFetch);
  assert.equal(fresh.accessToken, "xoxe.xoxp-new");
  assert.equal(fresh.refreshToken, "xoxe-new");
  assert.ok(fresh.expiresAt && fresh.expiresAt > Date.now());

  await revokeSlackToken("xoxe.xoxp-new", fakeFetch);
});

test("slackTokenStore and slackSecretStore keep 0600 files bound to clientId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-slack-store-"));
  try {
    const secrets = slackSecretStore(dir);
    const tokens = slackTokenStore(dir);
    const appToken = "xapp-1-A0123456789-1234567890123-abcdef0123456789abcdef0123456789";

    await secrets.write("work", { ...CLIENT, appToken });
    const loadedSecret = await secrets.read("work");
    assert.deepEqual(loadedSecret, { ...CLIENT, appToken });
    if (process.platform !== "win32") {
      const mode = (await stat(join(dir, "work.json"))).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    await tokens.write("work", {
      clientId: CLIENT.clientId,
      accessToken: "xoxp-test-token",
      teamId: "T01TESTTEAM",
      teamName: "Acme",
      userId: "U01ALICE",
      userName: "alice",
    });
    assert.equal((await tokens.tokenFor("work", CLIENT.clientId))?.accessToken, "xoxp-test-token");
    assert.equal(await tokens.tokenFor("work", "9999999.9999999"), undefined);

    await tokens.remove("work");
    await secrets.remove("work");
    assert.equal(await tokens.read("work"), undefined);
    assert.equal(await secrets.read("work"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
