// Gmail through Google's official Gmail MCP server, one server per mailbox ("gmail", "gmail-work").
// A conversation is a thread and a message is an email. get_thread asks for an MCP confirmation
// (elicitation) that Pi cannot show, so a thread is read message by message, with the message IDs
// search_threads returned for it.

import { MessagingError } from "../../errors.ts";
import type { Conversation, Message, Participant } from "../../types/messaging.ts";
import type { Call, Provider } from "../../types/provider.ts";
import { serverName } from "../../bridges/instance.ts";
import { num, pageNumber, record, records, str, unsupported } from "../bridge.ts";

// shortcut: thread → message IDs is kept in memory, filled by list and search; a thread not seen in
// this Pi process must be found again first. Upgrade if get_thread stops requiring elicitation.
const threadMessages = new Map<string, string[]>();
const MAX_THREADS = 5000;
const PARALLEL_READS = 10;

function remember(threadId: string, messageIds: string[]): void {
  threadMessages.delete(threadId);
  threadMessages.set(threadId, messageIds);
  if (threadMessages.size > MAX_THREADS) threadMessages.delete(threadMessages.keys().next().value!);
}

/** "Ada Lovelace <ada@example.com>" or "ada@example.com". */
function participant(value: unknown): Participant {
  const text = String(value ?? "");
  const match = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(text);
  const email = match ? match[2].trim() : text.trim();
  return { id: email, email: email || undefined, name: match?.[1].trim() || undefined };
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

function toConversation(thread: Record<string, unknown>): Conversation {
  const id = String(thread.id);
  const messages = records(thread, "messages");
  remember(id, messages.map((m) => String(m.id)));
  return {
    id,
    kind: "email_thread",
    name: messages.map((m) => str(m.subject)).find(Boolean) ?? "(no subject)",
    extra: {
      messageCount: num(thread.messageCount) ?? messages.length,
      participants: [...new Set(messages.map((m) => str(m.sender)).filter(Boolean))],
    },
  };
}

function toMessage(m: Record<string, unknown>): Message {
  const labels = strings(m.labelIds);
  const attachments = Array.isArray(m.attachments) ? records(m, "attachments") : [];
  return {
    conversationId: String(m.threadId),
    id: String(m.id),
    from: participant(m.sender),
    to: strings(m.toRecipients).map(participant),
    subject: str(m.subject),
    text: String(m.plaintextBody ?? m.snippet ?? ""),
    sentAt: str(m.date) ?? "",
    outgoing: labels.includes("SENT"),
    attachments: attachments.map((a) => ({ id: str(a.id), name: str(a.filename), mime: str(a.mimeType), size: num(a.size) })),
    labels,
    extra: str(m.viewUrl) ? { viewUrl: m.viewUrl } : undefined,
  };
}

/** Reads messages by ID, a few at a time, keeping their order. */
async function readMessages(call: Call, ids: string[]): Promise<Message[]> {
  const out: Message[] = [];
  for (let i = 0; i < ids.length; i += PARALLEL_READS) {
    const batch = ids.slice(i, i + PARALLEL_READS).map(async (messageId) => toMessage(record(await call("get_message", { messageId, messageFormat: "PLAIN_TEXT" }))));
    out.push(...(await Promise.all(batch)));
  }
  return out;
}

const newestFirst = (messages: Message[]) => [...messages].sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));

/** A Gmail search operator for a time limit, in seconds since the epoch. */
function timeOperator(name: "after" | "before", value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MessagingError("invalid_request", `${name} must be an ISO-8601 time or date.`);
  return `${name}:${Math.floor(ms / 1000)}`;
}

const inRange = (m: Message, after?: string, before?: string) =>
  (after === undefined || Date.parse(m.sentAt) > Date.parse(after)) && (before === undefined || Date.parse(m.sentAt) < Date.parse(before));

async function searchThreads(call: Call, query: string, limit: number, cursor: string | undefined) {
  const result = record(await call("search_threads", { query: query || undefined, pageSize: limit, pageToken: cursor, view: "THREAD_VIEW_MINIMAL" }));
  return { threads: records(result, "threads"), nextCursor: str(result.nextPageToken) };
}

export const gmail: Provider = {
  id: "gmail",
  server: (account) => serverName("gmail", account),
  approval: "review",
  // Everything else (reply, forward, update_draft, labels, trash, spam, filters, get_thread) is blocked.
  toolClasses: {
    search_threads: { operation: "read" },
    get_message: { operation: "read" },
    list_labels: { operation: "read" },
    list_drafts: { operation: "read" },
    get_draft: { operation: "read" },
    create_draft: { operation: "draft" },
    send_message: { operation: "send" },
  },

  async listConversations(call, q) {
    const query = [q.query, q.unreadOnly ? "is:unread" : undefined].filter(Boolean).join(" ");
    const { threads, nextCursor } = await searchThreads(call, query, q.limit, q.cursor);
    const notes = q.query ? ["Gmail matches the query against whole emails, with its search operators."] : undefined;
    return { items: threads.map(toConversation), nextCursor, source: "live", notes };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("A Gmail conversation is already one thread: pass its id as conversationId and leave out threadId.");
    const ids = threadMessages.get(q.conversationId);
    if (!ids) {
      throw new MessagingError(
        "invalid_request",
        "Pi cannot open a whole Gmail thread at once: find this thread with messaging_list_conversations or messaging_search first, then read it.",
      );
    }
    const page = pageNumber(q.cursor);
    const filtered = q.after !== undefined || q.before !== undefined;
    // Gmail lists a thread oldest first. With a time filter every message is read to know its date.
    const newest = [...ids].reverse();
    const chosen = filtered ? newest : newest.slice(page * q.limit, (page + 1) * q.limit);
    const messages = await readMessages(call, chosen);
    const all = filtered ? newestFirst(messages).filter((m) => inRange(m, q.after, q.before)) : messages;
    const items = filtered ? all.slice(page * q.limit, (page + 1) * q.limit) : all;
    const total = filtered ? all.length : ids.length;
    return { items, nextCursor: (page + 1) * q.limit < total ? String(page + 1) : undefined, source: "live" };
  },

  async search(call, q) {
    const query = [q.query, timeOperator("after", q.after), timeOperator("before", q.before)].filter(Boolean).join(" ");
    const { threads, nextCursor } = await searchThreads(call, query, q.limit, q.cursor);
    const conversations = threads.map(toConversation);
    // Gmail cannot search inside one thread: keep that thread's results from this page.
    const ids = conversations
      .filter((c) => !q.conversationId || c.id === q.conversationId)
      .flatMap((c) => [...(threadMessages.get(c.id) ?? [])].reverse())
      .slice(0, q.limit);
    const items = newestFirst(await readMessages(call, ids));
    const notes = ["Gmail search finds whole threads; their messages are returned newest first."];
    if (q.conversationId) notes.push("Gmail cannot search inside one thread, so only this page of results was filtered: follow nextCursor for more.");
    return { items, nextCursor, source: "live", notes };
  },

  async send(call, r) {
    if (r.attachment) throw unsupported("Gmail attachments are not supported yet: send the text only.");
    if (!r.to?.length) throw new MessagingError("invalid_request", "Gmail needs to: the recipients' email addresses, also for a reply.");
    if (r.conversationId && !r.replyTo) throw new MessagingError("invalid_request", "To answer in a Gmail thread, also pass replyTo: the messageId you answer.");
    const args = { to: r.to, cc: r.cc, bcc: r.bcc, subject: r.subject, body: r.text, replyToMessageId: r.replyTo };
    if (r.mode === "draft") {
      if (r.conversationId) throw new MessagingError("invalid_request", "A Gmail draft is threaded by replyTo alone: leave out conversationId.");
      return { status: "draft", id: str(record(await call("create_draft", args)).id) };
    }
    return { status: "sent", id: str(record(await call("send_message", { ...args, replyThreadId: r.conversationId })).id) };
  },
};
