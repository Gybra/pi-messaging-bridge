import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingError } from "../src/errors.ts";
import { forgetMailbox, gmail, pendingReply } from "../src/providers/gmail/index.ts";
import type { Call } from "../src/types/provider.ts";

// Fictional mailbox: search_threads and get_message shapes as Google's Gmail MCP server returns them.
const MESSAGES: Record<string, Record<string, unknown>> = {
  m1: { id: "m1", threadId: "t1", sender: "Ada Lovelace <ada@example.com>", toRecipients: ["me@example.com"], ccRecipients: ["grace@example.com"], subject: "Release", plaintextBody: "first", date: "2026-12-01T10:00:00Z", labelIds: ["INBOX"], viewUrl: "https://mail.google.com/x" },
  m2: { id: "m2", threadId: "t1", sender: "me@example.com", toRecipients: ["ada@example.com"], bccRecipients: ["boss@example.com"], subject: "Re: Release", plaintextBody: "second", date: "2026-12-02T10:00:00Z", labelIds: ["SENT"] },
  m3: { id: "m3", threadId: "t1", sender: "Ada Lovelace <ada@example.com>", toRecipients: ["me@example.com"], subject: "Re: Release", plaintextBody: "third", date: "2026-12-03T10:00:00Z", labelIds: ["INBOX", "UNREAD"] },
  m4: { id: "m4", threadId: "t2", sender: "grace@example.com", toRecipients: ["me@example.com"], subject: "Invoice", plaintextBody: "fourth", date: "2026-12-04T10:00:00Z", labelIds: ["INBOX"] },
};
const row = (id: string) => ({ id, threadId: MESSAGES[id].threadId, sender: MESSAGES[id].sender, subject: MESSAGES[id].subject });
const THREADS = {
  threads: [
    { id: "t2", messageCount: 1, messages: [row("m4")] },
    { id: "t1", messageCount: 3, messages: ["m1", "m2", "m3"].map(row) },
  ],
  nextPageToken: "NEXT",
};

function fakeCall(server = "gmail", searchResult: unknown = THREADS, messages = MESSAGES) {
  const calls: [string, Record<string, unknown>][] = [];
  const pending: unknown[] = [];
  const fn = async (tool: string, args: Record<string, unknown>) => {
    calls.push([tool, Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))]);
    if (tool === "search_threads") return searchResult;
    if (tool === "get_message") return messages[String(args.messageId)];
    if (tool === "send_message" || tool === "create_draft") {
      if (typeof args.replyToMessageId === "string") pending.push(pendingReply(server, "call-1", args.replyToMessageId)?.text);
      return tool === "send_message" ? { id: "sent-1", threadId: "t9" } : { id: "draft-1" };
    }
    throw new Error(`unexpected ${tool}`);
  };
  const call: Call = Object.assign(fn, { server, callId: "call-1" });
  return { call, calls, pending };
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

test("threads are conversations named by their subject, with a Gmail query, Gmail's page size limit and its next page", async () => {
  const { call, calls } = fakeCall();
  const page = await gmail.listConversations!(call, { query: "from:ada", unreadOnly: true, limit: 80, cursor: "PREV" });
  assert.deepEqual(calls, [["search_threads", { query: "from:ada is:unread", pageSize: 50, pageToken: "PREV", view: "THREAD_VIEW_MINIMAL" }]]);
  assert.deepEqual(page.items.map((c) => [c.id, c.kind, c.name, c.extra?.messageCount]), [["t2", "email_thread", "Invoice", 1], ["t1", "email_thread", "Release", 3]]);
  assert.deepEqual(page.items[1].extra?.participants, ["Ada Lovelace <ada@example.com>", "me@example.com"]);
  assert.equal(page.nextCursor, "NEXT");
});

test("a thread found before is read message by message, newest first, in pages, with every recipient", async () => {
  const { call } = fakeCall();
  await gmail.listConversations!(call, { limit: 20 });
  const first = await gmail.getMessages!(call, { conversationId: "t1", limit: 2 });
  assert.deepEqual(first.items.map((m) => m.text), ["third", "second"]);
  assert.equal(first.nextCursor, "1");
  assert.equal(first.notes, undefined, "the whole thread is known");
  const second = await gmail.getMessages!(call, { conversationId: "t1", limit: 2, cursor: "1" });
  assert.deepEqual(second.items.map((m) => m.text), ["first"]);
  assert.equal(second.nextCursor, undefined);
  const m1 = second.items[0];
  assert.deepEqual(m1.from, { id: "ada@example.com", email: "ada@example.com", name: "Ada Lovelace" });
  assert.deepEqual(m1.to, [{ id: "me@example.com", email: "me@example.com", name: undefined }]);
  assert.deepEqual(m1.cc, [{ id: "grace@example.com", email: "grace@example.com", name: undefined }]);
  assert.equal(m1.subject, "Release");
  assert.equal(m1.conversationId, "t1");
  assert.equal(first.items[1].outgoing, true, "SENT means the user wrote it");
  assert.deepEqual(first.items[1].extra, { bcc: [{ id: "boss@example.com", email: "boss@example.com", name: undefined }] });
  assert.deepEqual(m1.extra, { viewUrl: "https://mail.google.com/x" });
  const filtered = await gmail.getMessages!(call, { conversationId: "t1", after: "2026-12-01T12:00:00Z", limit: 1 });
  assert.deepEqual(filtered.items.map((m) => m.id), ["m3"]);
  assert.equal(filtered.nextCursor, "1");
});

test("a thread Google returned only in part says so", async () => {
  const { call } = fakeCall("gmail", { threads: [{ id: "t1", messageCount: 9, messages: ["m1", "m2", "m3"].map(row) }] });
  await gmail.listConversations!(call, { limit: 5 });
  const page = await gmail.getMessages!(call, { conversationId: "t1", limit: 10 });
  assert.equal(page.items.length, 3);
  assert.match(page.notes![0], /Gmail returned 3 of the 9 messages of this thread/);
});

test("each mailbox knows only its own threads, and a thread that changed must be found again", async () => {
  await gmail.listConversations!(fakeCall("gmail-work").call, { limit: 5 });
  const other = fakeCall("gmail");
  forgetMailbox("gmail");
  assert.equal(await code(gmail.getMessages!(other.call, { conversationId: "t1", limit: 5 })), "invalid_request", "known only to gmail-work");
  // The IDs now lead to another thread: refused, and forgotten.
  const moved = { ...MESSAGES, m1: { ...MESSAGES.m1, threadId: "t7" } };
  const work = fakeCall("gmail-work", THREADS, moved);
  assert.equal(await code(gmail.getMessages!(work.call, { conversationId: "t1", limit: 5 })), "invalid_request");
  const again = work.calls.length;
  assert.equal(await code(gmail.getMessages!(work.call, { conversationId: "t1", limit: 5 })), "invalid_request");
  assert.equal(work.calls.length, again, "nothing is read for a forgotten thread");
});

test("an unknown thread asks to find it first; threadId and bad cursors are refused", async () => {
  const { call, calls } = fakeCall("gmail-none");
  assert.equal(await code(gmail.getMessages!(call, { conversationId: "never-seen", limit: 5 })), "invalid_request");
  assert.equal(await code(gmail.getMessages!(call, { conversationId: "t1", threadId: "t1", limit: 5 })), "unsupported");
  assert.equal(await code(gmail.search!(call, { query: "x", cursor: "NEXT", limit: 5 })), "invalid_request");
  assert.deepEqual(calls, []);
});

test("search pages through every message of a page of threads before the next page, without skipping", async () => {
  const { call, calls } = fakeCall();
  const first = await gmail.search!(call, { query: "release", limit: 3 });
  assert.deepEqual(calls[0], ["search_threads", { query: "release", pageSize: 3, view: "THREAD_VIEW_MINIMAL" }]);
  assert.deepEqual(first.items.map((m) => m.id), ["m4", "m3", "m2"]);
  assert.equal(first.nextCursor, "3:");
  const second = await gmail.search!(call, { query: "release", limit: 3, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((m) => m.id), ["m1"], "the fourth message is not skipped");
  assert.equal(second.nextCursor, "0:NEXT");
  await gmail.search!(call, { query: "release", limit: 3, cursor: second.nextCursor });
  assert.equal(calls.filter(([tool]) => tool === "search_threads").at(-1)?.[1].pageToken, "NEXT");
});

test("search adds time operators and leaves out the messages of a matching thread outside them", async () => {
  const { call, calls } = fakeCall();
  const page = await gmail.search!(call, { query: "release", after: "2026-12-02T12:00:00Z", before: "2026-12-05T00:00:00Z", limit: 10 });
  assert.equal(calls[0][1].query, `release after:${Date.parse("2026-12-02T12:00:00Z") / 1000} before:${Date.parse("2026-12-05T00:00:00Z") / 1000}`);
  await gmail.search!(call, { query: "x", before: "2026-12-05T00:00:00.500Z", limit: 1 });
  assert.equal(calls.filter(([tool]) => tool === "search_threads").at(-1)?.[1].query, `x before:${Date.parse("2026-12-05T00:00:00Z") / 1000 + 1}`, "an exclusive upper limit rounds up");
  assert.deepEqual(page.items.map((m) => m.id), ["m4", "m3"], "m1 and m2 are older than after");
  const one = await gmail.search!(fakeCall().call, { query: "release", conversationId: "t2", limit: 10 });
  assert.deepEqual(one.items.map((m) => m.id), ["m4"]);
  assert.match(one.notes!.join(" "), /each page of results is filtered/);
  assert.equal(await code(gmail.search!(call, { query: "x", after: "yesterday", limit: 1 })), "invalid_request");
});

test("a send names its recipients; a reply reads the answered message, which the review can show", async () => {
  const { call, calls, pending } = fakeCall();
  assert.deepEqual(await gmail.send!(call, { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", text: "Done.", mode: "send" }), { status: "sent", id: "sent-1" });
  assert.deepEqual(await gmail.send!(call, { conversationId: "t1", replyTo: "m3", to: ["ada@example.com"], text: "Thanks.", mode: "send" }), { status: "sent", id: "sent-1" });
  assert.deepEqual(await gmail.send!(call, { conversationId: "t1", replyTo: "m3", to: ["ada@example.com"], text: "Draft.", mode: "draft" }), { status: "draft", id: "draft-1" });
  assert.deepEqual(calls.filter(([tool]) => tool !== "get_message"), [
    ["send_message", { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", body: "Done." }],
    ["send_message", { to: ["ada@example.com"], body: "Thanks.", replyToMessageId: "m3", replyThreadId: "t1" }],
    ["create_draft", { to: ["ada@example.com"], body: "Draft.", replyToMessageId: "m3" }],
  ]);
  assert.deepEqual(pending, ["third", "third"], "the original is available while the send runs");
  assert.equal(pendingReply("gmail", "call-1", "m3"), undefined, "and forgotten after");
});

test("a send without recipients, with an attachment, in a thread without replyTo or with a reply from another thread is refused", async () => {
  const { call, calls } = fakeCall();
  assert.equal(await code(gmail.send!(call, { text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", attachment: "f.pdf", mode: "send" })), "unsupported");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], conversationId: "t1", text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], replyTo: "m3", text: "x", mode: "draft" })), "invalid_request");
  assert.equal(calls.length, 0);
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], conversationId: "t2", replyTo: "m3", text: "x", mode: "send" })), "invalid_request");
  // The original must be the message asked for, with a plain-text body the review can show.
  const wrongId = fakeCall("gmail", THREADS, { ...MESSAGES, m3: { ...MESSAGES.m3, id: "m9" } });
  assert.equal(await code(gmail.send!(wrongId.call, { to: ["a@example.com"], conversationId: "t1", replyTo: "m3", text: "x", mode: "send" })), "invalid_request");
  const htmlOnly = fakeCall("gmail", THREADS, { ...MESSAGES, m3: { ...MESSAGES.m3, plaintextBody: undefined, snippet: "short" } });
  assert.equal(await code(gmail.send!(htmlOnly.call, { to: ["a@example.com"], conversationId: "t1", replyTo: "m3", text: "x", mode: "draft" })), "unsupported");
  assert.deepEqual([...calls, ...wrongId.calls, ...htmlOnly.calls].map(([tool]) => tool), ["get_message", "get_message", "get_message"], "nothing sent");
});
