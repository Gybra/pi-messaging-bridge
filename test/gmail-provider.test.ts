import assert from "node:assert/strict";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { gmailWriteProblem } from "../src/review.ts";
import type { Call } from "../src/types/provider.ts";

const b64u = (text: string) => Buffer.from(text, "utf8").toString("base64url");

function fakeMessage(
  id: string,
  threadId: string,
  opts: { from?: string; to?: string; subject?: string; date?: string; text?: string; messageIdHeader?: string; references?: string; labels?: string[] } = {},
) {
  return {
    id,
    threadId,
    labelIds: opts.labels ?? ["INBOX"],
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: opts.from ?? "Ada <ada@example.com>" },
        { name: "To", value: opts.to ?? "bob@example.com" },
        ...(opts.subject !== undefined ? [{ name: "Subject", value: opts.subject }] : []),
        { name: "Date", value: opts.date ?? "Fri, 10 Jan 2025 10:00:00 +0000" },
        ...(opts.messageIdHeader ? [{ name: "Message-ID", value: opts.messageIdHeader }] : []),
        ...(opts.references ? [{ name: "References", value: opts.references }] : []),
      ],
      body: { data: b64u(opts.text ?? `Body of ${id}`) },
    },
  };
}

function recorder(handler: (tool: string, args: Record<string, unknown>) => unknown) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const call: Call = Object.assign(
    async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return handler(tool, args);
    },
    { server: "gmail" },
  );
  return { call, calls };
}

test("listConversations queries list_threads and hydrates metadata via get_thread", async () => {
  const { call, calls } = recorder((tool, args) => {
    if (tool === "list_threads") return { threads: [{ id: "t1" }], nextPageToken: "next-1" };
    if (tool === "get_thread" && args.threadId === "t1") {
      return {
        id: "t1",
        messages: [
          fakeMessage("m1", "t1", { subject: "Launch plan", from: "Ada <ada@example.com>" }),
          fakeMessage("m2", "t1", { subject: "Re: Launch plan", from: "Bob <bob@example.com>" }),
        ],
      };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const page = await gmail.listConversations!(call, { query: "from:ada", unreadOnly: true, limit: 10 });
  assert.equal(calls[0].tool, "list_threads");
  assert.equal(calls[0].args.q, "from:ada is:unread");
  assert.equal(page.nextCursor, "next-1");
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, "t1");
  assert.equal(page.items[0].name, "Launch plan");
  assert.deepEqual(page.items[0].extra, { messageCount: 2, participants: ["Ada <ada@example.com>", "Bob <bob@example.com>"] });
});

test("getMessages reads a full thread directly (more than 5 messages) sorted newest first and paginated", async () => {
  const msgs = Array.from({ length: 7 }, (_, i) =>
    fakeMessage(`m${i + 1}`, "t99", {
      date: `Fri, 10 Jan 2025 10:0${i}:00 +0000`,
      text: `Message ${i + 1}`,
    }),
  );
  const { call } = recorder((tool, args) => {
    assert.equal(tool, "get_thread");
    assert.equal(args.threadId, "t99");
    assert.equal(args.format, "full");
    return { id: "t99", messages: msgs };
  });

  const page1 = await gmail.getMessages!(call, { conversationId: "t99", limit: 3 });
  assert.deepEqual(page1.items.map((m) => m.id), ["m7", "m6", "m5"]);
  assert.equal(page1.nextCursor, "1");

  const page2 = await gmail.getMessages!(call, { conversationId: "t99", limit: 3, cursor: "1" });
  assert.deepEqual(page2.items.map((m) => m.id), ["m4", "m3", "m2"]);
  assert.equal(page2.nextCursor, "2");

  await assert.rejects(() => gmail.getMessages!(call, { conversationId: "t99", threadId: "sub", limit: 10 }), MessagingError);
});

test("search uses list_messages + get_message and supports time and conversation filters", async () => {
  const { call, calls } = recorder((tool, args) => {
    if (tool === "list_messages") {
      return {
        messages: [
          { id: "m1", threadId: "t1" },
          { id: "m2", threadId: "t2" },
        ],
        nextPageToken: "tok2",
      };
    }
    if (tool === "get_message" && args.messageId === "m1") {
      return fakeMessage("m1", "t1", { date: "Fri, 10 Jan 2025 12:00:00 +0000", text: "Invoice attached" });
    }
    throw new Error(`unexpected ${tool} ${JSON.stringify(args)}`);
  });

  const page = await gmail.search!(call, { query: "invoice", conversationId: "t1", after: "2025-01-10T11:00:00Z", limit: 10 });
  assert.equal(calls[0].tool, "list_messages");
  assert.match(String(calls[0].args.q), /^invoice after:\d+$/);
  assert.deepEqual(page.items.map((m) => m.id), ["m1"]);
  assert.equal(page.nextCursor, "tok2");
});

test("send supports new emails, direct replies in threads, and draft replies with threading headers", async () => {
  const { call, calls } = recorder((tool, args) => {
    if (tool === "get_thread") {
      return {
        id: "1a25b4aef756dcf2",
        messages: [
          fakeMessage("1a25b4aef756dcf0", "1a25b4aef756dcf2", {
            subject: "Budget",
            messageIdHeader: "<m0@example.com>",
          }),
          fakeMessage("1a25b4aef756dcf1", "1a25b4aef756dcf2", {
            subject: "Re: Budget",
            messageIdHeader: "<m1@example.com>",
            references: "<m0@example.com>",
          }),
        ],
      };
    }
    if (tool === "get_message") {
      return fakeMessage(String(args.messageId), args.messageId === "deadbeef12345678" ? "otherthread12345" : "1a25b4aef756dcf2", {
        subject: "Budget",
        messageIdHeader: "<m0@example.com>",
      });
    }
    if (tool === "send_message") return { id: "sent-1" };
    if (tool === "create_draft") return { id: "draft-1" };
    throw new Error(`unexpected ${tool}`);
  });

  // 1. Direct reply send in a thread (default newest message)
  const replySent = await gmail.send!(call, {
    conversationId: "1a25b4aef756dcf2",
    to: ["ada@example.com"],
    text: "Looks good!",
    mode: "send",
  });
  assert.deepEqual(replySent, { status: "sent", id: "sent-1" });
  const sendCall = calls.find((c) => c.tool === "send_message")!;
  assert.equal(sendCall.args.threadId, "1a25b4aef756dcf2");
  assert.equal(sendCall.args.replyToMessageId, "1a25b4aef756dcf1");
  assert.equal(sendCall.args.inReplyTo, "<m1@example.com>");
  assert.equal(sendCall.args.references, "<m0@example.com> <m1@example.com>");
  assert.equal(sendCall.args.subject, "Re: Budget");

  // 2. Draft reply targeting a specific message
  const replyDraft = await gmail.send!(call, {
    conversationId: "1a25b4aef756dcf2",
    replyTo: "1a25b4aef756dcf0",
    to: ["ada@example.com"],
    text: "Draft reply",
    mode: "draft",
  });
  assert.deepEqual(replyDraft, { status: "draft", id: "draft-1" });
  const draftCall = calls.find((c) => c.tool === "create_draft")!;
  assert.equal(draftCall.args.subject, "Re: Budget");
  assert.equal(draftCall.args.inReplyTo, "<m0@example.com>");

  // 3. Mismatched replyTo thread is rejected
  await assert.rejects(
    () => gmail.send!(call, { conversationId: "1a25b4aef756dcf2", replyTo: "deadbeef12345678", to: ["ada@example.com"], text: "No", mode: "send" }),
    /does not belong to this Gmail thread/,
  );

  // 4. Single and multiple attachments are forwarded to send_message / create_draft
  await gmail.send!(call, { to: ["ada@example.com"], text: "One file", attachment: "a.pdf", mode: "send" });
  assert.deepEqual(calls.at(-1), {
    tool: "send_message",
    args: { to: ["ada@example.com"], cc: undefined, bcc: undefined, subject: undefined, body: "One file", attachments: ["a.pdf"] },
  });

  await gmail.send!(call, { to: ["ada@example.com"], text: "Two files", attachments: ["a.pdf", "b.txt"], mode: "draft" });
  assert.deepEqual(calls.at(-1), {
    tool: "create_draft",
    args: { to: ["ada@example.com"], cc: undefined, bcc: undefined, subject: undefined, body: "Two files", attachments: ["a.pdf", "b.txt"] },
  });

  await assert.rejects(
    () => gmail.send!(call, { to: ["ada@example.com"], text: "Both", attachment: "a.pdf", attachments: ["b.txt"], mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
  );

  await assert.rejects(
    () => gmail.send!(call, { to: ["ada@example.com"], text: "Empty", attachments: [], mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "invalid_request",
  );
});

test("send trims long References headers in long threads so review accepts them", async () => {
  const longRefs = Array.from({ length: 50 }, (_, i) => `<msg-${String(i).padStart(2, "0")}-abcdef0123456789abcdef0123456789@example.com>`).join(" ");
  assert.ok(longRefs.length > 2500);
  const { call, calls } = recorder((tool) => {
    if (tool === "get_thread") {
      return {
        id: "1a25b4aef756dcf2",
        messages: [
          fakeMessage("1a25b4aef756dcf9", "1a25b4aef756dcf2", {
            subject: "Long thread",
            messageIdHeader: "<msg-45-latest@example.com>",
            references: longRefs,
          }),
        ],
      };
    }
    return { id: "sent-long" };
  });

  const receipt = await gmail.send!(call, {
    conversationId: "1a25b4aef756dcf2",
    to: ["ada@example.com"],
    text: "Reply in long thread",
    mode: "send",
  });
  assert.deepEqual(receipt, { status: "sent", id: "sent-long" });
  const sendArgs = calls.find((c) => c.tool === "send_message")!.args;
  const refs = String(sendArgs.references ?? "");
  assert.ok(refs.length <= 1800, `trimmed References must stay <= 1800 chars (got ${refs.length})`);
  assert.ok(refs.startsWith("<msg-00-"), "keeps the root Message-ID");
  assert.ok(refs.endsWith("<msg-45-latest@example.com>"), "keeps the latest Message-ID");
  assert.equal(gmailWriteProblem("send_message", sendArgs), undefined);
});

test("markRead modifies thread or verified message labels", async () => {
  const { call, calls } = recorder((tool, args) => {
    if (tool === "get_message") {
      return { id: args.messageId, threadId: args.messageId === "m-ok" ? "t1" : "t-other" };
    }
    return {};
  });

  await gmail.markRead!(call, { conversationId: "t1" });
  assert.deepEqual(calls[0], { tool: "modify_thread_labels", args: { threadId: "t1", removeLabelIds: ["UNREAD"] } });

  await gmail.markRead!(call, { conversationId: "t1", messageId: "m-ok" });
  assert.equal(calls[1].tool, "get_message");
  assert.deepEqual(calls[2], { tool: "modify_message_labels", args: { messageId: "m-ok", removeLabelIds: ["UNREAD"] } });

  await assert.rejects(() => gmail.markRead!(call, { conversationId: "t1", messageId: "m-wrong" }), /does not belong/);
});

test("downloadAttachment verifies thread membership, resolves stable partId even when Gmail rotates attachmentId, and calls download_attachment", async () => {
  let getCount = 0;
  const { call, calls } = recorder((tool, args) => {
    if (tool === "get_message") {
      getCount++;
      if (args.messageId === "m-other-thread") return { id: "m-other-thread", threadId: "t-other", payload: {} };
      if (args.messageId === "m-multi") {
        return {
          id: "m-multi",
          threadId: "t1",
          payload: {
            mimeType: "multipart/mixed",
            parts: [
              { partId: "1", filename: "a.pdf", mimeType: "application/pdf", body: { attachmentId: `att-1-v${getCount}`, size: 100 } },
              { partId: "2", filename: "b.png", mimeType: "image/png", body: { attachmentId: `att-2-v${getCount}`, size: 200 } },
            ],
          },
        };
      }
      return {
        id: "m-one",
        threadId: "t1",
        payload: {
          mimeType: "multipart/mixed",
          parts: [{ partId: "1", filename: "report.pdf", mimeType: "application/pdf", body: { attachmentId: "att-only", size: 42 } }],
        },
      };
    }
    return { path: "/tmp/downloads/att-only-report.pdf", name: args.filename, mime: args.mime, size: 42 };
  });

  // Single attachment works without passing attachmentId
  const single = await gmail.downloadAttachment!(call, { conversationId: "t1", messageId: "m-one" });
  assert.deepEqual(single, { path: "/tmp/downloads/att-only-report.pdf", name: "report.pdf", mime: "application/pdf", size: 42 });
  assert.deepEqual(calls[1], {
    tool: "download_attachment",
    args: { threadId: "t1", messageId: "m-one", attachmentId: "att-only", filename: "report.pdf", mime: "application/pdf" },
  });

  // Multiple attachments require attachmentId; stable partId ("2") resolves to the fresh rotated attachmentId
  await assert.rejects(() => gmail.downloadAttachment!(call, { conversationId: "t1", messageId: "m-multi" }), /multiple attachments/);
  const second = await gmail.downloadAttachment!(call, { conversationId: "t1", messageId: "m-multi", attachmentId: "2" });
  assert.equal(second.name, "b.png");
  assert.equal(calls.at(-1)!.args.attachmentId, `att-2-v${getCount}`, "uses fresh attachmentId from get_message");

  // Unknown attachmentId rejected
  await assert.rejects(() => gmail.downloadAttachment!(call, { conversationId: "t1", messageId: "m-multi", attachmentId: "att-missing" }), /not found/);

  // Message from a different thread is rejected before download_attachment runs
  await assert.rejects(() => gmail.downloadAttachment!(call, { conversationId: "t1", messageId: "m-other-thread" }), /does not belong/);
});
