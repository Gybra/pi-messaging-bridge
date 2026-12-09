// Gmail through Google's official Gmail MCP server, one server per mailbox ("gmail", "gmail-work").
// A conversation is a thread and a message is an email. get_thread asks for an MCP confirmation
// (elicitation) that Pi cannot show, so a thread is read message by message, with the message IDs
// search_threads returned for it: Google returns up to five per thread.

import { MessagingError } from "../../errors.ts";
import type { Conversation, Message, Participant } from "../../types/messaging.ts";
import type { Call, Provider } from "../../types/provider.ts";
import { serverName } from "../../bridges/instance.ts";
import { num, record, records, str, unsupported } from "../bridge.ts";

// shortcut: thread → message IDs is kept in memory per mailbox, filled by list and search; a thread
// not seen in this Pi process must be found again first. Upgrade if get_thread stops requiring elicitation.
type KnownThread = { ids: string[]; total: number };
const threads = new Map<string, KnownThread>();
const MAX_THREADS = 5000;
const PARALLEL_READS = 10;
const MAX_PAGE = 50; // search_threads' pageSize maximum
// The messages a reply answers, read by messaging_send so its review can show what Gmail quotes.
const replies = new Map<string, Message>();

const key = (call: Call, id: string) => `${call.server ?? ""}\0${id}`;

function remember(call: Call, threadId: string, known: KnownThread): void {
  threads.delete(key(call, threadId));
  threads.set(key(call, threadId), known);
  if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value!);
}

/** Forgets what was read from a mailbox, when its server is unregistered. */
export function forgetMailbox(server: string): void {
  for (const k of threads.keys()) if (k.startsWith(`${server}\0`)) threads.delete(k);
}

/** The message a pending send or draft of this mailbox answers, read by that facade call just before it. */
export function pendingReply(server: string, callId: string, messageId: string): Message | undefined {
  return replies.get(`${server}\0${callId}\0${messageId}`);
}

/** "Ada Lovelace <ada@example.com>" or "ada@example.com". */
function participant(value: unknown): Participant {
  const text = String(value ?? "");
  const match = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(text);
  const email = match ? match[2].trim() : text.trim();
  return { id: email, email: email || undefined, name: match?.[1].trim() || undefined };
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

function toConversation(call: Call, thread: Record<string, unknown>): Conversation {
  const id = String(thread.id);
  const messages = records(thread, "messages");
  const ids = messages.map((m) => String(m.id));
  const total = Math.max(num(thread.messageCount) ?? 0, ids.length);
  remember(call, id, { ids, total });
  return {
    id,
    kind: "email_thread",
    name: messages.map((m) => str(m.subject)).find(Boolean) ?? "(no subject)",
    extra: { messageCount: total, participants: [...new Set(messages.map((m) => str(m.sender)).filter(Boolean))] },
  };
}

function toMessage(m: Record<string, unknown>): Message {
  const labels = strings(m.labelIds);
  const attachments = Array.isArray(m.attachments) ? records(m, "attachments") : [];
  const bcc = strings(m.bccRecipients);
  const extra = { ...(str(m.viewUrl) ? { viewUrl: m.viewUrl } : {}), ...(bcc.length ? { bcc: bcc.map(participant) } : {}) };
  return {
    conversationId: String(m.threadId),
    id: String(m.id),
    from: participant(m.sender),
    to: strings(m.toRecipients).map(participant),
    cc: strings(m.ccRecipients).map(participant),
    subject: str(m.subject),
    text: String(m.plaintextBody ?? m.snippet ?? ""),
    sentAt: str(m.date) ?? "",
    outgoing: labels.includes("SENT"),
    attachments: attachments.map((a) => ({ id: str(a.id), name: str(a.filename), mime: str(a.mimeType), size: num(a.size) })),
    labels,
    extra: Object.keys(extra).length ? extra : undefined,
  };
}

const readMessage = async (call: Call, messageId: string) => toMessage(record(await call("get_message", { messageId, messageFormat: "PLAIN_TEXT" })));

/** Reads messages by ID, a few at a time, keeping their order. */
async function readMessages(call: Call, ids: string[]): Promise<Message[]> {
  const out: Message[] = [];
  for (let i = 0; i < ids.length; i += PARALLEL_READS) out.push(...(await Promise.all(ids.slice(i, i + PARALLEL_READS).map((id) => readMessage(call, id)))));
  return out;
}

const newestFirst = (messages: Message[]) => [...messages].sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));

/** A Gmail search operator for a time limit, in seconds since the epoch. */
function timeOperator(name: "after" | "before", value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MessagingError("invalid_request", `${name} must be an ISO-8601 time or date.`);
  // Whole seconds that never cut off a message inside the limits; inRange then compares exactly.
  return `${name}:${name === "after" ? Math.floor(ms / 1000) : Math.ceil(ms / 1000)}`;
}

const inRange = (m: Message, after?: string, before?: string) =>
  (after === undefined || Date.parse(m.sentAt) > Date.parse(after)) && (before === undefined || Date.parse(m.sentAt) < Date.parse(before));

async function searchThreads(call: Call, query: string, limit: number, pageToken: string | undefined) {
  const result = record(await call("search_threads", { query: query || undefined, pageSize: Math.min(limit, MAX_PAGE), pageToken, view: "THREAD_VIEW_MINIMAL" }));
  return { found: records(result, "threads"), nextPageToken: str(result.nextPageToken) };
}

/** A search position: messages already returned from one page of threads, and that page's token. */
function decodeCursor(cursor: string | undefined): { skip: number; token?: string } {
  if (cursor === undefined) return { skip: 0 };
  const match = /^(\d{1,4}):(.*)$/s.exec(cursor);
  if (!match) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return { skip: Number(match[1]), token: match[2] || undefined };
}

const pageCursor = (page: string | undefined) => {
  if (page === undefined) return 0;
  if (!/^[0-9]{1,3}$/.test(page)) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return Number(page);
};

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
    const { found, nextPageToken } = await searchThreads(call, query, q.limit, q.cursor);
    const notes = q.query ? ["Gmail matches the query against whole emails, with its search operators."] : undefined;
    return { items: found.map((t) => toConversation(call, t)), nextCursor: nextPageToken, source: "live", notes };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("A Gmail conversation is already one thread: pass its id as conversationId and leave out threadId.");
    const known = threads.get(key(call, q.conversationId));
    if (!known) {
      throw new MessagingError(
        "invalid_request",
        "Pi cannot open a whole Gmail thread at once: find this thread with messaging_list_conversations or messaging_search first, then read it.",
      );
    }
    const page = pageCursor(q.cursor);
    // Five IDs at most: every one is read, then sorted, filtered and paged.
    const messages = await readMessages(call, known.ids);
    if (messages.some((m) => m.conversationId !== q.conversationId)) {
      threads.delete(key(call, q.conversationId));
      throw new MessagingError("invalid_request", "This Gmail thread changed since it was found: find it again with messaging_list_conversations or messaging_search.");
    }
    const all = newestFirst(messages).filter((m) => inRange(m, q.after, q.before));
    const items = all.slice(page * q.limit, (page + 1) * q.limit);
    const notes =
      known.total > known.ids.length
        ? [`Gmail returned ${known.ids.length} of the ${known.total} messages of this thread, and Pi cannot read the others (Google asks for a confirmation Pi cannot show). The user can open the thread in Gmail.`]
        : undefined;
    return { items, nextCursor: (page + 1) * q.limit < all.length ? String(page + 1) : undefined, source: "live", notes };
  },

  async search(call, q) {
    const position = decodeCursor(q.cursor);
    const query = [q.query, timeOperator("after", q.after), timeOperator("before", q.before)].filter(Boolean).join(" ");
    const { found, nextPageToken } = await searchThreads(call, query, q.limit, position.token);
    const conversations = found.map((t) => toConversation(call, t));
    // Most recent threads first, the newest messages of each first; only the next `limit` are read.
    const ids = conversations
      .filter((c) => !q.conversationId || c.id === q.conversationId)
      .flatMap((c) => [...(threads.get(key(call, c.id))?.ids ?? [])].reverse());
    const end = position.skip + q.limit;
    const read = await readMessages(call, ids.slice(position.skip, end));
    // Gmail matches whole threads: messages outside the time limits are left out here.
    const items = newestFirst(read.filter((m) => inRange(m, q.after, q.before)));
    const nextCursor = end < ids.length ? `${end}:${position.token ?? ""}` : nextPageToken ? `0:${nextPageToken}` : undefined;
    const notes = ["Gmail search finds whole threads, most recent first; each page lists their newest messages first. Google returns up to five messages per thread."];
    if (q.conversationId) notes.push("Gmail cannot search inside one thread, so each page of results is filtered: follow nextCursor for more.");
    return { items, nextCursor, source: "live", notes };
  },

  async send(call, r) {
    if (r.attachment) throw unsupported("Gmail attachments are not supported yet: send the text only.");
    if (!r.to?.length) throw new MessagingError("invalid_request", "Gmail needs to: the recipients' email addresses, also for a reply.");
    if (Boolean(r.conversationId) !== Boolean(r.replyTo)) {
      throw new MessagingError("invalid_request", "To answer in a Gmail thread, pass both conversationId (the thread) and replyTo (the messageId you answer).");
    }
    const args = { to: r.to, cc: r.cc, bcc: r.bcc, subject: r.subject, body: r.text, replyToMessageId: r.replyTo };
    const tool = r.mode === "draft" ? "create_draft" : "send_message";
    const run = async () => str(record(await call(tool, r.mode === "draft" ? args : { ...args, replyThreadId: r.conversationId })).id);
    if (!r.replyTo) return { status: r.mode === "draft" ? "draft" : "sent", id: await run() };
    // Gmail may quote the answered message: read it so the review shows it, and refuse when it cannot be shown.
    const raw = record(await call("get_message", { messageId: r.replyTo, messageFormat: "PLAIN_TEXT" }));
    const original = toMessage(raw);
    if (raw.id !== r.replyTo || original.conversationId !== r.conversationId) {
      throw new MessagingError("invalid_request", "replyTo is not a message of the thread in conversationId.");
    }
    if (typeof raw.plaintextBody !== "string") {
      throw new MessagingError("unsupported", "Gmail gave no plain text of the message to answer, so its quote cannot be reviewed: send a new email in the thread instead.");
    }
    const pending = `${call.server ?? ""}\0${call.callId ?? ""}\0${r.replyTo}`;
    replies.set(pending, original);
    try {
      return { status: r.mode === "draft" ? "draft" : "sent", id: await run() };
    } finally {
      // A concurrent reply to the same message may have replaced it; that one removes its own.
      if (replies.get(pending) === original) replies.delete(pending);
    }
  },
};
