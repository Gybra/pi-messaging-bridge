import assert from "node:assert/strict";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { telegram } from "../src/providers/telegram/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import type { Call } from "../src/types/provider.ts";

// The twelve tools both bridges expose (whatsapp-mcp and tg-mcp mcp.go).
const BRIDGE_TOOLS = [
  "search_contacts", "list_messages", "list_chats", "get_chat", "get_direct_chat_by_contact", "get_contact_chats",
  "get_last_interaction", "get_message_context", "download_media", "send_message", "send_file", "send_audio_message",
];

/** A call that records what the provider asked and answers with canned bridge results. */
function fakeCall(results: Record<string, unknown>) {
  const calls: [string, Record<string, unknown>][] = [];
  const call: Call = async (tool, args) => {
    calls.push([tool, Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))]);
    return results[tool];
  };
  return { call, calls };
}

const code = async (promise: Promise<unknown>) => promise.then(() => "none", (e: MessagingError) => e.code);

test("every bridge tool has a permission class and sends are the only writes", () => {
  for (const provider of [whatsapp, telegram]) {
    assert.deepEqual(Object.keys(provider.toolClasses).sort(), [...BRIDGE_TOOLS].sort(), provider.id);
    const writes = Object.entries(provider.toolClasses).filter(([, c]) => c.operation !== "read").map(([name]) => name);
    assert.deepEqual(writes.sort(), ["send_audio_message", "send_file", "send_message"]);
    assert.equal(provider.toolClasses.list_messages.conversationArg, provider.id === "whatsapp" ? "chat_jid" : "chat_id");
  }
});

test("WhatsApp maps chats, messages and pages from the local history", async () => {
  const { call, calls } = fakeCall({
    list_chats: { chats: [
      { jid: "12025550123@s.whatsapp.net", name: "Ada Lovelace", last_message_time: "2026-12-08T10:00:00Z", last_message: { sender: "12025550123", sender_name: "Ada", content: "x".repeat(300), is_from_me: false } },
      { jid: "status@broadcast", name: "Grace", last_message_time: "2026-12-08T11:00:00Z" },
      { jid: "120363025555555555@g.us", name: "Team", last_message_time: null },
    ] },
    list_messages: { messages: [{ id: "M1", chat_jid: "12025550123@s.whatsapp.net", sender: "12025550123", sender_name: "Ada", content: "deploy done", media_type: "document", filename: "report.pdf", timestamp: "2026-12-08T10:00:00Z", is_from_me: false }] },
  });
  const chats = await whatsapp.listConversations!(call, { query: "a", limit: 3 });
  assert.deepEqual(calls[0], ["list_chats", { query: "a", limit: 3, page: 0, include_last_message: true }]);
  // Status updates are not a chat; the page is still full, so there may be another.
  assert.deepEqual(chats.items.map((c) => [c.kind, c.name]), [["direct", "Ada Lovelace"], ["group", "Team"]]);
  assert.equal(chats.nextCursor, "1");
  assert.equal((chats.items[0].extra!.lastMessage as { text: string }).text.length, 201);

  const messages = await whatsapp.getMessages!(call, { conversationId: "12025550123@s.whatsapp.net", limit: 20, cursor: "1" });
  assert.deepEqual(calls[1], ["list_messages", { chat_jid: "12025550123@s.whatsapp.net", limit: 20, page: 1, include_context: false }]);
  assert.deepEqual(messages.items[0], {
    conversationId: "12025550123@s.whatsapp.net", id: "M1", from: { id: "12025550123", name: "Ada", handle: "12025550123" },
    text: "deploy done", sentAt: "2026-12-08T10:00:00Z", outgoing: false, attachments: [{ name: "report.pdf", mime: "document" }], extra: undefined,
  });
  assert.equal(messages.nextCursor, undefined);
  assert.equal(await code(whatsapp.listConversations!(call, { unreadOnly: true, limit: 20 })), "unsupported");
  assert.equal(await code(whatsapp.getMessages!(call, { conversationId: "x", limit: 20, cursor: "abc" })), "invalid_request");
});

test("Telegram keeps the bridge's cursor, source and required notices", async () => {
  const { call, calls } = fakeCall({
    list_chats: { chats: [
      { chat_id: "user:1000002", kind: "user", name: "Ada", username: "adalove", archived: false, unread_count: 2, last_message_time: "2026-12-08T10:00:00Z" },
      { chat_id: "channel:2000003", kind: "channel", name: "News", archived: false, unread_count: 0, last_message_time: null },
    ], next_cursor: "c2", source: "cache", sync_complete: false, note: "The chat list has not been fully read from Telegram yet." },
    list_messages: { messages: [{ chat_id: "channel:2000003", message_id: "9", sender_id: "channel:2000003", text: "post", date: "2026-12-08T10:00:00Z", outgoing: false }],
      source: "telegram", marked_read: true, sponsored: { title: "Acme", text: "Buy things", url: "https://example.com" } },
  });
  const unread = await telegram.listConversations!(call, { unreadOnly: true, limit: 20 });
  assert.deepEqual(calls[0], ["list_chats", { limit: 20, include_last_message: true }]);
  assert.deepEqual(unread.items.map((c) => [c.id, c.kind, c.unreadCount]), [["user:1000002", "direct", 2]]);
  assert.equal(unread.nextCursor, "c2");
  assert.equal(unread.source, "cache");
  assert.match(unread.notes!.join(" "), /not been fully read.*Only chats with unread messages/);

  const posts = await telegram.getMessages!(call, { conversationId: "channel:2000003", limit: 20 });
  assert.deepEqual(calls[1], ["list_messages", { chat_id: "channel:2000003", limit: 20 }]);
  assert.equal(posts.source, "live");
  assert.match(posts.notes!.join(" "), /marked this chat read/);
  assert.match(posts.notes!.join(" "), /labeled as sponsored: Acme — Buy things \(https:\/\/example.com\)/);
});

test("sends go to the bridge's own tools, one conversation at a time", async () => {
  const { call, calls } = fakeCall({ send_message: { status: "sent", message_id: "3EB0X" }, send_file: { status: "sent", message_id: "42" } });
  assert.deepEqual(await whatsapp.send!(call, { conversationId: "12025550123", text: "Implementazione completata.", mode: "send" }), { status: "sent", id: "3EB0X" });
  assert.deepEqual(await telegram.send!(call, { conversationId: "user:1000002", text: "", attachment: "report.pdf", mode: "send" }), { status: "sent", id: "42" });
  assert.deepEqual(calls, [
    ["send_message", { recipient: "12025550123", message: "Implementazione completata." }],
    ["send_file", { recipient: "user:1000002", media_id: "report.pdf" }],
  ]);
  for (const bad of [
    { conversationId: "x", text: "hi", mode: "draft" as const },
    { conversationId: "x", text: "hi", replyTo: "1", mode: "send" as const },
    { to: ["a@example.com"], text: "hi", mode: "send" as const },
    { conversationId: "x", text: "caption", attachment: "a.pdf", mode: "send" as const },
    { conversationId: "x", text: "", attachments: ["a.pdf"], mode: "send" as const },
  ]) {
    assert.equal(await code(whatsapp.send!(call, bad)), "unsupported", JSON.stringify(bad));
  }
  assert.equal(await code(telegram.send!(call, { text: "hi", mode: "send" })), "invalid_request");
  assert.equal(calls.length, 2, "nothing else reached the bridge");
});

test("downloads and contacts map the bridge's fields", async () => {
  const { call, calls } = fakeCall({
    download_media: { id: "dl-1", name: "voice.ogg", mime: "audio/ogg", size: 3, sha256: "a".repeat(64), path: "/data/downloads/dl-1.ogg" },
    search_contacts: { contacts: [{ peer_id: "user:1000002", kind: "user", name: "Ada", username: "adalove", is_contact: true }], source: "telegram" },
  });
  assert.deepEqual(await telegram.downloadAttachment!(call, { conversationId: "user:1000002", messageId: "5" }), { path: "/data/downloads/dl-1.ogg", name: "voice.ogg", mime: "audio/ogg", size: 3 });
  assert.deepEqual(calls[0], ["download_media", { chat_id: "user:1000002", message_id: "5" }]);
  assert.deepEqual((await telegram.listContacts!(call, { query: "ada", limit: 5 })).items, [{ id: "user:1000002", name: "Ada", handle: "@adalove" }]);
});

test("a malformed bridge result is a provider error, not a crash", async () => {
  const { call } = fakeCall({ list_chats: "oops" });
  assert.equal(await code(whatsapp.listConversations!(call, { limit: 20 })), "provider_error");
  assert.equal(await code(telegram.listConversations!(call, { limit: 20 })), "provider_error");
});
