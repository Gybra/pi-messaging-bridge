import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingError } from "../src/errors.ts";
import { forgetMailbox, gmail, isElicitationRefusal } from "../src/providers/gmail/index.ts";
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
  const fn = async (tool: string, args: Record<string, unknown>) => {
    calls.push([tool, Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))]);
    if (tool === "search_threads") return searchResult;
    if (tool === "get_message") return messages[String(args.messageId)];
    if (tool === "send_message") return { id: "sent-1", threadId: "t9" };
    if (tool === "create_draft") return { id: "draft-1", ...(args.replyToMessageId ? { viewUrl: "https://mail.google.com/d" } : {}) };
    if (tool === "unlabel_thread") return { threadId: args.threadId };
    if (tool === "update_message_labels") return { messageId: args.messageId, labelIds: [] };
    throw new Error(`unexpected ${tool}`);
  };
  const call: Call = Object.assign(fn, { server });
  return { call, calls };
}

const code = async (promise: Promise<unknown>) => promise.then(() => "none", (e: MessagingError) => e.code);

test("only supported reads, drafts, sends and label tools are exposed; trash, spam, replies and filters stay blocked", () => {
  const writes = Object.entries(gmail.toolClasses).filter(([, c]) => c.operation !== "read").map(([name, c]) => `${name}:${c.operation}`);
  assert.deepEqual(writes.sort(), ["create_draft:draft", "label_thread:labels", "send_message:send", "unlabel_thread:labels", "update_message_labels:labels"]);
  for (const blocked of ["get_thread", "reply", "forward", "update_draft", "trash_thread", "mark_thread_spam", "create_filter", "create_label", "delete_label"]) {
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

test("a send or draft is a new email to named recipients", async () => {
  const { call, calls } = fakeCall();
  assert.deepEqual(await gmail.send!(call, { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", text: "Done.", mode: "send" }), { status: "sent", id: "sent-1" });
  assert.deepEqual(await gmail.send!(call, { to: ["ada@example.com"], subject: "Re: Release", text: "Draft.", mode: "draft" }), { status: "draft", id: "draft-1" });
  assert.deepEqual(calls, [
    ["send_message", { to: ["ada@example.com"], cc: ["grace@example.com"], subject: "Release", body: "Done." }],
    ["create_draft", { to: ["ada@example.com"], subject: "Re: Release", body: "Draft." }],
  ]);
});

test("a send without recipients, with an attachment or as a reply in a thread is refused before any call", async () => {
  const { call, calls } = fakeCall("gmail-unread-mailbox");
  assert.equal(await code(gmail.send!(call, { text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", attachment: "f.pdf", mode: "send" })), "unsupported");
  // A reply is only ever a draft: Google asks a confirmation Pi cannot show to send it, and quotes the answered message.
  for (const reply of [{ conversationId: "t1" }, { replyTo: "m3" }, { conversationId: "t1", replyTo: "m3" }]) {
    assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", mode: "send", ...reply })), "unsupported", JSON.stringify(reply));
  }
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", mode: "draft", replyTo: "m3" })), "invalid_request", "a reply names its thread");
  assert.equal(await code(gmail.send!(call, { to: ["a@example.com"], text: "x", mode: "draft", conversationId: "t1" })), "invalid_request", "an unknown thread is found first");
  assert.equal(calls.length, 0);
});

test("a reply in a thread found before is a draft answering its newest message, or a named message of it", async () => {
  const { call, calls } = fakeCall("gmail-replies");
  await gmail.listConversations!(call, { limit: 20 });
  calls.length = 0;
  const receipt = await gmail.send!(call, { conversationId: "t1", to: ["ada@example.com"], subject: "Re: Release", text: "Thanks.", mode: "draft" });
  assert.equal(receipt.status, "draft");
  assert.equal(receipt.id, "draft-1");
  assert.equal(receipt.viewUrl, "https://mail.google.com/d");
  assert.match(receipt.note!, /answered message quoted.*Nothing was sent/);
  await gmail.send!(call, { conversationId: "t1", replyTo: "m1", to: ["ada@example.com"], text: "Earlier.", mode: "draft" });
  assert.deepEqual(calls, [
    ["get_message", { messageId: "m3", messageFormat: "METADATA_ONLY" }],
    ["create_draft", { to: ["ada@example.com"], subject: "Re: Release", body: "Thanks.", replyToMessageId: "m3" }],
    ["get_message", { messageId: "m1", messageFormat: "METADATA_ONLY" }],
    ["create_draft", { to: ["ada@example.com"], body: "Earlier.", replyToMessageId: "m1" }],
  ]);
  assert.equal(await code(gmail.send!(call, { conversationId: "t1", replyTo: "m4", to: ["a@example.com"], text: "x", mode: "draft" })), "invalid_request", "m4 is in another thread");
  assert.equal(calls.length, 4);
});

test("a reply whose answered message moved to another thread is refused before any draft", async () => {
  const moved = { ...MESSAGES, m3: { ...MESSAGES.m3, threadId: "t7" } };
  const { call, calls } = fakeCall("gmail-moved", THREADS, moved);
  await gmail.listConversations!(call, { limit: 20 });
  calls.length = 0;
  assert.equal(await code(gmail.send!(call, { conversationId: "t1", to: ["ada@example.com"], text: "x", mode: "draft" })), "invalid_request");
  assert.deepEqual(calls.map(([tool]) => tool), ["get_message"], "only metadata was read, no draft created");
  assert.equal(await code(gmail.send!(call, { conversationId: "t1", to: ["ada@example.com"], text: "x", mode: "draft" })), "invalid_request", "the thread is forgotten and must be found again");
  assert.equal(calls.length, 1);
});

test("a send Google holds for a confirmation Pi cannot show says to create a draft instead", async () => {
  const { MessagingError } = await import("../src/errors.ts");
  const fn = async () => {
    throw new MessagingError(
      "provider_error",
      'MCP HTTP request failed with status 400: {"error":{"code":-32021,"data":{"requiredCapabilities":{"elicitation":{"form":{}}}},"message":"Action could not be completed. This action requires user confirmation, which this client does not support."},"id":3,"jsonrpc":"2.0"}',
    );
  };
  const call: Call = Object.assign(fn, { server: "gmail" });
  const error = await gmail.send!(call, { to: ["ada@example.com"], text: "x", mode: "send" }).then(() => undefined, (e: MessagingError) => e);
  assert.equal(error?.code, "unsupported");
  assert.match(error!.message, /nothing was sent.*mode: draft/);
  const other = async () => {
    throw new MessagingError("provider_error", "quota exceeded");
  };
  const failed = await gmail.send!(Object.assign(other, { server: "gmail" }), { to: ["ada@example.com"], text: "x", mode: "send" }).then(() => undefined, (e: MessagingError) => e);
  assert.equal(failed?.code, "provider_error", "other failures keep the provider's own message");
  for (const text of [
    "upstream timeout (request id 7f3a-32021)",
    "This action requires user confirmation",
    '{"error":{"code":-32000,"message":"-32021"}}',
    "status 400: {broken",
    '{"error":{"code":-32021,"data":{"requiredCapabilities":{"elicitation":null}}}}',
    '{"error":{"code":-32021,"data":{"requiredCapabilities":{"elicitation":[]}}}}',
    '{"error":{"code":-32021,"data":{"requiredCapabilities":{"elicitation":{"url":{}}}}}}',
  ]) {
    assert.equal(isElicitationRefusal(text), false, text);
  }
});

test("threads omitted by Google's security/DLP filters are surfaced in notes for list and search", async () => {
  const omitted = {
    threads: [],
    omittedContent: {
      omittedReasonCounts: [
        { omittedCount: 4, reason: "DATA_PROTECTION_POLICY" },
        { omittedCount: 1, reason: "ENCRYPTED" },
        { omittedCount: 0, reason: "SPAM" },
      ],
    },
  };
  const { call } = fakeCall("gmail", omitted);
  const listed = await gmail.listConversations!(call, { query: "from:asana.com", limit: 10 });
  assert.deepEqual(listed.items, []);
  assert.ok(listed.notes?.some((n) => /omitted 5 matching threads.*4 DATA_PROTECTION_POLICY, 1 ENCRYPTED/.test(n)));

  const searched = await gmail.search!(call, { query: "from:asana.com", limit: 10 });
  assert.deepEqual(searched.items, []);
  assert.ok(searched.notes?.some((n) => /omitted 5 matching threads.*4 DATA_PROTECTION_POLICY, 1 ENCRYPTED/.test(n)));

  const singular = await gmail.listConversations!(
    fakeCall("gmail", { threads: [], omittedContent: { omittedReasonCounts: [{ omittedCount: 1, reason: "DATA_PROTECTION_POLICY" }] } }).call,
    { limit: 10 },
  );
  assert.ok(singular.notes?.some((n) => /omitted 1 matching thread /.test(n)));

  const ignored = await gmail.listConversations!(
    fakeCall("gmail", { threads: [], omittedContent: { omittedReasonCounts: [{ omittedCount: 0, reason: "SPAM" }] } }).call,
    { limit: 10 },
  );
  assert.equal(ignored.notes, undefined);

  // Malformed optional omittedReasonCounts never discards a usable page or its cursor.
  const mixed = await gmail.listConversations!(
    fakeCall("gmail", {
      ...THREADS,
      omittedContent: { omittedReasonCounts: [null, "bad", [], { omittedCount: 2, reason: "DATA_PROTECTION_POLICY" }] },
    }).call,
    { limit: 10 },
  );
  assert.equal(mixed.items.length, 2);
  assert.equal(mixed.nextCursor, "NEXT");
  assert.ok(mixed.notes?.some((n) => /omitted 2 matching threads.*2 DATA_PROTECTION_POLICY/.test(n)));

  const nonArray = await gmail.search!(
    fakeCall("gmail", { ...THREADS, omittedContent: { omittedReasonCounts: "invalid" } }).call,
    { query: "release", limit: 1 },
  );
  assert.equal(nonArray.items.length, 1);
  assert.equal(nonArray.nextCursor, "1:");
  assert.equal(nonArray.notes?.some((n) => /omitted/.test(n)), false);
});

test("markRead removes UNREAD on a thread or a verified message of that thread, and reports elicitation refusals", async () => {
  const { call, calls } = fakeCall();
  await gmail.markRead!(call, { conversationId: "t1" });
  assert.deepEqual(calls, [["unlabel_thread", { threadId: "t1", labelIds: ["UNREAD"] }]]);

  calls.length = 0;
  await gmail.markRead!(call, { conversationId: "t1", messageId: "m3" });
  assert.deepEqual(calls, [
    ["get_message", { messageId: "m3", messageFormat: "METADATA_ONLY" }],
    ["update_message_labels", { messageId: "m3", removeLabelIds: ["UNREAD"] }],
  ]);

  // Refuses a messageId belonging to another thread before touching labels.
  calls.length = 0;
  assert.equal(await code(gmail.markRead!(call, { conversationId: "t1", messageId: "m4" })), "invalid_request");
  assert.deepEqual(calls, [["get_message", { messageId: "m4", messageFormat: "METADATA_ONLY" }]]);

  // Restricted account refuses an unknown/out-of-scope messageId with zero get_message calls (no existence oracle).
  const restricted = fakeCall();
  const restrictedCall: Call = Object.assign(restricted.call, { restricted: true });
  await gmail.listConversations!(restrictedCall, { limit: 10 });
  restricted.calls.length = 0;
  assert.equal(await code(gmail.markRead!(restrictedCall, { conversationId: "t1", messageId: "m4" })), "invalid_request");
  assert.equal(restricted.calls.length, 0, "no metadata lookup for out-of-scope messageId under readFrom");
  await gmail.markRead!(restrictedCall, { conversationId: "t1", messageId: "m3" });
  assert.deepEqual(restricted.calls.map(([t]) => t), ["get_message", "update_message_labels"]);

  // Refuses blank conversationId or messageId.
  assert.equal(await code(gmail.markRead!(call, { conversationId: "   " })), "invalid_request");
  assert.equal(await code(gmail.markRead!(call, { conversationId: "t1", messageId: "  " })), "invalid_request");

  // Translates Google elicitation refusal (-32021) to unsupported.
  const { MessagingError } = await import("../src/errors.ts");
  const refused: Call = Object.assign(
    async () => {
      throw new MessagingError(
        "provider_error",
        'MCP HTTP request failed: {"error":{"code":-32021,"data":{"requiredCapabilities":{"elicitation":{"form":{}}}}}}',
      );
    },
    { server: "gmail" },
  );
  assert.equal(await code(gmail.markRead!(refused, { conversationId: "t1" })), "unsupported");
});
