import assert from "node:assert/strict";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { policyBlock } from "../src/policy.ts";
import { asana } from "../src/providers/asana/index.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { forgetSlackWorkspace, knownChannel, slack } from "../src/providers/slack/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import type { Call } from "../src/types/provider.ts";

function fakeCall(handler: (tool: string, args: Record<string, unknown>) => Promise<unknown>, server = "slack-work"): Call {
  const fn = ((tool: string, args: Record<string, unknown>) => handler(tool, args)) as Call;
  Object.defineProperty(fn, "server", { value: server });
  return fn;
}

test("slack.listConversations maps channels, private channels, groups and DMs with user names", async () => {
  forgetSlackWorkspace("slack-work");
  const call = fakeCall(async (tool) => {
    if (tool === "conversations.list") {
      return {
        ok: true,
        channels: [
          { id: "C01GEN", name: "general", is_channel: true, is_private: false, num_members: 12 },
          { id: "G01PRIV", name: "secret", is_group: true, is_private: true },
          { id: "D01ALICE", is_im: true, user: "U02ALICE" },
          { id: "G02MPIM", name: "mpdm-alice--bob-1", is_mpim: true },
        ],
        response_metadata: { next_cursor: "next-page-1" },
      };
    }
    if (tool === "users.list") {
      return {
        ok: true,
        members: [
          { id: "U02ALICE", name: "alice", real_name: "Alice Rossi", profile: { display_name: "Alice", email: "alice@example.com" } },
        ],
      };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const page = await slack.listConversations!(call, { limit: 20 });
  assert.equal(page.source, "live");
  assert.equal(page.nextCursor, "next-page-1");
  assert.equal(page.items.length, 4);
  assert.deepEqual(
    page.items.map((c) => [c.id, c.kind, c.name]),
    [
      ["C01GEN", "channel", "#general"],
      ["G01PRIV", "channel", "#secret"],
      ["D01ALICE", "direct", "Alice Rossi"],
      ["G02MPIM", "group", "mpdm-alice--bob-1"],
    ],
  );
  assert.equal(knownChannel("slack-work", "C01GEN")?.name, "#general");
  assert.equal(knownChannel("slack-work", "D01ALICE")?.name, "Alice Rossi");
});

test("slack.getMessages reads history and thread replies with ISO timestamps and attachments", async () => {
  forgetSlackWorkspace("slack-work");
  const seen: { tool: string; args: Record<string, unknown> }[] = [];
  const call = fakeCall(async (tool, args) => {
    seen.push({ tool, args });
    if (tool === "auth.test") return { ok: true, user_id: "U01ME" };
    if (tool === "users.list") {
      return {
        ok: true,
        members: [
          { id: "U01ME", name: "me", real_name: "Me User" },
          { id: "U02ALICE", name: "alice", real_name: "Alice Rossi" },
        ],
      };
    }
    if (tool === "conversations.history") {
      return {
        ok: true,
        messages: [
          {
            ts: "1700000100.000200",
            thread_ts: "1700000000.000100",
            user: "U02ALICE",
            text: "See attached",
            files: [{ id: "F01DOC", name: "spec.pdf", mimetype: "application/pdf", size: 1024 }],
          },
          { ts: "1700000000.000100", user: "U01ME", text: "Hello team" },
        ],
        response_metadata: { next_cursor: "hist-2" },
      };
    }
    if (tool === "conversations.replies") {
      return {
        ok: true,
        messages: [
          { ts: "1700000000.000100", thread_ts: "1700000000.000100", user: "U01ME", text: "Root" },
          { ts: "1700000100.000200", thread_ts: "1700000000.000100", user: "U02ALICE", text: "Reply" },
        ],
      };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const hist = await slack.getMessages!(call, { conversationId: "C01GEN", limit: 20 });
  assert.equal(hist.items.length, 2);
  assert.equal(hist.items[0]?.id, "1700000100.000200");
  assert.equal(hist.items[0]?.threadId, "1700000000.000100");
  assert.equal(hist.items[0]?.outgoing, false);
  assert.equal(hist.items[0]?.from.name, "Alice Rossi");
  assert.equal(hist.items[0]?.attachments[0]?.id, "F01DOC");
  assert.equal(hist.items[1]?.outgoing, true);
  assert.equal(hist.nextCursor, "hist-2");

  const thread = await slack.getMessages!(call, { conversationId: "C01GEN", threadId: "1700000000.000100", limit: 20 });
  assert.equal(thread.items.length, 2);
  assert.ok(seen.some((s) => s.tool === "conversations.replies" && s.args.ts === "1700000000.000100"));
});

test("slack.search queries search.messages and filters by conversationId and time", async () => {
  const call = fakeCall(async (tool, args) => {
    if (tool === "auth.test") return { ok: true, user_id: "U01ME" };
    if (tool === "search.messages") {
      assert.match(String(args.query), /deploy/);
      return {
        ok: true,
        messages: {
          matches: [
            { ts: "1700000100.000000", channel: { id: "C01GEN", name: "general" }, user: "U02ALICE", username: "alice", text: "deploy done" },
            { ts: "1700000200.000000", channel: { id: "C02OPS", name: "ops" }, user: "U01ME", username: "me", text: "deploy ops" },
          ],
          paging: { page: 1, pages: 2 },
        },
      };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const page = await slack.search!(call, { query: "deploy", conversationId: "C01GEN", limit: 10 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.conversationId, "C01GEN");
  assert.equal(page.nextCursor, "2");
});

test("slack.search shifts after/before modifiers by one day so boundary-day messages are not dropped", async () => {
  let capturedQuery = "";
  const call = fakeCall(async (tool, args) => {
    if (tool === "auth.test") return { ok: true, user_id: "U01ME" };
    if (tool === "search.messages") {
      capturedQuery = String(args.query);
      const boundaryTs = String(Date.parse("2026-05-10T10:00:00Z") / 1000);
      const beforeStartTs = String(Date.parse("2026-05-10T07:00:00Z") / 1000);
      return {
        ok: true,
        messages: {
          matches: [
            { ts: boundaryTs, channel: { id: "C01GEN" }, user: "U02ALICE", text: "on boundary day" },
            { ts: beforeStartTs, channel: { id: "C01GEN" }, user: "U02ALICE", text: "too early" },
          ],
          paging: { page: 1, pages: 1 },
        },
      };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const page = await slack.search!(call, {
    query: "release",
    after: "2026-05-10T08:00:00Z",
    before: "2026-05-10T18:00:00Z",
    limit: 10,
  });
  assert.match(capturedQuery, /after:2026-05-09/);
  assert.match(capturedQuery, /before:2026-05-11/);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.text, "on boundary day");
});

test("slack.send maps a cached reply ts to its parent thread_ts", async () => {
  forgetSlackWorkspace("slack-thread");
  const sent: Record<string, unknown>[] = [];
  const call = fakeCall(async (tool, args) => {
    if (tool === "auth.test") return { ok: true, user_id: "U01ME" };
    if (tool === "users.list") return { ok: true, members: [] };
    if (tool === "conversations.replies") {
      return {
        ok: true,
        messages: [
          { ts: "1700000000.000100", thread_ts: "1700000000.000100", user: "U01ME", text: "Parent" },
          { ts: "1700000200.000300", thread_ts: "1700000000.000100", user: "U02ALICE", text: "Reply" },
        ],
      };
    }
    if (tool === "chat.postMessage") {
      sent.push(args);
      return { ok: true, ts: "1700000400.000100" };
    }
    throw new Error(`unexpected ${tool}`);
  }, "slack-thread");

  await slack.getMessages!(call, { conversationId: "C01GEN", threadId: "1700000000.000100", limit: 20 });
  await slack.send!(call, { conversationId: "C01GEN", text: "Follow-up", replyTo: "1700000200.000300", mode: "send" });
  assert.deepEqual(sent[0], { channel: "C01GEN", text: "Follow-up", thread_ts: "1700000000.000100" });
});

test("slack.send sends plain text with optional thread_ts and rejects drafts or attachments", async () => {
  const sent: Record<string, unknown>[] = [];
  const call = fakeCall(async (tool, args) => {
    if (tool === "chat.postMessage") {
      sent.push(args);
      return { ok: true, channel: args.channel, ts: "1700000300.000100" };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const receipt = await slack.send!(call, { conversationId: "C01GEN", text: "Hello", replyTo: "1700000000.000100", mode: "send" });
  assert.equal(receipt.status, "sent");
  assert.equal(receipt.id, "1700000300.000100");
  assert.deepEqual(sent[0], { channel: "C01GEN", text: "Hello", thread_ts: "1700000000.000100" });

  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", mode: "draft" }),
    (err: unknown) => err instanceof MessagingError && err.code === "unsupported",
  );
  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", attachment: "/tmp/a.txt", mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "unsupported",
  );
  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", attachments: ["a.txt"], mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "unsupported",
  );
});

test("slack.send schedules messages with sendAt via chat.scheduleMessage and validates timestamps", async () => {
  const scheduled: Record<string, unknown>[] = [];
  const call = fakeCall(async (tool, args) => {
    if (tool === "chat.scheduleMessage") {
      scheduled.push(args);
      return { ok: true, channel: args.channel, scheduled_message_id: "Q01SCHED", post_at: args.post_at };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const futureMs = Date.now() + 3600 * 1000;
  const futureIso = new Date(futureMs).toISOString();
  const expectedPostAt = Math.floor(futureMs / 1000);
  const receipt = await slack.send!(call, {
    conversationId: "C01GEN",
    text: "Standup reminder",
    replyTo: "1700000000.000100",
    sendAt: futureIso,
    mode: "send",
  });
  assert.equal(receipt.status, "scheduled");
  assert.equal(receipt.id, "Q01SCHED");
  assert.equal(receipt.scheduledFor, new Date(expectedPostAt * 1000).toISOString());
  assert.deepEqual(scheduled[0], {
    channel: "C01GEN",
    text: "Standup reminder",
    thread_ts: "1700000000.000100",
    post_at: expectedPostAt,
  });

  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", sendAt: "2026-12-20T09:00:00", mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /timezone/i.test(err.message),
  );
  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", sendAt: new Date(Date.now() - 60_000).toISOString(), mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /future/i.test(err.message),
  );
  await assert.rejects(
    slack.send!(call, { conversationId: "C01GEN", text: "Hi", sendAt: new Date(Date.now() + 121 * 86400 * 1000).toISOString(), mode: "send" }),
    (err: unknown) => err instanceof MessagingError && err.code === "invalid_request" && /120 days/i.test(err.message),
  );

  const neverCall = fakeCall(async (tool) => {
    throw new Error(`unexpected ${tool}`);
  });
  for (const provider of [whatsapp, gmail, asana]) {
    await assert.rejects(
      provider.send!(neverCall, { conversationId: "123", to: ["a@example.com"], text: "Later", sendAt: futureIso, mode: "send" }),
      (err: unknown) => err instanceof MessagingError && err.code === "unsupported",
    );
  }
});

test("slack.listScheduledMessages and cancelScheduledMessage map API payloads and policy gates them", async () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const call = fakeCall(async (tool, args) => {
    calls.push({ tool, args });
    if (tool === "chat.scheduledMessages.list") {
      return {
        ok: true,
        scheduled_messages: [
          { id: "Q0CS6AARBT3", channel_id: "C01GEN", post_at: 1_800_000_000, date_created: 1_799_990_000, text: "Tomorrow 09:00" },
        ],
        response_metadata: { next_cursor: "cursor-2" },
      };
    }
    if (tool === "chat.deleteScheduledMessage") {
      return { ok: true };
    }
    throw new Error(`unexpected ${tool}`);
  });

  const page = await slack.listScheduledMessages!(call, { conversationId: "C01GEN", limit: 20 });
  assert.equal(page.source, "live");
  assert.equal(page.nextCursor, "cursor-2");
  assert.deepEqual(page.items, [
    {
      id: "Q0CS6AARBT3",
      conversationId: "C01GEN",
      text: "Tomorrow 09:00",
      scheduledFor: "2027-01-15T08:00:00.000Z",
      dateCreated: "2027-01-15T05:13:20.000Z",
    },
  ]);

  await slack.cancelScheduledMessage!(call, { conversationId: "C01GEN", scheduledMessageId: "Q0CS6AARBT3" });
  assert.deepEqual(calls[1], {
    tool: "chat.deleteScheduledMessage",
    args: { channel: "C01GEN", scheduled_message_id: "Q0CS6AARBT3" },
  });

  const target = (permissions: ("read" | "send")[], readFrom?: string[]) => ({
    provider: slack,
    account: "work",
    server: "slack-work",
    settings: { permissions, ...(readFrom ? { readFrom } : {}) },
  });
  assert.equal(policyBlock({ ...target(["read"], ["C01GEN"]), tool: "chat.scheduledMessages.list" }, { channel: "C01GEN" }, false), undefined);
  assert.match(policyBlock({ ...target(["read"], ["C01GEN"]), tool: "chat.scheduledMessages.list" }, { channel: "C99OTHER" }, false) ?? "", /selected conversations/);
  assert.match(policyBlock({ ...target(["read"]), tool: "chat.deleteScheduledMessage" }, { channel: "C01GEN", scheduled_message_id: "Q0CS6AARBT3" }, true) ?? "", /Sending is not enabled/);
  assert.equal(policyBlock({ ...target(["send"]), tool: "chat.deleteScheduledMessage" }, { channel: "C01GEN", scheduled_message_id: "Q0CS6AARBT3" }, true), undefined);
});

test("slack.markRead marks given messageId or latest message ts", async () => {
  const marked: Record<string, unknown>[] = [];
  const call = fakeCall(async (tool, args) => {
    if (tool === "conversations.history") return { ok: true, messages: [{ ts: "1700000999.000100" }] };
    if (tool === "conversations.mark") {
      marked.push(args);
      return { ok: true };
    }
    throw new Error(`unexpected ${tool}`);
  });

  await slack.markRead!(call, { conversationId: "C01GEN", messageId: "1700000100.000200" });
  await slack.markRead!(call, { conversationId: "C01GEN" });
  assert.deepEqual(marked, [
    { channel: "C01GEN", ts: "1700000100.000200" },
    { channel: "C01GEN", ts: "1700000999.000100" },
  ]);
});
