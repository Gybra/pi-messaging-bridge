import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { createGmailApi } from "../src/gmail/api.ts";
import { buildSizedGmailMime } from "../src/gmail/mime.ts";
import { MAX_GMAIL_MESSAGE_BYTES } from "../src/gmail/outbox.ts";
import { tokenStore } from "../src/gmail/oauth.ts";
import type { GmailClient } from "../src/types/gmail.ts";

const CLIENT: GmailClient = { clientId: "12345-test.apps.googleusercontent.com", clientSecret: "GOCSPX-testsecret123" };

async function setupApi(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  timeouts?: { requestTimeoutMs?: number; uploadTimeoutMs?: number },
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-gmail-api-"));
  const tokens = tokenStore(dir);
  await tokens.write("default", {
    clientId: CLIENT.clientId,
    refreshToken: "refresh-tok",
    accessToken: "access-1",
    expiresAt: Date.now() + 3_600_000,
    email: "me@example.com",
  });
  const api = createGmailApi({
    getClient: async () => CLIENT,
    tokens,
    fetch: fetchImpl,
    ...timeouts,
  });
  return { api, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("createGmailApi uses multipart upload for send_message and create_draft with attachments", async () => {
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const { api, cleanup } = await setupApi(async (url, init) => {
    requests.push({
      url,
      headers: (init?.headers as Record<string, string>) ?? {},
      body: String(init?.body ?? ""),
    });
    return new Response(JSON.stringify({ id: "msg-upload-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  try {
    const attachments = [
      { name: "a.txt", mime: "text/plain", bytes: Buffer.from("hello-a", "utf8") },
      { name: "b.pdf", mime: "application/pdf", bytes: Buffer.from([1, 2, 3, 4]) },
    ];
    const sendArgs = { to: ["ada@example.com"], subject: "Files", body: "See attached", threadId: "t12345678" };
    const draftArgs = { to: ["ada@example.com"], subject: "Draft files", body: "Draft body", threadId: "t12345678" };
    await api.call("default", "send_message", { ...sendArgs, rawMime: buildSizedGmailMime(sendArgs, attachments) });
    await api.call("default", "create_draft", { ...draftArgs, rawMime: buildSizedGmailMime(draftArgs, attachments) });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart");
    assert.match(requests[0].headers["Content-Type"], /^multipart\/related; boundary="/);
    assert.match(requests[0].body, /\{"threadId":"t12345678"\}/);
    assert.match(requests[0].body, /Content-Type: message\/rfc822/);
    assert.match(requests[0].body, /Content-Type: multipart\/mixed; boundary="/);
    assert.match(requests[0].body, /filename="a\.txt"/);
    assert.match(requests[0].body, /filename="b\.pdf"/);

    assert.equal(requests[1].url, "https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=multipart");
    assert.match(requests[1].body, /\{"message":\{"threadId":"t12345678"\}\}/);
  } finally {
    await cleanup();
  }
});

test("createGmailApi multipart upload retries once after 401 token refresh", async () => {
  let uploadCalls = 0;
  let refreshCalls = 0;
  const { api, cleanup } = await setupApi(async (url, init) => {
    if (url.includes("oauth2.googleapis.com/token")) {
      refreshCalls++;
      return new Response(JSON.stringify({ access_token: "access-2", expires_in: 3600 }), { status: 200 });
    }
    uploadCalls++;
    const auth = (init?.headers as Record<string, string>)?.Authorization;
    if (uploadCalls === 1) {
      assert.equal(auth, "Bearer access-1");
      return new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 });
    }
    assert.equal(auth, "Bearer access-2");
    return new Response(JSON.stringify({ id: "msg-retried" }), { status: 200 });
  });

  try {
    const retryArgs = { to: ["ada@example.com"], body: "Retry me" };
    const res = (await api.call("default", "send_message", {
      ...retryArgs,
      rawMime: buildSizedGmailMime(retryArgs, [{ name: "a.txt", mime: "text/plain", bytes: Buffer.from("hi") }]),
    })) as { id: string };
    assert.equal(res.id, "msg-retried");
    assert.equal(refreshCalls, 1);
    assert.equal(uploadCalls, 2);
  } finally {
    await cleanup();
  }
});

test("createGmailApi rejects encoded multipart email exceeding 25 MB before making a network call", async () => {
  let fetched = false;
  const { api, cleanup } = await setupApi(async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });

  try {
    // 19 MB raw becomes >25 MB after base64 MIME encoding.
    const huge = Buffer.alloc(19 * 1024 * 1024, 0x41);
    assert.ok(Math.ceil((huge.length * 4) / 3) > MAX_GMAIL_MESSAGE_BYTES);
    assert.throws(
      () =>
        buildSizedGmailMime(
          { to: ["ada@example.com"], body: "Too big" },
          [{ name: "huge.bin", mime: "application/octet-stream", bytes: huge }],
        ),
      (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /25 MB/.test(err.message),
    );
    assert.equal(fetched, false);
  } finally {
    await cleanup();
  }
});

test("createGmailApi uses the longer uploadTimeoutMs for multipart uploads (send and draft) while keeping requestTimeoutMs for JSON calls", async () => {
  const { api, cleanup } = await setupApi(
    async (_url, init) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 60);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
      return new Response(JSON.stringify({ id: "slow-upload-ok" }), { status: 200 });
    },
    { requestTimeoutMs: 25, uploadTimeoutMs: 500 },
  );

  try {
    await assert.rejects(() => api.call("default", "list_threads", {}));
    const slowArgs = { to: ["ada@example.com"], body: "Slow uplink" };
    const rawMime = buildSizedGmailMime(slowArgs, [{ name: "a.bin", mime: "application/octet-stream", bytes: Buffer.from([1, 2, 3]) }]);
    const sent = (await api.call("default", "send_message", { ...slowArgs, rawMime })) as { id: string };
    const draft = (await api.call("default", "create_draft", { ...slowArgs, rawMime })) as { id: string };
    assert.equal(sent.id, "slow-upload-ok");
    assert.equal(draft.id, "slow-upload-ok");
  } finally {
    await cleanup();
  }
});
