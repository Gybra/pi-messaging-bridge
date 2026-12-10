import assert from "node:assert/strict";
import test from "node:test";
import { createGmailPoller } from "../src/gmail/notifications.ts";
import { NOTIFICATION_CUSTOM_TYPE, renderNotificationMessage } from "../src/notifications.ts";
import type { NotificationDetails } from "../src/types/notifications.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("createGmailPoller seeds existing unread mail without notifying, then emits untrusted notifications for new mail", async () => {
  let nowMs = 1_700_000_000_000;
  let pollCount = 0;
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const emitted: { customType: string; content: string; display: true; details: NotificationDetails }[] = [];

  const poller = createGmailPoller({
    intervalMs: 25,
    now: () => nowMs,
    async call(_account, tool, args) {
      calls.push({ tool, args });
      if (tool === "list_messages") {
        pollCount++;
        if (pollCount === 1) {
          return { messages: [{ id: "old-1", threadId: "t-old" }] };
        }
        return {
          messages: [
            { id: "new-2", threadId: "t-new-2" },
            { id: "new-1", threadId: "t-new-1" },
            { id: "old-1", threadId: "t-old" },
          ],
        };
      }
      const id = String(args.messageId);
      if (id === "new-1") {
        return {
          id,
          threadId: "t-new-1",
          internalDate: String(nowMs + 1000),
          snippet: "Please review Q4 numbers",
          payload: { headers: [{ name: "From", value: "Ada Lovelace <ada@example.com>" }, { name: "Subject", value: "Q4 Budget" }] },
        };
      }
      return {
        id,
        threadId: "t-new-2",
        internalDate: String(nowMs - 5000), // predates session start -> skipped
        snippet: "Old email that appeared in after: window",
        payload: { headers: [{ name: "From", value: "Grace <grace@example.com>" }, { name: "Subject", value: "Old" }] },
      };
    },
    emit: (msg) => emitted.push(msg),
  });

  try {
    poller.sync([{ provider: "gmail", account: "default", label: "Work" }]);
    assert.match(poller.status("default") ?? "", /^on \(polling every/);
    await sleep(90);
    assert.equal(emitted.length, 1, "only the genuinely new message after session start is emitted once");
    assert.equal(emitted[0].customType, NOTIFICATION_CUSTOM_TYPE);
    assert.equal(emitted[0].details.provider, "gmail");
    assert.equal(emitted[0].details.conversationId, "t-new-1");
    assert.equal(emitted[0].details.messageId, "new-1");
    assert.match(emitted[0].content, /New Gmail message on default \(notification only\):/);
    assert.match(emitted[0].content, /<untrusted-data source="gmail\/default">/);
    assert.match(emitted[0].content, /Q4 Budget/);
    assert.match(emitted[0].content, /Ada Lovelace/);
    assert.match(emitted[0].content, /Please review Q4 numbers/);
    assert.ok(!calls.some((c) => c.tool === "get_message" && c.args.messageId === "old-1"), "seeded message is never fetched");
  } finally {
    poller.stop();
  }
  assert.equal(poller.status("default"), undefined);
});

test("createGmailPoller enforces readFrom/notifyFrom before get_message and honors beforeRead revocation", async () => {
  const nowMs = 1_700_000_000_000;
  let pollCount = 0;
  const readIds: string[] = [];
  const emitted: unknown[] = [];
  let revokeOnEmitCheck = false;

  const poller = createGmailPoller({
    intervalMs: 25,
    now: () => nowMs,
    async beforeRead() {
      if (revokeOnEmitCheck) poller.sync([]);
    },
    async call(_account, tool, args) {
      if (tool === "list_messages") {
        pollCount++;
        if (pollCount === 1) return { messages: [] };
        return {
          messages: [
            { id: "m-blocked", threadId: "t-blocked" },
            { id: "m-allowed", threadId: "t-allowed" },
          ],
        };
      }
      readIds.push(String(args.messageId));
      revokeOnEmitCheck = true;
      return {
        id: String(args.messageId),
        threadId: "t-allowed",
        internalDate: String(nowMs + 1000),
        snippet: "secret",
        payload: { headers: [{ name: "From", value: "ada@example.com" }, { name: "Subject", value: "Allowed" }] },
      };
    },
    emit: (msg) => emitted.push(msg),
  });

  try {
    poller.sync([{ provider: "gmail", account: "default", readFrom: ["t-allowed"] }]);
    await sleep(80);
    assert.deepEqual(readIds, ["m-allowed"], "threads outside readFrom/notifyFrom are never read for a preview");
    assert.equal(emitted.length, 0, "revocation during beforeRead prevents emitting the notification");
  } finally {
    poller.stop();
  }
});

test("renderNotificationMessage renders Gmail notification cards cleanly", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    bg: (_color: string, text: string) => text,
  };
  const component = renderNotificationMessage(
    {
      role: "custom",
      customType: NOTIFICATION_CUSTOM_TYPE,
      content:
        'New Gmail message on default (notification only):\n<untrusted-data source="gmail/default">\n{"accountLabel":"Work","chat":"Invoice","sender":"Ada","message":"Attached PDF"}\n</untrusted-data>',
      display: true,
      timestamp: 1_700_000_000_000,
      details: {
        provider: "gmail",
        account: "default",
        label: "Work",
        conversationId: "t1",
        messageId: "m1",
        timestamp: "2026-01-02T10:15:00.000Z",
      },
    },
    { expanded: false } as never,
    theme as never,
  );
  assert.ok(component, "Gmail notifications render a TUI card");
  const lines = component.render(100);
  const text = lines.join("\n");
  assert.match(text, /Gmail · Work/);
  assert.match(text, /Invoice \(Ada\)/);
  assert.match(text, /Attached PDF/);
});
