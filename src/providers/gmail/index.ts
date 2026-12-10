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

const key = (call: Call, id: string) => `${call.server ?? ""}\0${id}`;

function remember(call: Call, threadId: string, known: KnownThread): void {
  threads.delete(key(call, threadId));
  threads.set(key(call, threadId), known);
  if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value!);
}

/**
 * Only Google's JSON-RPC refusal that asks for form elicitation (code -32021) counts as "nothing was sent";
 * any other failure keeps the provider's own, possibly uncertain, message.
 */
export function isElicitationRefusal(text: string): boolean {
  const start = text.indexOf("{");
  if (start < 0) return false;
  try {
    const body = JSON.parse(text.slice(start)) as { error?: { code?: unknown; data?: { requiredCapabilities?: { elicitation?: { form?: unknown } } } } };
    const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
    const elicitation = body.error?.data?.requiredCapabilities?.elicitation;
    return body.error?.code === -32021 && isObject(elicitation) && isObject(elicitation!.form);
  } catch {
    return false;
  }
}

/** Returns true when `messageId` was listed for `threadId` in this mailbox during the current session. */
export function isKnownThreadMessage(server: string, threadId: string, messageId: string): boolean {
  return threads.get(`${server}\0${threadId}`)?.ids.includes(messageId) ?? false;
}

/** Forgets what was read from a mailbox, when its server is unregistered. */
export function forgetMailbox(server: string): void {
  for (const k of threads.keys()) if (k.startsWith(`${server}\0`)) threads.delete(k);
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

function omittedNote(result: Record<string, unknown>): string | undefined {
  const omitted = result.omittedContent;
  if (!omitted || typeof omitted !== "object" || Array.isArray(omitted)) return undefined;
  const raw = (omitted as Record<string, unknown>).omittedReasonCounts;
  if (!Array.isArray(raw)) return undefined;
  const counts = raw
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    .map((entry) => ({ count: num(entry.omittedCount), reason: str(entry.reason)?.trim() || "unknown reason" }))
    .filter((entry): entry is { count: number; reason: string } => entry.count !== undefined && Number.isInteger(entry.count) && entry.count > 0);
  if (!counts.length) return undefined;
  const total = counts.reduce((sum, entry) => sum + entry.count, 0);
  const details = counts.map((entry) => `${entry.count} ${entry.reason}`).join(", ");
  return `Google's Gmail MCP server omitted ${total} matching thread${total === 1 ? "" : "s"} from this page due to its security/DLP filters (${details}); omitted threads cannot be retrieved through Gmail MCP.`;
}

async function searchThreads(call: Call, query: string, limit: number, pageToken: string | undefined) {
  const result = record(await call("search_threads", { query: query || undefined, pageSize: Math.min(limit, MAX_PAGE), pageToken, view: "THREAD_VIEW_MINIMAL" }));
  return { found: records(result, "threads"), nextPageToken: str(result.nextPageToken), omitted: call.restricted ? undefined : omittedNote(result) };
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

const FORBIDDEN_LABELS = new Set(["TRASH", "SPAM"]);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isLabelList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isNonEmptyString);
const isUnreadLabel = (id: string) => id.trim().toUpperCase() === "UNREAD";
const hasForbiddenLabel = (ids: string[]) => ids.some((id) => FORBIDDEN_LABELS.has(id.trim().toUpperCase()));

function unknownKey(args: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length ? `Unsupported field(s) for Gmail label tool: ${extra.join(", ")}.` : undefined;
}

function validateThreadLabelArgs(args: Record<string, unknown>, adding: boolean): string | undefined {
  const extra = unknownKey(args, ["threadId", "labelIds"]);
  if (extra) return extra;
  if (!isNonEmptyString(args.threadId)) return "threadId must be a non-empty string.";
  if (!isLabelList(args.labelIds) || !args.labelIds.length) return "labelIds must be a non-empty array of non-empty label IDs.";
  if (adding && hasForbiddenLabel(args.labelIds)) return "Adding TRASH or SPAM labels is blocked by pi-messaging-bridge.";
  return undefined;
}

function validateMessageLabelArgs(args: Record<string, unknown>): string | undefined {
  const extra = unknownKey(args, ["messageId", "addLabelIds", "removeLabelIds"]);
  if (extra) return extra;
  if (!isNonEmptyString(args.messageId)) return "messageId must be a non-empty string.";
  const add = args.addLabelIds;
  const remove = args.removeLabelIds;
  if (add !== undefined && !isLabelList(add)) return "addLabelIds must be an array of non-empty label IDs.";
  if (remove !== undefined && !isLabelList(remove)) return "removeLabelIds must be an array of non-empty label IDs.";
  if (!(add?.length || remove?.length)) return "update_message_labels requires at least one label in addLabelIds or removeLabelIds.";
  if (add && hasForbiddenLabel(add)) return "Adding TRASH or SPAM labels is blocked by pi-messaging-bridge.";
  return undefined;
}

function removeLabelOps(remove: unknown, add?: unknown): ("mark_read" | "labels")[] {
  const removed = isLabelList(remove) ? remove : [];
  const added = isLabelList(add) ? add : [];
  const ops: ("mark_read" | "labels")[] = [];
  if (removed.some(isUnreadLabel)) ops.push("mark_read");
  if (added.length > 0 || removed.some((id) => !isUnreadLabel(id))) ops.push("labels");
  return ops.length ? ops : ["labels"];
}

export const gmail: Provider = {
  id: "gmail",
  server: (account) => serverName("gmail", account),
  approval: "review",
  // Everything else (reply, forward, update_draft, trash, spam, filters, get_thread, create/delete label) is blocked.
  toolClasses: {
    search_threads: { operation: "read" },
    get_message: { operation: "read" },
    list_labels: { operation: "read" },
    list_drafts: { operation: "read" },
    get_draft: { operation: "read" },
    create_draft: { operation: "draft", quotesArg: "replyToMessageId" },
    send_message: { operation: "send" },
    label_thread: { operation: "labels", conversationArg: "threadId", block: (args) => validateThreadLabelArgs(args, true) },
    unlabel_thread: {
      operation: "labels",
      conversationArg: "threadId",
      block: (args) => validateThreadLabelArgs(args, false),
      operationsFor: (args) => removeLabelOps(args.labelIds),
    },
    update_message_labels: {
      operation: "labels",
      block: (args) => validateMessageLabelArgs(args),
      operationsFor: (args) => removeLabelOps(args.removeLabelIds, args.addLabelIds),
    },
  },

  async listConversations(call, q) {
    const query = [q.query, q.unreadOnly ? "is:unread" : undefined].filter(Boolean).join(" ");
    const { found, nextPageToken, omitted } = await searchThreads(call, query, q.limit, q.cursor);
    const notes = [
      q.query ? "Gmail matches the query against whole emails, with its search operators." : undefined,
      omitted,
    ].filter((n): n is string => Boolean(n));
    return { items: found.map((t) => toConversation(call, t)), nextCursor: nextPageToken, source: "live", notes: notes.length ? notes : undefined };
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
    const { found, nextPageToken, omitted } = await searchThreads(call, query, q.limit, position.token);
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
    if (omitted) notes.push(omitted);
    if (q.conversationId) notes.push("Gmail cannot search inside one thread, so each page of results is filtered: follow nextCursor for more.");
    return { items, nextCursor, source: "live", notes };
  },

  async send(call, r) {
    if (r.attachment) throw unsupported("Gmail attachments are not supported yet: send the text only.");
    if (!r.to?.length) throw new MessagingError("invalid_request", "Gmail needs to: the recipients' email addresses.");
    const args = { to: r.to, cc: r.cc, bcc: r.bcc, subject: r.subject, body: r.text };
    if (r.conversationId || r.replyTo) {
      // Google sends to other people only after a confirmation Pi cannot show, and its replies quote the
      // answered message: a reply is a draft the user checks and sends from Gmail (spike S7).
      if (r.mode !== "draft") {
        throw unsupported("Gmail replies in a thread can only be drafts: use mode draft, and the user checks and sends the draft from Gmail.");
      }
      if (!r.conversationId) throw new MessagingError("invalid_request", "A Gmail reply needs conversationId: the thread to reply in.");
      const known = threads.get(key(call, r.conversationId));
      if (!known?.ids.length) {
        throw new MessagingError("invalid_request", "Find this Gmail thread with messaging_list_conversations or messaging_search first, then reply in it.");
      }
      if (r.replyTo && !known.ids.includes(r.replyTo)) {
        throw new MessagingError("invalid_request", "replyTo must be the id of a message of this thread, as listed by messaging_get_messages.");
      }
      // search_threads lists a thread's message IDs oldest first: by default the reply answers the newest one.
      const replyToMessageId = r.replyTo ?? known.ids[known.ids.length - 1];
      // The quote comes from this message: it must still belong to the thread the read allowlist was checked against.
      const meta = record(await call("get_message", { messageId: replyToMessageId, messageFormat: "METADATA_ONLY" }));
      if (str(meta.threadId) !== r.conversationId) {
        threads.delete(key(call, r.conversationId));
        throw new MessagingError("invalid_request", "This Gmail thread changed since it was found: find it again with messaging_list_conversations or messaging_search.");
      }
      const draft = record(await call("create_draft", { ...args, replyToMessageId }));
      return {
        status: "draft",
        id: str(draft.id),
        viewUrl: str(draft.viewUrl),
        note: "Saved as a draft in this thread, with the answered message quoted below the text. Nothing was sent: the user checks and sends it from Gmail.",
      };
    }
    if (r.mode === "draft") return { status: "draft", id: str(record(await call("create_draft", args)).id) };
    try {
      return { status: "sent", id: str(record(await call("send_message", args)).id) };
    } catch (error) {
      // Google may ask for a form confirmation (MCP elicitation) before a send; Pi cannot show it, and Google sends nothing.
      if (error instanceof MessagingError && isElicitationRefusal(error.message)) {
        throw new MessagingError(
          "unsupported",
          "Gmail asks for a confirmation Pi cannot show before sending this email, so nothing was sent. Create it as a draft instead (mode: draft); the user sends it from Gmail.",
        );
      }
      throw error;
    }
  },

  async markRead(call, ref) {
    if (!ref.conversationId.trim()) throw new MessagingError("invalid_request", "Gmail needs conversationId: the thread to mark as read.");
    if (ref.messageId !== undefined) {
      if (!ref.messageId.trim()) throw new MessagingError("invalid_request", "messageId must be a non-empty Gmail message ID.");
      if (call.restricted) {
        const known = threads.get(key(call, ref.conversationId));
        if (!known?.ids.includes(ref.messageId)) {
          throw new MessagingError("invalid_request", "Find this Gmail thread with messaging_list_conversations or messaging_search first, and pass a messageId listed for it.");
        }
      }
      const meta = record(await call("get_message", { messageId: ref.messageId, messageFormat: "METADATA_ONLY" }));
      if (str(meta.threadId) !== ref.conversationId) {
        threads.delete(key(call, ref.conversationId));
        throw new MessagingError("invalid_request", "messageId does not belong to this Gmail thread.");
      }
    }
    try {
      if (ref.messageId !== undefined) {
        await call("update_message_labels", { messageId: ref.messageId, removeLabelIds: ["UNREAD"] });
      } else {
        await call("unlabel_thread", { threadId: ref.conversationId, labelIds: ["UNREAD"] });
      }
    } catch (error) {
      if (error instanceof MessagingError && isElicitationRefusal(error.message)) {
        throw new MessagingError("unsupported", "Gmail asks for a confirmation Pi cannot show before marking this as read, so nothing was changed.");
      }
      throw error;
    }
  },
};
