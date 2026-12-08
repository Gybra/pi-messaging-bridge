// Telegram through the tg-mcp bridge (registered as the "telegram" MCP server by pi-tg), for the
// user's own account. Bot notifications (pi-telegram-notifier) are a different product, not a provider.

import type { Conversation, Message, Page } from "../../types/messaging.ts";
import type { Provider } from "../../types/provider.ts";
import { serverName } from "../../bridges/instance.ts";
import { bridgeSend, bridgeToolClasses, num, preview, record, records, str, unsupported } from "../bridge.ts";

const KINDS: Record<string, Conversation["kind"]> = { saved_messages: "self", user: "direct", bot: "direct", group: "group", supergroup: "group", channel: "channel" };

function toMessage(m: Record<string, unknown>): Message {
  const media = str(m.media_type);
  return {
    conversationId: String(m.chat_id),
    id: String(m.message_id),
    from: { id: String(m.sender_id ?? ""), name: str(m.sender_name) },
    text: String(m.text ?? ""),
    sentAt: String(m.date),
    outgoing: m.outgoing === true,
    attachments: media ? [{ name: str(m.media_name), mime: str(m.media_mime) ?? media, size: num(m.media_size) }] : [],
    extra: compact({ chatName: str(m.chat_name), replyTo: str(m.reply_to_message_id), topicId: str(m.topic_id), editedAt: str(m.edit_date) }),
  };
}

function toConversation(c: Record<string, unknown>): Conversation {
  const last = c.last_message ? record(c.last_message) : undefined;
  return {
    id: String(c.chat_id),
    kind: KINDS[String(c.kind)] ?? "group",
    name: String(c.name || c.chat_id),
    unreadCount: num(c.unread_count),
    lastActivity: str(c.last_message_time),
    extra: compact({
      username: str(c.username),
      archived: c.archived === true ? true : undefined,
      lastMessage: last ? { from: str(last.sender_name), text: preview(last.text), outgoing: last.outgoing === true } : undefined,
    }),
  };
}

/** Carries the bridge's paging, source and notes, including what Telegram's terms require clients to show. */
function page<T>(result: Record<string, unknown>, items: T[]): Page<T> {
  const notes = [str(result.note)];
  if (result.marked_read === true) notes.push("Telegram marked this chat read, as opening it in a Telegram app does.");
  if (result.sponsored) {
    const s = record(result.sponsored);
    const link = str(s.url) ? ` (${s.url})` : "";
    notes.push(`Sponsored message shown by Telegram in this channel; show it with the posts, labeled as sponsored: ${str(s.title) ?? ""} — ${str(s.text) ?? ""}${link}`);
  }
  return { items, nextCursor: str(result.next_cursor), source: result.source === "telegram" ? "live" : "cache", notes: notes.filter((n): n is string => !!n) };
}

function compact(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export const telegram: Provider = {
  id: "telegram",
  server: (account) => serverName("telegram", account),
  approval: "bridge",
  toolClasses: bridgeToolClasses("chat_id"),

  async listConversations(call, q) {
    const result = record(await call("list_chats", { query: q.query, cursor: q.cursor, limit: q.limit, include_last_message: true }));
    let chats = records(result, "chats").map(toConversation);
    const listed = page(result, chats);
    if (q.unreadOnly) {
      chats = chats.filter((c) => (c.unreadCount ?? 0) > 0);
      listed.notes = [...(listed.notes ?? []), "Only chats with unread messages in this page are shown; later pages may have more."];
    }
    return { ...listed, items: chats };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("Telegram forum topics are not supported; read the whole chat instead.");
    const result = record(await call("list_messages", { chat_id: q.conversationId, after: q.after, before: q.before, cursor: q.cursor, limit: q.limit }));
    return page(result, records(result, "messages").map(toMessage));
  },

  async search(call, q) {
    const result = record(await call("list_messages", { query: q.query, chat_id: q.conversationId, after: q.after, before: q.before, cursor: q.cursor, limit: q.limit }));
    return page(result, records(result, "messages").map(toMessage));
  },

  async listContacts(call, q) {
    const result = record(await call("search_contacts", { query: q.query }));
    const contacts = records(result, "contacts").slice(0, q.limit);
    const items = contacts.map((c) => ({ id: String(c.peer_id), name: str(c.name), handle: str(c.username) ? `@${c.username}` : undefined }));
    return { items, source: result.source === "telegram" ? "live" : "cache" };
  },

  send: (call, request) => bridgeSend(call, request, "Telegram"),

  async downloadAttachment(call, r) {
    const file = record(await call("download_media", { chat_id: r.conversationId, message_id: r.messageId }));
    return { path: String(file.path), name: str(file.name), mime: str(file.mime), size: num(file.size) };
  },
};
