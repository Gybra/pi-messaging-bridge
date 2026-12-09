// WhatsApp through the whatsapp-mcp bridge (registered as the "whatsapp" MCP server by pi-whatsapp).
// Reads come from the bridge's local history; it has no unread state and no read receipts.

import type { Conversation, Message } from "../../types/messaging.ts";
import type { Provider } from "../../types/provider.ts";
import { serverName } from "../../bridges/instance.ts";
import { bridgeSend, bridgeToolClasses, num, pageNumber, preview, record, records, str, unsupported } from "../bridge.ts";

function toMessage(m: Record<string, unknown>): Message {
  const media = str(m.media_type);
  return {
    conversationId: String(m.chat_jid),
    id: String(m.id),
    from: { id: String(m.sender ?? ""), name: str(m.sender_name), handle: str(m.sender) },
    text: String(m.content ?? ""),
    sentAt: String(m.timestamp),
    outgoing: m.is_from_me === true,
    attachments: media ? [{ name: str(m.filename), mime: media }] : [],
    extra: str(m.chat_name) ? { chatName: m.chat_name } : undefined,
  };
}

const STATUS_BROADCAST = "status@broadcast";

function toConversation(c: Record<string, unknown>): Conversation {
  const id = String(c.jid);
  const last = c.last_message ? record(c.last_message) : undefined;
  return {
    id,
    kind: id.endsWith("@g.us") ? "group" : "direct",
    name: String(c.name || id),
    lastActivity: str(c.last_message_time),
    extra: last ? { lastMessage: { from: str(last.sender_name) ?? str(last.sender), text: preview(last.content), outgoing: last.is_from_me === true } } : undefined,
  };
}

/** The bridge pages by number; a full page means there may be another. */
function nextPage(count: number, limit: number, page: number): string | undefined {
  return count === limit ? String(page + 1) : undefined;
}

export const whatsapp: Provider = {
  id: "whatsapp",
  server: (account) => serverName("whatsapp", account),
  approval: "bridge",
  toolClasses: bridgeToolClasses("chat_jid"),

  async listConversations(call, q) {
    if (q.unreadOnly) throw unsupported("WhatsApp has no unread state here: list conversations and read messages after a time instead.");
    const page = pageNumber(q.cursor);
    const chats = records(await call("list_chats", { query: q.query, limit: q.limit, page, include_last_message: true }), "chats");
    // status@broadcast holds Status updates, not a chat; paging still counts the bridge's rows.
    const items = chats.filter((c) => c.jid !== STATUS_BROADCAST).map(toConversation);
    return { items, nextCursor: nextPage(chats.length, q.limit, page), source: "cache" };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("WhatsApp has no threads.");
    const page = pageNumber(q.cursor);
    const args = { chat_jid: q.conversationId, after: q.after, before: q.before, limit: q.limit, page, include_context: false };
    const messages = records(await call("list_messages", args), "messages");
    return { items: messages.map(toMessage), nextCursor: nextPage(messages.length, q.limit, page), source: "cache" };
  },

  async search(call, q) {
    const page = pageNumber(q.cursor);
    const args = { query: q.query, chat_jid: q.conversationId, after: q.after, before: q.before, limit: q.limit, page, include_context: false };
    const messages = records(await call("list_messages", args), "messages");
    return { items: messages.map(toMessage), nextCursor: nextPage(messages.length, q.limit, page), source: "cache", notes: ["WhatsApp search matches text in the history stored on this computer."] };
  },

  async listContacts(call, q) {
    const contacts = records(await call("search_contacts", { query: q.query }), "contacts").slice(0, q.limit);
    return { items: contacts.map((c) => ({ id: String(c.jid), name: str(c.name), handle: str(c.phone_number) })), source: "cache" };
  },

  send: (call, request) => bridgeSend(call, request, "WhatsApp"),

  async downloadAttachment(call, r) {
    const file = record(await call("download_media", { message_id: r.messageId, chat_jid: r.conversationId }));
    return { path: String(file.path), name: str(file.name), mime: str(file.mime), size: num(file.size) };
  },
};
