import assert from "node:assert/strict";
import test from "node:test";
import { NOTIFICATION_CUSTOM_TYPE, renderNotificationMessage } from "../src/notifications.ts";
import { createSlackSocketNotifier } from "../src/slack/notifications.ts";
import type { NotificationDetails } from "../src/types/notifications.ts";
import type { SlackFetch, SlackWebSocket } from "../src/types/slack.ts";

class FakeSocket implements SlackWebSocket {
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(ev?: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fire("close");
  }
  addEventListener(type: "open" | "close" | "error" | "message", listener: (ev?: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  fire(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 15));

test("createSlackSocketNotifier connects via apps.connections.open, acks envelopes, filters and emits", async () => {
  const sockets: FakeSocket[] = [];
  const emitted: { customType: string; content: string; details: NotificationDetails }[] = [];
  const fakeFetch: SlackFetch = async (url, init) => {
    assert.equal(url, "https://slack.com/api/apps.connections.open");
    assert.equal((init?.headers as Record<string, string>)?.Authorization, "Bearer xapp-1-test-token");
    return new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=abc" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const notifier = createSlackSocketNotifier({
    getAppToken: async () => "xapp-1-test-token",
    getIdentity: async () => ({ teamId: "T01ACME", userId: "U01ME" }),
    resolveChannel: async (_acc, id) => (id === "C01GEN" ? "#general" : undefined),
    resolveUser: async (_acc, id) => (id === "U02ALICE" ? "Alice Rossi" : undefined),
    emit: (msg) => emitted.push({ customType: msg.customType, content: msg.content, details: msg.details }),
    fetch: fakeFetch,
    createWebSocket: () => {
      const ws = new FakeSocket();
      sockets.push(ws);
      queueMicrotask(() => ws.fire("open"));
      return ws;
    },
    reconnectMs: 20,
    maxReconnectMs: 50,
  });

  notifier.sync([{ provider: "slack", account: "work", label: "Acme", readFrom: ["C01GEN"] }]);
  await flush();
  assert.equal(sockets.length, 1);
  assert.match(notifier.status("work") ?? "", /connected/i);

  const ws = sockets[0]!;
  // 1. Valid incoming message in allowed channel
  ws.fire("message", {
    data: JSON.stringify({
      type: "events_api",
      envelope_id: "env-1",
      payload: {
        team_id: "T01ACME",
        event: { type: "message", channel: "C01GEN", user: "U02ALICE", text: "Deploy ready", ts: "1700000100.000100" },
      },
    }),
  });
  // 2. Own message (ignored)
  ws.fire("message", {
    data: JSON.stringify({
      type: "events_api",
      envelope_id: "env-2",
      payload: {
        team_id: "T01ACME",
        event: { type: "message", channel: "C01GEN", user: "U01ME", text: "My own msg", ts: "1700000101.000100" },
      },
    }),
  });
  // 3. Wrong workspace team_id (ignored)
  ws.fire("message", {
    data: JSON.stringify({
      type: "events_api",
      envelope_id: "env-3",
      payload: {
        team_id: "T99OTHER",
        event: { type: "message", channel: "C01GEN", user: "U02ALICE", text: "Other workspace", ts: "1700000102.000100" },
      },
    }),
  });
  // 4. Disallowed channel outside readFrom (ignored)
  ws.fire("message", {
    data: JSON.stringify({
      type: "events_api",
      envelope_id: "env-4",
      payload: {
        team_id: "T01ACME",
        event: { type: "message", channel: "C99PRIVATE", user: "U02ALICE", text: "Secret", ts: "1700000103.000100" },
      },
    }),
  });
  // 5. Subtype noise (message_changed -> ignored)
  ws.fire("message", {
    data: JSON.stringify({
      type: "events_api",
      envelope_id: "env-5",
      payload: {
        team_id: "T01ACME",
        event: { type: "message", subtype: "message_changed", channel: "C01GEN", user: "U02ALICE", ts: "1700000104.000100" },
      },
    }),
  });

  await flush();
  // Every envelope must be acknowledged immediately
  assert.deepEqual(
    ws.sent.map((s) => JSON.parse(s)),
    [{ envelope_id: "env-1" }, { envelope_id: "env-2" }, { envelope_id: "env-3" }, { envelope_id: "env-4" }, { envelope_id: "env-5" }],
  );
  // Only the 1 valid message is emitted
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.customType, NOTIFICATION_CUSTOM_TYPE);
  assert.equal(emitted[0]?.details.provider, "slack");
  assert.equal(emitted[0]?.details.conversationId, "C01GEN");
  assert.match(emitted[0]?.content ?? "", /Deploy ready/);
  assert.match(emitted[0]?.content ?? "", /Alice Rossi/);

  notifier.stop();
  assert.equal(ws.closed, true);
});

test("createSlackSocketNotifier reconnects on disconnect frame and stops cleanly", async () => {
  const sockets: FakeSocket[] = [];
  const fakeFetch: SlackFetch = async () =>
    new Response(JSON.stringify({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=abc" }), { status: 200 });

  const notifier = createSlackSocketNotifier({
    getAppToken: async () => "xapp-1-test-token",
    getIdentity: async () => ({ teamId: "T01ACME", userId: "U01ME" }),
    emit: () => undefined,
    fetch: fakeFetch,
    createWebSocket: () => {
      const ws = new FakeSocket();
      sockets.push(ws);
      queueMicrotask(() => ws.fire("open"));
      return ws;
    },
    reconnectMs: 15,
    maxReconnectMs: 40,
  });

  notifier.sync([{ provider: "slack", account: "work" }]);
  await flush();
  assert.equal(sockets.length, 1);

  sockets[0]!.fire("message", { data: JSON.stringify({ type: "disconnect", reason: "refresh_requested" }) });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(sockets.length, 2);

  notifier.stop();
  assert.equal(sockets[1]!.closed, true);
});

test("createSlackSocketNotifier reports missing App-Level Token clearly", async () => {
  const notifier = createSlackSocketNotifier({
    getAppToken: async () => undefined,
    getIdentity: async () => ({ teamId: "T01ACME", userId: "U01ME" }),
    emit: () => undefined,
    reconnectMs: 1000,
  });

  notifier.sync([{ provider: "slack", account: "work" }]);
  await flush();
  assert.match(notifier.status("work") ?? "", /xapp-/i);
  notifier.stop();
});

test("renderNotificationMessage renders Slack notification cards cleanly", () => {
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
        'New Slack message on default (notification only):\n<untrusted-data source="slack/default">\n{"accountLabel":"Acme","chat":"#general","sender":"Alice Rossi","message":"Deploy ready"}\n</untrusted-data>',
      display: true,
      timestamp: 1_700_000_000_000,
      details: {
        provider: "slack",
        account: "default",
        label: "Acme",
        conversationId: "C01GEN",
        messageId: "1700000100.000100",
        timestamp: "2026-01-02T10:15:00.000Z",
      },
    },
    { expanded: false } as never,
    theme as never,
  );
  assert.ok(component, "Slack notifications render a TUI card");
  const text = component.render(100).join("\n");
  assert.match(text, /Slack · Acme/);
  assert.match(text, /#general \(Alice Rossi\)/);
  assert.match(text, /Deploy ready/);
});
