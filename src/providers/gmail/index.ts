// Gmail through the Gmail REST API v1 directly (no MCP server).
// A conversation is a thread and a message is an email.
import { MessagingError } from "../../errors.ts";
import { gmailAttachments, mimeHeader, parseGmailMessage } from "../../gmail/mime.ts";
import { serverName } from "../../bridges/instance.ts";
import type { Conversation, Message } from "../../types/messaging.ts";
import type { Call, Operation, Provider } from "../../types/provider.ts";
import { num, record, records, str, unsupported } from "../bridge.ts";

const PARALLEL_READS = 10;
const MAX_PAGE = 100;

async function mapParallel<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += PARALLEL_READS) {
    out.push(...(await Promise.all(items.slice(i, i + PARALLEL_READS).map(fn))));
  }
  return out;
}

const newestFirst = (messages: Message[]) => [...messages].sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));

/** A Gmail search operator for a time limit, in seconds since the epoch. */
function timeOperator(name: "after" | "before", value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MessagingError("invalid_request", `${name} must be an ISO-8601 time or date.`);
  return `${name}:${name === "after" ? Math.floor(ms / 1000) : Math.ceil(ms / 1000)}`;
}

const inRange = (m: Message, after?: string, before?: string) =>
  (after === undefined || Date.parse(m.sentAt) > Date.parse(after)) && (before === undefined || Date.parse(m.sentAt) < Date.parse(before));

const pageCursor = (page: string | undefined) => {
  if (page === undefined) return 0;
  if (!/^[0-9]{1,3}$/.test(page)) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return Number(page);
};

const FORBIDDEN_LABELS = new Set(["TRASH", "SPAM"]);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isLabelList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isNonEmptyString);
const isUnreadLabel = (id: string) => id.trim().toUpperCase() === "UNREAD";
const hasForbiddenLabel = (ids: string[]) => ids.some((id) => FORBIDDEN_LABELS.has(id.trim().toUpperCase()));

function unknownKey(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length ? `Unsupported field(s) for Gmail label tool: ${extra.join(", ")}.` : undefined;
}

function validateModifyArgs(args: Record<string, unknown>, idKey: "threadId" | "messageId"): string | undefined {
  const extra = unknownKey(args, [idKey, "addLabelIds", "removeLabelIds"]);
  if (extra) return extra;
  if (!isNonEmptyString(args[idKey])) return `${idKey} must be a non-empty string.`;
  const add = args.addLabelIds;
  const remove = args.removeLabelIds;
  if (add !== undefined && !isLabelList(add)) return "addLabelIds must be an array of non-empty label IDs.";
  if (remove !== undefined && !isLabelList(remove)) return "removeLabelIds must be an array of non-empty label IDs.";
  if ((!add || !add.length) && (!remove || !remove.length)) return "At least one of addLabelIds or removeLabelIds must be non-empty.";
  if (add && hasForbiddenLabel(add)) return "Adding TRASH or SPAM labels is blocked by pi-messaging-bridge.";
  return undefined;
}

function modifyOperations(args: Record<string, unknown>): Operation[] {
  const add = isLabelList(args.addLabelIds) ? args.addLabelIds : [];
  const remove = isLabelList(args.removeLabelIds) ? args.removeLabelIds : [];
  const removesUnread = remove.some(isUnreadLabel);
  const touchesOther = add.length > 0 || remove.some((id) => !isUnreadLabel(id));
  if (removesUnread && touchesOther) return ["mark_read", "labels"];
  if (removesUnread) return ["mark_read"];
  return ["labels"];
}

function toConversation(thread: Record<string, unknown>): Conversation {
  const id = String(thread.id ?? "");
  const messages = records(thread, "messages");
  const subjects = messages.map((m) => mimeHeader(m.payload, "Subject")).filter((s): s is string => Boolean(s));
  const participants = [...new Set(messages.map((m) => mimeHeader(m.payload, "From")).filter((s): s is string => Boolean(s)))];
  return {
    id,
    kind: "email_thread",
    name: subjects[0] ?? "(no subject)",
    extra: { messageCount: messages.length, participants },
  };
}

const MAX_REFERENCES_CHARS = 1800;

/** Trims References per RFC 5322 §3.6.4: keeps the first Message-ID and as many trailing IDs as fit. */
function buildReferences(existing: string | undefined, messageId: string | undefined): string | undefined {
  const ids = [...(existing ? existing.trim().split(/\s+/) : []), ...(messageId ? [messageId.trim()] : [])].filter(Boolean);
  if (!ids.length) return undefined;
  const full = ids.join(" ");
  if (full.length <= MAX_REFERENCES_CHARS) return full;
  if (ids.length === 1) return ids[0].slice(0, MAX_REFERENCES_CHARS);
  const first = ids[0];
  const tail: string[] = [];
  let used = first.length;
  for (let i = ids.length - 1; i >= 1; i--) {
    const next = ids[i];
    if (used + 1 + next.length > MAX_REFERENCES_CHARS) break;
    tail.unshift(next);
    used += 1 + next.length;
  }
  return tail.length ? `${first} ${tail.join(" ")}` : first.slice(0, MAX_REFERENCES_CHARS);
}
function replySubject(original: string | undefined): string | undefined {
  if (!original?.trim()) return undefined;
  return /^re:/i.test(original.trim()) ? original.trim() : `Re: ${original.trim()}`;
}

export const gmail: Provider = {
  id: "gmail",
  direct: true,
  server: (account) => serverName("gmail", account),
  approval: "review",
  toolClasses: {
    list_threads: { operation: "read" },
    get_thread: { operation: "read", conversationArg: "threadId" },
    list_messages: { operation: "read" },
    get_message: { operation: "read" },
    download_attachment: { operation: "read", conversationArg: "threadId" },
    send_message: { operation: "send", conversationArg: "threadId" },
    create_draft: { operation: "draft", conversationArg: "threadId" },
    modify_thread_labels: {
      operation: "labels",
      conversationArg: "threadId",
      block: (args) => validateModifyArgs(args, "threadId"),
      operationsFor: modifyOperations,
    },
    modify_message_labels: {
      operation: "labels",
      block: (args) => validateModifyArgs(args, "messageId"),
      operationsFor: modifyOperations,
    },
  },

  async listConversations(call, q) {
    const query = [q.query, q.unreadOnly ? "is:unread" : undefined].filter(Boolean).join(" ");
    const res = record(await call("list_threads", { q: query || undefined, maxResults: Math.min(q.limit, MAX_PAGE), pageToken: q.cursor }));
    const stubIds = records(res, "threads").map((t) => String(t.id ?? "")).filter(Boolean);
    const fullThreads = await mapParallel(stubIds, (threadId) =>
      call("get_thread", { threadId, format: "metadata", metadataHeaders: ["Subject", "From", "Date"] }).then(record),
    );
    const notes = q.query ? ["Gmail matches the query against whole emails, with its search operators."] : undefined;
    return { items: fullThreads.map(toConversation), nextCursor: str(res.nextPageToken), source: "live", notes };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("A Gmail conversation is already one thread: pass its id as conversationId and leave out threadId.");
    const page = pageCursor(q.cursor);
    const thread = record(await call("get_thread", { threadId: q.conversationId, format: "full" }));
    const messages = records(thread, "messages").map(parseGmailMessage);
    const all = newestFirst(messages).filter((m) => inRange(m, q.after, q.before));
    const items = all.slice(page * q.limit, (page + 1) * q.limit);
    return { items, nextCursor: (page + 1) * q.limit < all.length ? String(page + 1) : undefined, source: "live" };
  },

  async search(call, q) {
    const query = [q.query, timeOperator("after", q.after), timeOperator("before", q.before)].filter(Boolean).join(" ");
    const res = record(await call("list_messages", { q: query || undefined, maxResults: Math.min(q.limit, MAX_PAGE), pageToken: q.cursor }));
    const stubs = records(res, "messages").filter((m) => !q.conversationId || String(m.threadId ?? "") === q.conversationId);
    const read = await mapParallel(stubs, (m) => call("get_message", { messageId: String(m.id), format: "full" }).then((raw) => parseGmailMessage(record(raw))));
    const items = newestFirst(read.filter((m) => inRange(m, q.after, q.before)));
    const notes = q.conversationId ? ["Gmail cannot search inside one thread, so each page of results is filtered: follow nextCursor for more."] : undefined;
    return { items, nextCursor: str(res.nextPageToken), source: "live", notes };
  },

  async send(call, r) {
    if (r.sendAt) throw unsupported("Gmail does not support scheduled messages.");
    if (r.attachment !== undefined && r.attachments !== undefined) {
      throw new MessagingError("invalid_request", "Pass either attachment or attachments for Gmail, not both.");
    }
    const attachments = r.attachments !== undefined ? r.attachments : r.attachment !== undefined ? [r.attachment] : undefined;
    if (attachments !== undefined && attachments.length === 0) {
      throw new MessagingError("invalid_request", "attachments must contain at least one file name from the Gmail outbox.");
    }
    if (!r.to?.length) throw new MessagingError("invalid_request", "Gmail needs to: the recipients' email addresses.");
    const args: Record<string, unknown> = { to: r.to, cc: r.cc, bcc: r.bcc, subject: r.subject, body: r.text, ...(attachments ? { attachments } : {}) };
    if (r.conversationId || r.replyTo) {
      if (!r.conversationId) throw new MessagingError("invalid_request", "A Gmail reply needs conversationId: the thread to reply in.");
      let answered: Record<string, unknown>;
      if (r.replyTo) {
        answered = record(await call("get_message", { messageId: r.replyTo, format: "metadata", metadataHeaders: ["Message-ID", "References", "Subject"] }));
        if (String(answered.threadId ?? "") !== r.conversationId) {
          throw new MessagingError("invalid_request", "replyTo does not belong to this Gmail thread.");
        }
      } else {
        const thread = record(await call("get_thread", { threadId: r.conversationId, format: "metadata", metadataHeaders: ["Message-ID", "References", "Subject"] }));
        const msgs = records(thread, "messages");
        if (!msgs.length) throw new MessagingError("invalid_request", "This Gmail thread has no messages to reply to.");
        answered = msgs[msgs.length - 1];
      }
      const messageIdHeader = mimeHeader(answered.payload, "Message-ID");
      const existingRefs = mimeHeader(answered.payload, "References");
      const references = buildReferences(existingRefs, messageIdHeader);
      args.threadId = r.conversationId;
      if (str(answered.id)) args.replyToMessageId = str(answered.id);
      if (messageIdHeader) args.inReplyTo = messageIdHeader;
      if (references) args.references = references;
      if (args.subject === undefined) args.subject = replySubject(mimeHeader(answered.payload, "Subject"));
    }
    if (r.mode === "draft") {
      const draft = record(await call("create_draft", args));
      return { status: "draft", id: str(draft.id) };
    }
    const sent = record(await call("send_message", args));
    return { status: "sent", id: str(sent.id) };
  },

  async downloadAttachment(call, r) {
    if (!r.conversationId.trim() || !r.messageId.trim()) {
      throw new MessagingError("invalid_request", "Gmail needs conversationId and messageId to download an attachment.");
    }
    const raw = record(await call("get_message", { messageId: r.messageId, format: "full" }));
    if (String(raw.threadId ?? "") !== r.conversationId) {
      throw new MessagingError("invalid_request", "messageId does not belong to this Gmail thread.");
    }
    const attachments = gmailAttachments(raw.payload);
    // Match by stable partId first, then fresh attachmentId (Gmail can rotate attachmentId between messages.get calls).
    const chosen = r.attachmentId
      ? attachments.find((a) => a.partId === r.attachmentId || a.attachmentId === r.attachmentId)
      : attachments.length === 1
        ? attachments[0]
        : undefined;
    if (!chosen) {
      throw new MessagingError(
        "invalid_request",
        r.attachmentId
          ? "That attachmentId was not found on this Gmail message."
          : attachments.length === 0
            ? "This Gmail message has no downloadable attachments."
            : "This Gmail message has multiple attachments: pass attachmentId.",
      );
    }
    const file = record(
      await call("download_attachment", {
        threadId: r.conversationId,
        messageId: r.messageId,
        attachmentId: chosen.attachmentId,
        filename: chosen.name,
        mime: chosen.mime,
      }),
    );
    return { path: String(file.path), name: str(file.name), mime: str(file.mime), size: num(file.size) };
  },

  async markRead(call, ref) {
    if (!ref.conversationId.trim()) throw new MessagingError("invalid_request", "Gmail needs conversationId: the thread to mark as read.");
    if (ref.messageId !== undefined) {
      if (!ref.messageId.trim()) throw new MessagingError("invalid_request", "messageId must be a non-empty Gmail message ID.");
      const meta = record(await call("get_message", { messageId: ref.messageId, format: "metadata" }));
      if (String(meta.threadId ?? "") !== ref.conversationId) {
        throw new MessagingError("invalid_request", "messageId does not belong to this Gmail thread.");
      }
      await call("modify_message_labels", { messageId: ref.messageId, removeLabelIds: ["UNREAD"] });
      return;
    }
    await call("modify_thread_labels", { threadId: ref.conversationId, removeLabelIds: ["UNREAD"] });
  },
};
