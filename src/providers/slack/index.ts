// Slack through the Slack Web API directly (no MCP server).
// A conversation is a channel, private channel, group DM or 1:1 DM; threads use thread_ts.
import { serverName } from "../../bridges/instance.ts";
import { MessagingError } from "../../errors.ts";
import { slackScheduleProblem } from "../../review.ts";
import type { AttachmentRef, Conversation, DownloadedFile, Message, Participant, ScheduledMessage } from "../../types/messaging.ts";
import type { Call, Provider } from "../../types/provider.ts";
import type { SlackKnownChannel } from "../../types/slack.ts";
import { num, record, records, str, unsupported } from "../bridge.ts";

const MAX_CACHE_ENTRIES = 1000;
const ISO_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

type WorkspaceCache = {
  selfUserId?: string;
  usersLoaded: boolean;
  users: Map<string, Participant>;
  channels: Map<string, SlackKnownChannel>;
  threads: Map<string, string>;
};

const workspaces = new Map<string, WorkspaceCache>();

function cacheFor(server: string | undefined): WorkspaceCache {
  const key = server ?? "slack";
  let cache = workspaces.get(key);
  if (!cache) {
    cache = { usersLoaded: false, users: new Map(), channels: new Map(), threads: new Map() };
    workspaces.set(key, cache);
  }
  return cache;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) map.delete(map.keys().next().value!);
}

/** Returns cached channel display metadata for the TUI send review screen. */
export function knownChannel(server: string, channelId: string): SlackKnownChannel | undefined {
  return workspaces.get(server)?.channels.get(channelId);
}

/** Returns cached user display name for notifications. */
export function knownUser(server: string, userId: string): string | undefined {
  const user = workspaces.get(server)?.users.get(userId);
  return user?.name ?? user?.handle;
}

/** Clears cached workspace state on disconnect or in tests. */
export function forgetSlackWorkspace(server: string): void {
  workspaces.delete(server);
}

/** Converts a Slack timestamp ("1700000100.000200") to ISO-8601. */
function tsToIso(ts: string | undefined): string {
  if (!ts) return new Date(0).toISOString();
  const sec = Number.parseFloat(ts);
  if (!Number.isFinite(sec)) return new Date(0).toISOString();
  return new Date(Math.round(sec * 1000)).toISOString();
}

function isoToTs(value: string | undefined, name: "after" | "before"): string | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MessagingError("invalid_request", `${name} must be an ISO-8601 time or date.`);
  return (ms / 1000).toFixed(6);
}

function parseScheduleTime(value: string): number {
  const trimmed = value.trim();
  if (!ISO_WITH_TZ.test(trimmed)) {
    throw new MessagingError("invalid_request", "sendAt must be an ISO-8601 timestamp with a timezone (for example 2026-12-14T09:00:00Z or 2026-12-14T09:00:00+01:00).");
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new MessagingError("invalid_request", "sendAt is not a valid date/time.");
  }
  const postAt = Math.floor(ms / 1000);
  const problem = slackScheduleProblem(postAt);
  if (problem) throw new MessagingError("invalid_request", problem);
  return postAt;
}

const optRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function toParticipant(raw: Record<string, unknown>): Participant | undefined {
  const id = str(raw.id);
  if (!id) return undefined;
  const profile = optRecord(raw.profile);
  const name = str(raw.real_name) ?? str(profile.real_name) ?? str(profile.display_name) ?? str(raw.name);
  const handle = str(raw.name) ?? str(profile.display_name);
  const email = str(profile.email);
  return { id, ...(name ? { name } : {}), ...(handle ? { handle } : {}), ...(email ? { email } : {}) };
}

async function ensureUsers(call: Call): Promise<Map<string, Participant>> {
  const cache = cacheFor(call.server);
  if (cache.usersLoaded) return cache.users;
  try {
    const raw = record(await call("users.list", { limit: 200 }));
    for (const member of records(raw, "members")) {
      const p = toParticipant(member);
      if (p) remember(cache.users, p.id, p);
    }
    cache.usersLoaded = true;
  } catch {
    // Best-effort name resolution; fall back to raw user IDs if users:read fails.
  }
  return cache.users;
}

async function ensureSelfUserId(call: Call): Promise<string | undefined> {
  const cache = cacheFor(call.server);
  if (cache.selfUserId !== undefined) return cache.selfUserId || undefined;
  try {
    const raw = record(await call("auth.test", {}));
    cache.selfUserId = str(raw.user_id) ?? "";
  } catch {
    cache.selfUserId = "";
  }
  return cache.selfUserId || undefined;
}

function toAttachments(raw: Record<string, unknown>): AttachmentRef[] {
  return records(raw, "files").map((f) => ({
    id: str(f.id),
    name: str(f.name) ?? str(f.title),
    mime: str(f.mimetype),
    size: num(f.size),
  }));
}

function toMessage(conversationId: string, raw: Record<string, unknown>, users: Map<string, Participant>, selfUserId?: string): Message {
  const ts = str(raw.ts) ?? "";
  const threadTs = str(raw.thread_ts);
  const userId = str(raw.user) ?? str(raw.bot_id) ?? "unknown";
  const known = users.get(userId);
  const username = str(raw.username);
  const from: Participant = known ?? { id: userId, ...(username ? { name: username } : {}) };
  const replyCount = num(raw.reply_count);
  return {
    conversationId,
    id: ts,
    ...(threadTs ? { threadId: threadTs } : {}),
    from,
    text: str(raw.text) ?? "",
    sentAt: tsToIso(ts),
    outgoing: Boolean(selfUserId && userId === selfUserId),
    attachments: toAttachments(raw),
    ...(replyCount ? { extra: { replyCount } } : {}),
  };
}

function channelKind(ch: Record<string, unknown>): "direct" | "group" | "channel" {
  if (ch.is_im === true) return "direct";
  if (ch.is_mpim === true) return "group";
  return "channel";
}

function nextCursorOf(raw: Record<string, unknown>): string | undefined {
  const meta = optRecord(raw.response_metadata);
  const next = str(meta.next_cursor);
  return next && next.trim() !== "" ? next : undefined;
}

export const slack: Provider = {
  id: "slack",
  direct: true,
  server: (account) => serverName("slack", account),
  approval: "review",
  toolClasses: {
    "conversations.list": { operation: "read" },
    "conversations.info": { operation: "read", conversationArg: "channel" },
    "conversations.history": { operation: "read", conversationArg: "channel" },
    "conversations.replies": { operation: "read", conversationArg: "channel" },
    "search.messages": { operation: "read" },
    "users.list": { operation: "read" },
    "users.info": { operation: "read" },
    "files.info": { operation: "read" },
    "auth.test": { operation: "read" },
    download_attachment: { operation: "read", conversationArg: "channel" },
    "chat.postMessage": { operation: "send", conversationArg: "channel" },
    "chat.scheduleMessage": { operation: "send", conversationArg: "channel" },
    "chat.scheduledMessages.list": { operation: "read", conversationArg: "channel" },
    "chat.deleteScheduledMessage": { operation: "send", conversationArg: "channel" },
    "conversations.mark": { operation: "mark_read", conversationArg: "channel" },
  },

  async listConversations(call, query) {
    const raw = record(
      await call("conversations.list", {
        types: "public_channel,private_channel,mpim,im",
        exclude_archived: true,
        limit: Math.min(Math.max(query.limit, 1), 200),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    );
    const channels = records(raw, "channels");
    const hasDms = channels.some((c) => c.is_im === true);
    const users = hasDms ? await ensureUsers(call) : cacheFor(call.server).users;
    const cache = cacheFor(call.server);

    const needle = query.query?.trim().toLowerCase();
    const items: Conversation[] = [];
    for (const ch of channels) {
      const id = str(ch.id);
      if (!id) continue;
      const kind = channelKind(ch);
      let name: string;
      if (kind === "direct") {
        const dmUser = str(ch.user);
        const p = dmUser ? users.get(dmUser) : undefined;
        name = p?.name ?? p?.handle ?? dmUser ?? id;
      } else {
        const rawName = str(ch.name) ?? id;
        name = kind === "channel" && !rawName.startsWith("#") ? `#${rawName}` : rawName;
      }
      remember(cache.channels, id, { id, name, kind });
      if (needle && !name.toLowerCase().includes(needle) && !id.toLowerCase().includes(needle)) continue;
      const numMembers = num(ch.num_members);
      items.push({
        id,
        kind,
        name,
        ...(numMembers !== undefined ? { extra: { numMembers, private: ch.is_private === true } } : ch.is_private === true ? { extra: { private: true } } : {}),
      });
    }

    const notes: string[] = [];
    if (query.unreadOnly) {
      notes.push("Slack conversations.list does not expose unread counts for user tokens; returning matching conversations.");
    }
    return {
      items: items.slice(0, query.limit),
      nextCursor: nextCursorOf(raw),
      source: "live",
      ...(notes.length ? { notes } : {}),
    };
  },

  async getMessages(call, query) {
    const [users, selfUserId] = await Promise.all([ensureUsers(call), ensureSelfUserId(call)]);
    const args: Record<string, unknown> = {
      channel: query.conversationId,
      limit: Math.min(Math.max(query.limit, 1), 100),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      ...(query.after ? { oldest: isoToTs(query.after, "after") } : {}),
      ...(query.before ? { latest: isoToTs(query.before, "before") } : {}),
    };
    const raw = query.threadId
      ? record(await call("conversations.replies", { ...args, ts: query.threadId }))
      : record(await call("conversations.history", args));

    const cache = cacheFor(call.server);
    const items = records(raw, "messages")
      .map((m) => {
        const msg = toMessage(query.conversationId, m, users, selfUserId);
        if (msg.id && msg.threadId && msg.threadId !== msg.id) {
          remember(cache.threads, `${query.conversationId}:${msg.id}`, msg.threadId);
        }
        return msg;
      })
      .sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));

    return { items, nextCursor: nextCursorOf(raw), source: "live" };
  },

  async search(call, query) {
    const selfUserId = await ensureSelfUserId(call);
    const pageNum = query.cursor ? Number.parseInt(query.cursor, 10) : 1;
    if (query.cursor !== undefined && (!/^[0-9]{1,4}$/.test(query.cursor) || pageNum < 1)) {
      throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
    }
    const DAY_MS = 24 * 60 * 60 * 1000;
    const parts = [query.query.trim()];
    if (query.after) {
      const ms = Date.parse(query.after);
      if (Number.isNaN(ms)) throw new MessagingError("invalid_request", "after must be an ISO-8601 time or date.");
      // Slack's after: modifier excludes the date it names, so shift back one day and rely on the exact filter below.
      parts.push(`after:${new Date(ms - DAY_MS).toISOString().slice(0, 10)}`);
    }
    if (query.before) {
      const ms = Date.parse(query.before);
      if (Number.isNaN(ms)) throw new MessagingError("invalid_request", "before must be an ISO-8601 time or date.");
      // Slack's before: modifier excludes the date it names, so shift forward one day and rely on the exact filter below.
      parts.push(`before:${new Date(ms + DAY_MS).toISOString().slice(0, 10)}`);
    }

    const raw = record(
      await call("search.messages", {
        query: parts.join(" "),
        sort: "timestamp",
        sort_dir: "desc",
        count: Math.min(Math.max(query.limit, 1), 100),
        page: pageNum,
      }),
    );
    const messagesObj = optRecord(raw.messages);
    const matches = records(messagesObj, "matches");
    const users = cacheFor(call.server).users;
    const afterMs = query.after ? Date.parse(query.after) : undefined;
    const beforeMs = query.before ? Date.parse(query.before) : undefined;

    const items: Message[] = [];
    for (const match of matches) {
      const ch = optRecord(match.channel);
      const channelId = str(ch.id);
      if (!channelId) continue;
      if (query.conversationId && channelId !== query.conversationId) continue;
      const msg = toMessage(channelId, match, users, selfUserId);
      const sentMs = Date.parse(msg.sentAt);
      if (afterMs !== undefined && sentMs < afterMs) continue;
      if (beforeMs !== undefined && sentMs > beforeMs) continue;
      items.push(msg);
    }

    const paging = optRecord(messagesObj.paging);
    const currentPage = num(paging.page) ?? pageNum;
    const totalPages = num(paging.pages) ?? currentPage;
    return {
      items: items.slice(0, query.limit),
      nextCursor: currentPage < totalPages ? String(currentPage + 1) : undefined,
      source: "live",
    };
  },

  async listContacts(call, query) {
    const users = await ensureUsers(call);
    const needle = query.query.trim().toLowerCase();
    const items = [...users.values()]
      .filter((p) => {
        if (!needle) return true;
        return [p.name, p.handle, p.email, p.id].some((field) => field?.toLowerCase().includes(needle));
      })
      .slice(0, query.limit);
    return { items, source: "live" };
  },

  async send(call, request) {
    if (request.mode === "draft") throw unsupported("Slack does not support creating drafts via the Web API.");
    if (request.attachment || request.attachments !== undefined) throw unsupported("Sending Slack attachments is not supported; send plain text instead.");
    if (request.to?.length || request.cc?.length || request.bcc?.length || request.subject) {
      throw unsupported("Slack uses conversationId (channel or DM ID), not email recipients or subject.");
    }
    if (!request.conversationId) throw new MessagingError("invalid_request", "conversationId (Slack channel or DM ID) is required.");
    if (!request.text.trim()) throw new MessagingError("invalid_request", "text must be non-empty.");

    const parentTs = request.replyTo ? cacheFor(call.server).threads.get(`${request.conversationId}:${request.replyTo}`) ?? request.replyTo : undefined;
    const args: Record<string, unknown> = {
      channel: request.conversationId,
      text: request.text,
      ...(parentTs ? { thread_ts: parentTs } : {}),
    };
    if (request.sendAt !== undefined) {
      const postAt = parseScheduleTime(request.sendAt);
      const raw = record(await call("chat.scheduleMessage", { ...args, post_at: postAt }));
      const scheduledPostAt = num(raw.post_at) ?? postAt;
      return {
        status: "scheduled",
        id: str(raw.scheduled_message_id),
        scheduledFor: new Date(scheduledPostAt * 1000).toISOString(),
      };
    }
    const raw = record(await call("chat.postMessage", args));
    return { status: "sent", id: str(raw.ts) };
  },

  async downloadAttachment(call, request) {
    const raw = record(
      await call("download_attachment", {
        channel: request.conversationId,
        messageTs: request.messageId,
        ...(request.attachmentId ? { fileId: request.attachmentId } : {}),
      }),
    );
    return {
      path: str(raw.path) ?? "",
      name: str(raw.name),
      mime: str(raw.mime),
      size: num(raw.size),
    } satisfies DownloadedFile;
  },

  async markRead(call, ref) {
    let ts = ref.messageId;
    if (!ts) {
      const hist = record(await call("conversations.history", { channel: ref.conversationId, limit: 1 }));
      const latest = records(hist, "messages")[0];
      ts = latest ? str(latest.ts) : undefined;
      if (!ts) return;
    }
    await call("conversations.mark", { channel: ref.conversationId, ts });
  },

  async listScheduledMessages(call, query) {
    const raw = record(
      await call("chat.scheduledMessages.list", {
        limit: Math.min(Math.max(query.limit, 1), 100),
        ...(query.conversationId ? { channel: query.conversationId } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    );
    const items: ScheduledMessage[] = records(raw, "scheduled_messages").map((m) => {
      const postAt = num(m.post_at) ?? 0;
      const dateCreated = num(m.date_created);
      return {
        id: str(m.id) ?? "",
        conversationId: str(m.channel_id) ?? query.conversationId ?? "",
        text: str(m.text) ?? "",
        scheduledFor: new Date(postAt * 1000).toISOString(),
        ...(dateCreated !== undefined ? { dateCreated: new Date(dateCreated * 1000).toISOString() } : {}),
      };
    });
    return { items, nextCursor: nextCursorOf(raw), source: "live" };
  },

  async cancelScheduledMessage(call, ref) {
    if (!ref.conversationId.trim()) throw new MessagingError("invalid_request", "conversationId (Slack channel or DM ID) is required.");
    if (!ref.scheduledMessageId.trim()) throw new MessagingError("invalid_request", "scheduledMessageId is required.");
    await call("chat.deleteScheduledMessage", {
      channel: ref.conversationId,
      scheduled_message_id: ref.scheduledMessageId,
    });
  },
};
