// Asana through Asana's official MCP server V2, one server per workspace ("asana", "asana-work").
// A conversation is a task and its messages are its description plus its human comments (stories).
// Asana MCP apps have no OAuth scopes: every write tool except add_comment stays blocked.

import { MessagingError } from "../../errors.ts";
import type { KnownTask } from "../../types/asana.ts";
import type { Conversation, Message, Participant } from "../../types/messaging.ts";
import type { Call, Provider } from "../../types/provider.ts";
import { serverName } from "../../bridges/instance.ts";
import { record, records, str, unsupported } from "../bridge.ts";

// Keeps the authenticated user's GID and recently seen task names/projects per server, so
// outgoing flags and the comment review screen have context without extra calls.
const meByServer = new Map<string, string>();
const tasksByServer = new Map<string, KnownTask>();
const MAX_TASKS = 5000;
const MAX_STORY_PAGES = 10;
const ASANA_GID = /^[0-9]{1,32}$/;
const TASK_FIELDS = "gid,name,completed,due_on,modified_at,assignee.name,projects.name,permalink_url";
const SEARCH_TASK_FIELDS = `${TASK_FIELDS},notes,created_by.gid,created_by.name`;
const OBJECT_TASK_FIELDS = `${TASK_FIELDS},created_by.gid,created_by.name`;

const taskKey = (server: string, id: string) => `${server}\0${id}`;

function rememberTask(call: Call, id: string, info: KnownTask): void {
  if (!call.server || !id || !info.name) return;
  const k = taskKey(call.server, id);
  tasksByServer.delete(k);
  tasksByServer.set(k, info);
  if (tasksByServer.size > MAX_TASKS) tasksByServer.delete(tasksByServer.keys().next().value!);
}

/** Task name and projects remembered from reads in this session, for the comment review screen. */
export function knownTask(server: string, taskId: string): KnownTask | undefined {
  return tasksByServer.get(taskKey(server, taskId));
}

/** Forgets what was cached for a workspace when its server is unregistered. */
export function forgetWorkspace(server: string): void {
  meByServer.delete(server);
  for (const k of tasksByServer.keys()) if (k.startsWith(`${server}\0`)) tasksByServer.delete(k);
}

const dataList = (result: unknown): Record<string, unknown>[] => {
  const rec = record(result);
  return Array.isArray(rec.data) ? records(rec, "data") : [];
};

const dataObject = (result: unknown): Record<string, unknown> => {
  const rec = record(result);
  return typeof rec.data === "object" && rec.data !== null && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : rec;
};

const nextOffset = (result: unknown): string | undefined => {
  const next = record(result).next_page;
  return typeof next === "object" && next !== null ? str((next as Record<string, unknown>).offset) : undefined;
};

const participant = (value: unknown): Participant => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { id: "" };
  const rec = value as Record<string, unknown>;
  return { id: str(rec.gid) ?? "", name: str(rec.name), email: str(rec.email) };
};

const projectNames = (task: Record<string, unknown>): string[] =>
  Array.isArray(task.projects) ? records(task, "projects").map((p) => str(p.name)).filter((n): n is string => Boolean(n)) : [];

function taskExtra(task: Record<string, unknown>): Record<string, unknown> | undefined {
  const projects = projectNames(task);
  const assignee = typeof task.assignee === "object" && task.assignee !== null ? str((task.assignee as Record<string, unknown>).name) ?? str((task.assignee as Record<string, unknown>).gid) : undefined;
  const extra: Record<string, unknown> = {
    ...(typeof task.completed === "boolean" ? { completed: task.completed } : {}),
    ...(str(task.due_on) ? { dueOn: task.due_on } : {}),
    ...(assignee ? { assignee } : {}),
    ...(projects.length ? { projects } : {}),
    ...(str(task.permalink_url) ? { permalinkUrl: task.permalink_url } : {}),
  };
  return Object.keys(extra).length ? extra : undefined;
}

function toConversation(call: Call, task: Record<string, unknown>): Conversation {
  const id = str(task.gid) ?? "";
  const name = str(task.name) ?? "(untitled task)";
  const projects = projectNames(task);
  rememberTask(call, id, { name, projects });
  return {
    id,
    kind: "task",
    name,
    lastActivity: str(task.modified_at),
    extra: taskExtra(task),
  };
}

function parseTime(name: "after" | "before", value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MessagingError("invalid_request", `${name} must be an ISO-8601 time or date.`);
  return ms;
}

const inRange = (sentAt: string, after?: number, before?: number) => {
  const ms = Date.parse(sentAt);
  if (Number.isNaN(ms)) return after === undefined && before === undefined;
  return (after === undefined || ms > after) && (before === undefined || ms < before);
};

const newestFirst = (messages: Message[]) => [...messages].sort((a, b) => (Date.parse(b.sentAt) || 0) - (Date.parse(a.sentAt) || 0));

const pageCursor = (cursor: string | undefined): number => {
  if (!cursor) return 0;
  if (!/^[0-9]{1,5}$/.test(cursor)) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return Number(cursor);
};

const decodeOffsetCursor = (cursor: string | undefined): { skip: number; offset?: string } => {
  if (!cursor) return { skip: 0 };
  const match = /^([0-9]{1,4}):(.*)$/.exec(cursor);
  if (!match) throw new MessagingError("invalid_request", "cursor must be the nextCursor of the previous page.");
  return { skip: Number(match[1]), offset: match[2] || undefined };
};

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

async function currentUserGid(call: Call): Promise<string | undefined> {
  if (call.server && meByServer.has(call.server)) return meByServer.get(call.server);
  try {
    const gid = str(dataObject(await call("get_me", {})).gid);
    if (gid && call.server) meByServer.set(call.server, gid);
    return gid;
  } catch {
    return undefined;
  }
}

async function readTaskMessages(call: Call, taskId: string): Promise<{ messages: Message[]; truncated: boolean }> {
  const [taskRaw, meGid] = await Promise.all([
    call("get_task", { task_id: taskId, include_comments: false, include_subtasks: false }),
    currentUserGid(call),
  ]);
  const stories: Record<string, unknown>[] = [];
  const seenOffsets = new Set<string>();
  const seenStories = new Set<string>();
  let offset: string | undefined;
  let truncated = false;
  for (let page = 0; page < MAX_STORY_PAGES; page++) {
    const batch = await call("get_task_stories", {
      task_id: taskId,
      resource_subtype: "comment_added",
      sort_ascending: false,
      limit: 100,
      ...(offset ? { offset } : {}),
    });
    for (const story of dataList(batch)) {
      const gid = str(story.gid);
      if (gid && seenStories.has(gid)) continue;
      if (gid) seenStories.add(gid);
      stories.push(story);
    }
    const next = nextOffset(batch);
    if (!next) break;
    if (seenOffsets.has(next) || next === offset) {
      truncated = true;
      break;
    }
    seenOffsets.add(next);
    offset = next;
    if (page === MAX_STORY_PAGES - 1) truncated = true;
  }
  const task = dataObject(taskRaw);
  const id = str(task.gid) ?? taskId;
  const name = str(task.name) ?? "(untitled task)";
  rememberTask(call, id, { name, projects: projectNames(task) });
  const messages: Message[] = [];
  const description = str(task.notes) ?? "";
  // Attribute the description to the task creator when present, never to the assignee.
  const creator = participant(task.created_by);
  messages.push({
    conversationId: id,
    id,
    from: creator,
    subject: name,
    text: description || "(no description)",
    sentAt: str(task.created_at) ?? str(task.modified_at) ?? "",
    outgoing: Boolean(meGid && creator.id && creator.id === meGid),
    attachments: [],
    extra: { kind: "task_description", ...(taskExtra(task) ?? {}) },
  });
  for (const story of stories) {
    // Only text comments; ignore system stories and sticker reactions.
    if (story.resource_subtype === "sticker_added") continue;
    if (story.type !== "comment" && story.resource_subtype !== "comment_added") continue;
    const from = participant(story.created_by);
    messages.push({
      conversationId: id,
      id: str(story.gid) ?? "",
      from,
      subject: name,
      text: str(story.text) ?? "",
      sentAt: str(story.created_at) ?? "",
      outgoing: Boolean(meGid && from.id === meGid),
      attachments: [],
      extra: story.is_pinned === true ? { isPinned: true } : undefined,
    });
  }
  return { messages: newestFirst(messages), truncated };
}

const isPremiumError = (error: unknown) => /premium|payment required|402|upgrade/i.test((error as Error)?.message ?? String(error));

export const asana: Provider = {
  id: "asana",
  server: (account) => serverName("asana", account),
  approval: "review",
  // Asana MCP apps have no OAuth scopes: every write, preview and confirm tool stays blocked except add_comment.
  toolClasses: {
    get_me: { operation: "read" },
    get_user: { operation: "read" },
    get_users: { operation: "read" },
    get_teams: { operation: "read" },
    get_projects: { operation: "read" },
    get_project: { operation: "read" },
    get_my_tasks: { operation: "read" },
    get_tasks: { operation: "read" },
    // get_task can expand subtasks and get_task_stories accepts task_ids: require the facade when readFrom is set.
    get_task: { operation: "read" },
    get_task_stories: { operation: "read" },
    get_attachments: { operation: "read", conversationArg: "parent" },
    get_notifications: { operation: "read" },
    search_tasks: { operation: "read" },
    search_objects: { operation: "read" },
    get_portfolios: { operation: "read" },
    get_portfolio: { operation: "read" },
    get_items_for_portfolio: { operation: "read" },
    get_status_overview: { operation: "read" },
    get_workspace_agents: { operation: "read" },
    get_agent: { operation: "read" },
    get_tables: { operation: "read" },
    get_table: { operation: "read" },
    get_records: { operation: "read" },
    get_record: { operation: "read" },
    search_records: { operation: "read" },
    add_comment: { operation: "send", conversationArg: "task_id" },
  },

  async listConversations(call, q) {
    if (q.unreadOnly) {
      const position = decodeOffsetCursor(q.cursor);
      const result = await call("get_notifications", { limit: clamp(q.limit, 1, 100), ...(position.offset ? { offset: position.offset } : {}) });
      const seen = new Set<string>();
      const all: Conversation[] = [];
      const needle = q.query?.toLowerCase();
      for (const n of dataList(result)) {
        if (n.is_read === true) continue;
        const objects = Array.isArray(n.work_objects) ? records(n, "work_objects") : [];
        for (const obj of objects) {
          // Only explicit task objects: projects, portfolios and unknown objects are not task conversations.
          if (obj.resource_type !== "task") continue;
          const id = str(obj.gid);
          const name = str(obj.name) ?? "(untitled task)";
          if (!id || seen.has(id)) continue;
          if (needle && !name.toLowerCase().includes(needle)) continue;
          seen.add(id);
          rememberTask(call, id, { name, projects: [] });
          all.push({
            id,
            kind: "task",
            name,
            lastActivity: str(n.created_at),
            extra: {
              notificationGid: str(n.gid),
              subtype: str(n.story_resource_subtype),
              createdBy: participant(n.created_by).name,
            },
          });
        }
      }
      const end = position.skip + q.limit;
      const items = all.slice(position.skip, end);
      const next = nextOffset(result);
      const nextCursor = end < all.length ? `${end}:${position.offset ?? ""}` : next ? `0:${next}` : undefined;
      return { items, nextCursor, source: "live", notes: ["From Asana Inbox unread notifications."] };
    }
    if (q.query) {
      if (q.cursor) throw new MessagingError("invalid_request", "Asana name search does not support pagination.");
      const result = await call("search_objects", { query: q.query, resource_type: "task", count: clamp(q.limit, 1, 100), opt_fields: TASK_FIELDS });
      return { items: dataList(result).map((t) => toConversation(call, t)), source: "live" };
    }
    const result = await call("get_my_tasks", {
      limit: clamp(q.limit, 1, 100),
      completed_since: "now",
      opt_fields: TASK_FIELDS,
      ...(q.cursor ? { offset: q.cursor } : {}),
    });
    return {
      items: dataList(result).map((t) => toConversation(call, t)),
      nextCursor: nextOffset(result),
      source: "live",
      notes: ["Incomplete tasks assigned to you; pass query to find other tasks, or unreadOnly for Inbox notifications."],
    };
  },

  async getMessages(call, q) {
    if (q.threadId) throw unsupported("An Asana task has a flat list of comments: pass its task GID as conversationId and leave out threadId.");
    if (!ASANA_GID.test(q.conversationId)) throw new MessagingError("invalid_request", "conversationId must be an Asana task GID (digits only).");
    const after = parseTime("after", q.after);
    const before = parseTime("before", q.before);
    const page = pageCursor(q.cursor);
    const { messages, truncated } = await readTaskMessages(call, q.conversationId);
    const all = messages.filter((m) => inRange(m.sentAt, after, before));
    const items = all.slice(page * q.limit, (page + 1) * q.limit);
    const notes = truncated ? ["This task has more comments than Pi reads in one pass: only the most recent comment pages are included."] : undefined;
    return { items, nextCursor: (page + 1) * q.limit < all.length ? String(page + 1) : undefined, source: "live", notes };
  },

  async search(call, q) {
    const after = parseTime("after", q.after);
    const before = parseTime("before", q.before);
    if (q.conversationId) {
      if (!ASANA_GID.test(q.conversationId)) throw new MessagingError("invalid_request", "conversationId must be an Asana task GID (digits only).");
      const page = pageCursor(q.cursor);
      const needle = q.query.toLowerCase();
      const { messages, truncated } = await readTaskMessages(call, q.conversationId);
      const all = messages.filter((m) => inRange(m.sentAt, after, before) && (`${m.subject ?? ""}\n${m.text}`).toLowerCase().includes(needle));
      const items = all.slice(page * q.limit, (page + 1) * q.limit);
      const notes = truncated ? ["This task has more comments than Pi reads in one pass: only the most recent comment pages were searched."] : undefined;
      return { items, nextCursor: (page + 1) * q.limit < all.length ? String(page + 1) : undefined, source: "live", notes };
    }
    if (q.cursor) throw new MessagingError("invalid_request", "Asana task search does not support pagination.");
    const meGid = await currentUserGid(call);
    const toSearchMessage = (t: Record<string, unknown>, includeNotes: boolean): Message => {
      const id = str(t.gid) ?? "";
      const name = str(t.name) ?? "(untitled task)";
      rememberTask(call, id, { name, projects: projectNames(t) });
      const creator = participant(t.created_by);
      return {
        conversationId: id,
        id,
        from: creator,
        subject: name,
        text: (includeNotes ? str(t.notes) : undefined) || name,
        sentAt: str(t.modified_at) ?? "",
        outgoing: Boolean(meGid && creator.id && creator.id === meGid),
        attachments: [],
        extra: taskExtra(t),
      };
    };
    try {
      const result = await call("search_tasks", {
        text: q.query,
        limit: clamp(q.limit, 1, 100),
        opt_fields: SEARCH_TASK_FIELDS,
        ...(q.after ? { modified_at_after: q.after } : {}),
        ...(q.before ? { modified_at_before: q.before } : {}),
      });
      const items = dataList(result).map((t) => toSearchMessage(t, true));
      return { items, source: "live", notes: ["Matching Asana tasks (read one with messaging_get_messages to see its comments)."] };
    } catch (error) {
      if (!isPremiumError(error)) throw error;
      const result = await call("search_objects", { query: q.query, resource_type: "task", count: clamp(q.limit, 1, 100), opt_fields: OBJECT_TASK_FIELDS });
      const items = dataList(result)
        .map((t) => toSearchMessage(t, false))
        .filter((m) => inRange(m.sentAt, after, before));
      return {
        items,
        source: "live",
        notes: ["Fell back to Asana object name search (full-text search_tasks requires Asana Premium)."],
      };
    }
  },

  async listContacts(call, q) {
    const result = await call("search_objects", { query: q.query, resource_type: "user", count: clamp(q.limit, 1, 100), opt_fields: "gid,name,email" });
    return { items: dataList(result).map(participant), source: "live" };
  },

  async send(call, r) {
    if (r.sendAt) throw unsupported("Asana does not support scheduled comments.");
    if (r.attachment || r.attachments !== undefined) throw unsupported("Asana attachments are not supported yet: post a plain-text comment only.");
    if (r.mode === "draft") throw unsupported("Asana has no drafts: post a comment on a task instead.");
    if (r.to?.length || r.cc?.length || r.bcc?.length || r.subject || r.replyTo) {
      throw unsupported("Asana comments take only conversationId (the task GID) and text.");
    }
    if (!r.conversationId || !ASANA_GID.test(r.conversationId)) {
      throw new MessagingError("invalid_request", "Asana needs conversationId: the task GID (digits only) to comment on.");
    }
    if (!r.text.trim()) throw new MessagingError("invalid_request", "Asana comments need non-empty text.");
    const created = dataObject(await call("add_comment", { task_id: r.conversationId, text: r.text }));
    return { status: "sent", id: str(created.gid) };
  },
};
