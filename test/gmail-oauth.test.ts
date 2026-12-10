import assert from "node:assert/strict";
import { mkdtempSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGmailApi } from "../src/gmail/api.ts";
import { authorizeGmail, GMAIL_SCOPE, tokenStore } from "../src/gmail/oauth.ts";

const CLIENT = {
  clientId: "1234567890-abcdef123.apps.googleusercontent.com",
  clientSecret: "GOCSPX-fictional-secret-123456",
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("tokenStore saves 0600 files and binds tokens to their Client ID", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "pmb-gmail-tok-")), "tokens");
  const store = tokenStore(dir);
  await store.write("work", { clientId: CLIENT.clientId, refreshToken: "rt-1", accessToken: "at-1", expiresAt: Date.now() + 60_000, email: "ada@example.com" });
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "work.token.json")).mode & 0o777, 0o600);
  }
  assert.equal((await store.tokenFor("work", CLIENT.clientId))?.email, "ada@example.com");
  assert.equal(await store.tokenFor("work", "9999999999-other.apps.googleusercontent.com"), undefined);
  await store.remove("work");
  assert.equal(await store.read("work"), undefined);
});

test("authorizeGmail runs PKCE loopback flow, exchanges code and fetches profile email", async () => {
  let tokenPostBody = "";
  const mockFetch = async (url: string, init?: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") {
      tokenPostBody = String(init?.body ?? "");
      return jsonResponse({ access_token: "at-fresh", refresh_token: "rt-fresh", expires_in: 3600 });
    }
    if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
      return jsonResponse({ emailAddress: "ada@example.com" });
    }
    throw new Error(`unexpected url: ${url}`);
  };

  let authUrl = "";
  const token = await authorizeGmail(CLIENT, {
    fetch: mockFetch,
    onAuthUrl: (url) => {
      authUrl = url;
    },
    openBrowser: async (url) => {
      const u = new URL(url);
      assert.equal(u.searchParams.get("scope"), GMAIL_SCOPE);
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      const redirectUri = u.searchParams.get("redirect_uri")!;
      const state = u.searchParams.get("state")!;
      const cbRes = await fetch(`${redirectUri}?code=auth-code-42&state=${encodeURIComponent(state)}`);
      assert.equal(cbRes.status, 200);
    },
  });

  assert.ok(authUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth"));
  assert.equal(token.refreshToken, "rt-fresh");
  assert.equal(token.accessToken, "at-fresh");
  assert.equal(token.email, "ada@example.com");
  const params = new URLSearchParams(tokenPostBody);
  assert.equal(params.get("code"), "auth-code-42");
  assert.ok(params.get("code_verifier"));
});

test("authorizeGmail rejects OAuth state mismatch", async () => {
  await assert.rejects(
    () =>
      authorizeGmail(CLIENT, {
        openBrowser: async (url) => {
          const redirectUri = new URL(url).searchParams.get("redirect_uri")!;
          const cbRes = await fetch(`${redirectUri}?code=auth-code&state=wrong-state`);
          assert.equal(cbRes.status, 400);
        },
      }),
    /state mismatch/,
  );
});

test("createGmailApi refreshes expired tokens once and retries on 401", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "pmb-gmail-api-")), "tokens");
  const store = tokenStore(dir);
  await store.write("default", {
    clientId: CLIENT.clientId,
    refreshToken: "rt-1",
    accessToken: "at-stale",
    expiresAt: Date.now() + 300_000,
    email: "ada@example.com",
  });

  let refreshCalls = 0;
  let apiCalls = 0;
  const api = createGmailApi({
    getClient: async () => CLIENT,
    tokens: store,
    fetch: async (url, init) => {
      if (url === "https://oauth2.googleapis.com/token") {
        refreshCalls++;
        return jsonResponse({ access_token: "at-refreshed", expires_in: 3600 });
      }
      apiCalls++;
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth === "Bearer at-stale") return jsonResponse({ error: { message: "Invalid Credentials" } }, 401);
      assert.equal(auth, "Bearer at-refreshed");
      return jsonResponse({ threads: [{ id: "t1" }] });
    },
  });

  const result = (await api.call("default", "list_threads", { maxResults: 5 })) as { threads: { id: string }[] };
  assert.deepEqual(result.threads, [{ id: "t1" }]);
  assert.equal(refreshCalls, 1);
  assert.equal(apiCalls, 2);
  assert.equal((await store.read("default"))?.accessToken, "at-refreshed");
});

test("tokenStore refuses symlinked directory and authorizeGmail handles access_denied and timeout", async () => {
  const base = mkdtempSync(join(tmpdir(), "pmb-gmail-sym-"));
  const target = mkdtempSync(join(tmpdir(), "pmb-gmail-sym-target-"));
  const link = join(base, "link");
  symlinkSync(target, link);
  const store = tokenStore(link);
  assert.equal(await store.read("default"), undefined);
  await assert.rejects(() => store.write("default", { clientId: CLIENT.clientId, refreshToken: "rt" }), /not a folder/);

  await assert.rejects(
    () =>
      authorizeGmail(CLIENT, {
        openBrowser: async (url) => {
          const u = new URL(url);
          const cbRes = await fetch(`${u.searchParams.get("redirect_uri")}?error=access_denied&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
          assert.equal(cbRes.status, 400);
        },
      }),
    /access_denied/,
  );

  await assert.rejects(
    () => authorizeGmail(CLIENT, { openBrowser: () => {}, timeoutMs: 30 }),
    /timed out/,
  );
});

test("createGmailApi does not recreate deleted token file if disconnected mid-refresh", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "pmb-gmail-race-")), "tokens");
  const store = tokenStore(dir);
  await store.write("default", { clientId: CLIENT.clientId, refreshToken: "rt-old" });

  const api = createGmailApi({
    getClient: async () => CLIENT,
    tokens: store,
    fetch: async (url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        // Simulate disconnect removing the token while refresh is in flight.
        await store.remove("default");
        return jsonResponse({ access_token: "at-new", expires_in: 3600 });
      }
      return jsonResponse({ threads: [] });
    },
  });

  await api.call("default", "list_threads", {});
  assert.equal(await store.read("default"), undefined, "in-flight refresh must not recreate a deleted token");
});
