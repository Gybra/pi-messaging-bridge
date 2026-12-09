import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingError } from "../src/errors.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import type { Call } from "../src/types/provider.ts";

// Fictional mailbox: search_threads and get_message shapes as Google's Gmail MCP server returns them.
const MESSAGES: Record<string, Record<string, unknown>> = {
  m1: { id: "m1", threadId: "t1", sender: "Ada Lovelace <ada@example.com>", toRecipients: ["me@example.com"], subject: "Release", plaintextBody: "first", date: "2026-12-01T10:00:00Z", labelIds: ["INBOX"], viewUrl: "https://mail.google.com/x" },
  m2: { id: "m2", threadId: "t1", sender: "me@example.com", toRecipients: ["ada@example.com"], subject: "Re: Release", plaintextBody: "second", date: "2026-12-02T10:00:00Z", labelIds: ["SENT"] },
  m3: { id: "m3", threadId: "t1", sender: "Ada Lovelace <ada@example.com>", toRecipients: ["me@example.com"], subject: "Re: Release", plaintextBody: "third", date: "2026-12-03T10:00:00Z", labelIds: ["INBOX", "UNREAD"] },
  m4: { id: "m4", threadId: "t2", sender: "grace@example.com", toRecipients: ["me@example.com"], subject: "Invoice", plaintextBody: "fourth", date: "2026-12-04T10:00:00Z", labelIds: ["INBOX"] },
};
const THREADS = {
  threads: [
    { id: "t2", messageCount: 1, messages: [{ id: "m4", threadId: "t2", sender: "grace@example.com", subject: "Invoice" }] },
    { id: "t1", messageCount: 3, messages: ["m1", "m2", "m3"].map((id) => ({ id, threadId: "t1", sender: MESSAGES[id].sender, subject: MESSAGES[id].subject })) },
  ],
  nextPageToken: "NEXT",
};

function fakeCall(searchResult: unknown = THREADS) {
  const calls: [string, Record<string, unknown>][] = [];
  const call: Call = async (tool, args) => {
    const sent = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    calls.push([tool, sent]);
    if (tool === "search_threads") return searchResult;
    if (tool === "get_message") return MESSAGES[String(args.messageId)];
    if (tool === "send_message") return { id: "sent-1", threadId: "t9" };
    if (tool === "create_draft") return { id: "draft-1" };
    throw new Error(`unexpected ${tool}`);
  };
  return { call, calls };
}

const code = async (promise: Promise<unknown>) => promise.then(() => "none", (e: MessagingError) => e.code);

test("only reads, one draft tool and one send tool are supported; replies, labels and trash are not", () => {
  const writes = Object.entries(gmail.toolClasses).filter(([, c]) => c.operation !== "read").map(([name, c]) => `${name}:${c.operation}`);
  assert.deepEqual(writes.sort(), ["create_draft:draft", "send_message:send"]);
  for (const blocked of ["get_thread", "reply", "forward", "update_draft", "trash_thread", "mark_thread_spam", "label_thread", "create_filter"]) {
    assert.equal(gmail.toolClasses[blocked], undefined, blocked);
  }
  assert.equal(gmail.server("default"), "gmail");
  assert.equal(gmail.server("work"), "gmail-work");
});

test("threads are conversations named by their subject, with a Gmail query and its next page", async () => {
  const { call, calls } = fakeCall();
  const page = await gmail.listConversations!(call, { query: "from:ada", unreadOnly: true, limit: 2, cursor: "PREV" });
  assert.deepEqual(calls, [["search_threads", { query: "from:ada is:unread", pageSize: 2, pageToken: "PREV", view: "THREAD_VIEW_MINIMAL" }]]);
  assert.deepEqual(page.items.map((c) => [c.id, c.kind, c.name, c.extra?.messageCount]), [["t2", "email_thread", "Invoice", 1], ["t1", "email_thread", "Release", 3]]);
  assert.deepEqual(page.items[1].extra?.participants, ["Ada Lovelace <ada@example.com>", "me@example.com"]);
  assert.equal(page.nextCursor, "NEXT");
});

test("a thread found before is read message by message, newest first, in pages", async () => {
  const { call } = fakeCall();
  await gmail.listConversations!(call, { limit: 20 });
  const reads = fakeCall();
  const first = await gmail.getMessages!(reads.call, { conversationId: "t1", limit: 2 });
  assert.deepEqual(reads.calls, [["get_message", { messageId: "m3", messageFormat: "PLAIN_TEXT" }], ["get_message", { messageId: "m2", messageFormat: "PLAIN_TEXT" }]]);
  assert.deepEqual(first.items.map((m) => m.text), ["third", "second"]);
  assert.equal(first.nextCursor, "1");
  const second = await gmail.getMessages!(reads.call, { conversationId: "t1", limit: 2, cursor: "1" });
  assert.deepEqual(second.items.map((m) => m.text), ["first"]);
  assert.equal(second.nextCursor, undefined);
  const m1 = second.items[0];
  assert.deepEqual(m1.from, { id: "ada@example.com", email: "ada@example.com", name: "Ada Lovelace" });
  assert.deepEqual(m1.to, [{ id: "me@example.com", email: "me@example.com", name: undefined }]);
  assert.equal(m1.subject, "Release");
  assert.equal(m1.conversationId, "t1");
  assert.equal(first.items[1].outgoing, true, "SENT means the user wrote it");
  assert.deepEqual(m1.extra, { viewUrl: "https://mail.google.com/x" });
});

test("a time filter reads the whole thread and pages what is left", async () => {
  const { call } = fakeCall();
  await gmail.listConversations!(call, { limit: 20 });
  const page = await gmail.getMessages!(call, { conversationId: "t1", after: "2026-12-01T12:00:00Z", limit: 1 });
  assert.deepEqual(page.items.map((m) => m.id), ["m3"]);
  assert.equal(page.nextCursor, "1");
});

test("an unknown thread asks to find it first; threadId and bad cursors are refused", async () => {
  const { call, calls } = fakeCall();
  assert.equal(await code(gmail.getMessages!(call, { conversationId: "never-seen", limit: 5 })), "invalid_request");
  assert.equal(await code(gmail.getMessages!(call, { conversationId: "t1", threadId: "t1", limit: 5 })), "unsupported");
  assert.deepEqual(calls, []);
});

test("search adds time operators, reads the newest messages of the matching threads and can keep one thread", async () => {
  const { call, calls } = fakeCall();
  const page = await gmail.search!(call, { query: "release", after: "2026-12-01", before: "2026-12-05T00:00:00Z", limit: 3 });
  assert.deepEqual(calls[0], ["search_threads", { query: "release after:1796083200 before:1796428800", pageSize: 3, view: "THREAD_VIEW_MINIMAL" }]);
  assert.deepEqual(page.items.map((m) => m.id), ["m4", "m3", "m2"], "newest first, at most limit");
  assert.equal(page.nextCursor, "NEXT");
  const one = await gmail.search!(fakeCall().call, { query: "release", conversationId: "t2", limit: 10 });
  assert.deepEqual(one.items.map((m) => m.id), ["m4"]);
  assert.match(one.notes!.join(" "), /only this page/);
  assert.equal(await code(gmail.search!(call, { query: "x", after: "yesterday", limit: 1 })), "invalid_request");
});

test("a send names its recipients; a reply also names the message it answers", async () => {
  const { call, calls } = fakeCall();
  assert.deepEqual(await gmail.send!(call, { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", text: "Done.", mode: "send" }), { status: "sent", id: "sent-1" });
  assert.deepEqual(await gmail.send!(call, { conversationId: "t1", replyTo: "m3", to: ["ada@example.com"], text: "Thanks.", mode: "send" }), { status: "sent", id: "sent-1" });
  assert.deepEqual(await gmail.send!(call, { replyTo: "m3", to: ["ada@example.com"], text: "Draft.", mode: "draft" }), { status: "draft", id: "draft-1" });
  assert.deepEqual(calls, [
    ["send_message", { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", body: "Done." }],
    ["send_message", { to: ["ada@example.com"], body: "Thanks.", replyToMessageId: "m3", replyThreadId: "t1" }],
    ["create_draft", { to: ["ada@example.com"], body: "Draft.", replyToMessageId: "m3" }],
  ]);
});

test("a send without recipients, with an attachment or in a thread without replyTo is refused before any call", async () => {
  const { call, calls } = fakeCall();
  assert.equal(await code(gmail.send!(call, { text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", attachment: "f.pdf", mode: "send" })), "unsupported");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], conversationId: "t1", text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], conversationId: "t1", replyTo: "m3", text: "x", mode: "draft" })), "invalid_request");
  assert.deepEqual(calls, []);
});
