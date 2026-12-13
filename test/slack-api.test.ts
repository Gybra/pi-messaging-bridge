import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { createSlackApi } from "../src/slack/api.ts";
import { slackTokenStore } from "../src/slack/oauth.ts";
import type { SlackClient, SlackFetch, SlackToken } from "../src/types/slack.ts";

const CLIENT: SlackClient = {
  clientId: "1234567890.9876543210123",
  clientSecret: "abcdef1234567890abcdef1234567890",
};

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

async function withStore(token: SlackToken, fn: (tokens: ReturnType<typeof slackTokenStore>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-slack-api-"));
  try {
    const tokens = slackTokenStore(dir);
    await tokens.write("work", token);
    await fn(tokens);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("createSlackApi calls Slack Web API with bearer auth and maps ok:false errors", async () => {
  await withStore({ clientId: CLIENT.clientId, accessToken: "xoxp-valid" }, async (tokens) => {
    const seen: { url: string; method?: string; auth?: string }[] = [];
    const fakeFetch: SlackFetch = async (url, init) => {
      seen.push({ url, method: init?.method, auth: (init?.headers as Record<string, string>)?.Authorization });
      if (url.startsWith("https://slack.com/api/conversations.list")) {
        return jsonResponse({ ok: true, channels: [{ id: "C01GEN", name: "general" }] });
      }
      if (url === "https://slack.com/api/chat.postMessage") {
        return jsonResponse({ ok: false, error: "channel_not_found" });
      }
      if (url.startsWith("https://slack.com/api/conversations.history")) {
        return jsonResponse({ ok: false, error: "invalid_auth" });
      }
      throw new Error(`unexpected ${url}`);
    };

    const api = createSlackApi({ getClient: async () => CLIENT, tokens, fetch: fakeFetch });
    const list = (await api.call("work", "conversations.list", { types: "public_channel", limit: 20 })) as { channels: unknown[] };
    assert.equal(list.channels.length, 1);
    assert.equal(seen[0]?.auth, "Bearer xoxp-valid");
    assert.equal(seen[0]?.method, "GET");

    await assert.rejects(
      api.call("work", "chat.postMessage", { channel: "C99MISSING", text: "hi" }),
      (err: unknown) => err instanceof MessagingError && err.code === "provider_error" && /channel_not_found/.test(err.message),
    );
    await assert.rejects(
      api.call("work", "conversations.history", { channel: "C01GEN" }),
      (err: unknown) => err instanceof MessagingError && err.code === "unavailable",
    );
  });
});

test("createSlackApi refreshes rotating token on expiry or token_expired in single-flight", async () => {
  await withStore(
    {
      clientId: CLIENT.clientId,
      accessToken: "xoxe.xoxp-expired",
      refreshToken: "xoxe-1-refresh",
      expiresAt: Date.now() + 600_000,
    },
    async (tokens) => {
      let refreshes = 0;
      const fakeFetch: SlackFetch = async (url, init) => {
        if (url === "https://slack.com/api/oauth.v2.access") {
          refreshes += 1;
          return jsonResponse({ ok: true, access_token: "xoxe.xoxp-fresh", refresh_token: "xoxe-2-refresh", expires_in: 3600 });
        }
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === "Bearer xoxe.xoxp-expired") {
          return jsonResponse({ ok: false, error: "token_expired" });
        }
        assert.equal(auth, "Bearer xoxe.xoxp-fresh");
        return jsonResponse({ ok: true, channels: [] });
      };

      const api = createSlackApi({ getClient: async () => CLIENT, tokens, fetch: fakeFetch });
      const [a, b] = await Promise.all([api.call("work", "conversations.list", {}), api.call("work", "conversations.list", {})]);
      assert.ok(a && b);
      assert.equal(refreshes, 1);
      const saved = await tokens.read("work");
      assert.equal(saved?.accessToken, "xoxe.xoxp-fresh");
      assert.equal(saved?.refreshToken, "xoxe-2-refresh");
    },
  );
});

test("createSlackApi maps 429 rate limits cleanly", async () => {
  await withStore({ clientId: CLIENT.clientId, accessToken: "xoxp-valid" }, async (tokens) => {
    const fakeFetch: SlackFetch = async () => jsonResponse({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "12" });
    const api = createSlackApi({ getClient: async () => CLIENT, tokens, fetch: fakeFetch });
    await assert.rejects(
      api.call("work", "conversations.list", {}),
      (err: unknown) => err instanceof MessagingError && err.code === "provider_error" && /12/.test(err.message),
    );
  });
});

test("createSlackApi downloadFile enforces *.slack.com HTTPS, rejects external redirects, and caps size", async () => {
  await withStore({ clientId: CLIENT.clientId, accessToken: "xoxp-valid" }, async (tokens) => {
    const fakeFetch: SlackFetch = async (url, init) => {
      assert.equal(init?.redirect, "manual");
      if (url === "https://files.slack.com/files-pri/T01-F01/download/report.txt") {
        assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer xoxp-valid");
        return new Response("hello slack", { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (url === "https://files.slack.com/files-pri/T01-F02/download/evil.txt") {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example.com/steal" } });
      }
      throw new Error(`unexpected ${url}`);
    };

    const api = createSlackApi({ getClient: async () => CLIENT, tokens, fetch: fakeFetch });
    const bytes = await api.downloadFile("work", "https://files.slack.com/files-pri/T01-F01/download/report.txt");
    assert.equal(bytes.toString("utf8"), "hello slack");

    await assert.rejects(
      api.downloadFile("work", "https://evil.example.com/file.txt"),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
    );
    await assert.rejects(
      api.downloadFile("work", "http://files.slack.com/file.txt"),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
    );
    await assert.rejects(
      api.downloadFile("work", "https://files.slack.com/files-pri/T01-F02/download/evil.txt"),
      (err: unknown) => err instanceof MessagingError && err.code === "provider_error",
    );
  });
});

test("createSlackApi downloadFile enforces streaming size cap when Content-Length is absent", async () => {
  await withStore({ clientId: CLIENT.clientId, accessToken: "xoxp-valid" }, async (tokens) => {
    let chunksPulled = 0;
    const fakeFetch: SlackFetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(64));
          if (chunksPulled >= 10) controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };

    const api = createSlackApi({ getClient: async () => CLIENT, tokens, fetch: fakeFetch, maxDownloadBytes: 100 });
    await assert.rejects(
      api.downloadFile("work", "https://files.slack.com/files-pri/T01-F03/download/big.bin"),
      (err: unknown) => err instanceof MessagingError && err.code === "provider_error" && /limit/i.test(err.message),
    );
    assert.ok(chunksPulled < 10, `expected stream to stop early, pulled ${chunksPulled} chunks`);
  });
});
