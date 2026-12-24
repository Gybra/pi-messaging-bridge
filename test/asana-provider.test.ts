import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingError } from "../src/errors.ts";
import { asana, forgetWorkspace, knownTask } from "../src/providers/asana/index.ts";
import type { Call } from "../src/types/provider.ts";

// Fictional workspace fixtures shaped like Asana's official MCP server V2 structuredContent.
const ME = { data: { gid: "1001", name: "Ada Lovelace", email: "ada@example.com", workspaces: [{ gid: "9001" }] } };
const TASK_1 = {
  gid: "2001",
  name: "Ship release 0.3",
  notes: "Checklist for 0.3",
  completed: false,
  due_on: "2026-12-20",
  created_at: "2026-12-01T09:00:00Z",
  modified_at: "2026-12-05T12:00:00Z",
  created_by: { gid: "1002", name: "Grace Hopper" },
  assignee: { gid: "1001", name: "Ada Lovelace" },
  projects: [{ gid: "3001", name: "Core" }, { gid: "3002", name: "Q4" }],
  permalink_url: "https://app.asana.com/0/3001/2001",
};
const TASK_2 = {
  gid: "2002",
  name: "Review billing",
  notes: "Check invoice totals",
  completed: false,
  due_on: "2026-12-22",
  created_at: "2026-12-02T09:00:00Z",
  modified_at: "2026-12-06T12:00:00Z",
  assignee: { gid: "1002", name: "Grace Hopper" },
  projects: [{ gid: "3001", name: "Core" }],
};
const STORIES_1 = [
  { gid: "4001", type: "system", resource_subtype: "assigned", created_at: "2026-12-01T09:05:00Z", created_by: { gid: "1002", name: "Grace Hopper" }, text: "Grace assigned to Ada" },
  { gid: "4004", type: "comment", resource_subtype: "sticker_added", created_at: "2026-12-03T10:00:00Z", created_by: { gid: "1002", name: "Grace Hopper" }, text: "thumbs_up" },
  { gid: "4002", type: "comment", resource_subtype: "comment_added", created_at: "2026-12-02T10:00:00Z", created_by: { gid: "1002", name: "Grace Hopper" }, text: "Looks ready" },
  { gid: "4003", type: "comment", resource_subtype: "comment_added", created_at: "2026-12-04T15:00:00Z", created_by: { gid: "1001", name: "Ada Lovelace" }, text: "Shipped staging", is_pinned: true },
];
const NOTIFICATIONS = {
  data: [
    { gid: "5001", is_read: true, created_at: "2026-12-05T08:00:00Z", created_by: { gid: "1002", name: "Grace Hopper" }, story_resource_subtype: "comment_added", work_objects: [{ gid: "2002", name: "Review billing", resource_type: "task" }] },
    {
      gid: "5002",
      is_read: false,
      created_at: "2026-12-06T09:00:00Z",
      created_by: { gid: "1002", name: "Grace Hopper" },
      story_resource_subtype: "at_mention",
      work_objects: [
        { gid: "3001", name: "Core", resource_type: "project" },
        { gid: "3999", name: "Unknown object without type" },
        { gid: "2001", name: "Ship release 0.3", resource_type: "task" },
        { gid: "2002", name: "Review billing", resource_type: "task" },
      ],
    },
    { gid: "5003", is_read: false, created_at: "2026-12-05T09:00:00Z", created_by: { gid: "1002", name: "Grace Hopper" }, story_resource_subtype: "comment_added", work_objects: [{ gid: "2001", name: "Ship release 0.3", resource_type: "task" }] },
  ],
  next_page: { offset: "NEXT_NOTIF" },
};

function fakeCall(server = "asana", overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  const fn = async (tool: string, args: Record<string, unknown>) => {
    calls.push([tool, Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))]);
    if (overrides[tool]) return overrides[tool](args);
    if (tool === "get_me") return ME;
    if (tool === "get_my_tasks") return { data: [TASK_1, TASK_2], next_page: { offset: "NEXT_TASKS" } };
    if (tool === "get_notifications") return NOTIFICATIONS;
    if (tool === "get_task") return { data: args.task_id === "2001" ? TASK_1 : TASK_2 };
    if (tool === "get_task_stories") return { data: STORIES_1 };
    if (tool === "search_tasks") return { data: [TASK_1] };
    if (tool === "search_objects") {
      return args.resource_type === "user"
        ? { data: [{ gid: "1002", name: "Grace Hopper", email: "grace@example.com" }] }
        : { data: [TASK_2] };
    }
    if (tool === "add_comment") return { data: { gid: "4999", text: args.text } };
    throw new Error(`unexpected ${tool}`);
  };
  const call: Call = Object.assign(fn, { server });
  return { call, calls };
}

const code = async (promise: Promise<unknown>) => promise.then(() => "none", (e: MessagingError) => e.code);

test("only read tools and add_comment are supported; every other Asana write, preview and confirm tool is blocked", () => {
  const writes = Object.entries(asana.toolClasses).filter(([, c]) => c.operation !== "read").map(([name, c]) => `${name}:${c.operation}`);
  assert.deepEqual(writes, ["add_comment:send"]);
  for (const blocked of [
    "create_tasks",
    "update_tasks",
    "delete_task",
    "create_task_from_template",
    "create_project",
    "update_project",
    "create_project_from_template",
    "create_project_status_update",
    "update_notifications",
    "create_records",
    "update_records",
    "add_record_comment",
    "delete_record",
    "create_table",
    "update_table",
    "log_widget_event",
    "create_task_preview_v4",
    "create_task_confirm",
    "save_task_changes_confirm",
    "search_tasks_preview",
    "create_project_preview_v3",
    "create_project_confirm",
    "create_project_confirm_populate",
    "save_project_changes_confirm",
    "get_project_internal",
    "search_objects_internal",
  ]) {
    assert.equal(asana.toolClasses[blocked], undefined, blocked);
  }
  assert.equal(asana.toolClasses.get_task.conversationArg, undefined, "raw get_task blocked when readFrom is set (subtasks)");
  assert.equal(asana.toolClasses.get_task_stories.conversationArg, undefined, "raw get_task_stories blocked when readFrom is set (task_ids)");
  assert.equal(asana.toolClasses.add_comment.conversationArg, "task_id");
  assert.equal(asana.server("default"), "asana");
  assert.equal(asana.server("acme"), "asana-acme");
});

test("listConversations reads assigned tasks, unread Inbox notifications or object name search", async () => {
  const { call, calls } = fakeCall("asana-list");
  const my = await asana.listConversations!(call, { limit: 20 });
  assert.equal(calls[0][0], "get_my_tasks");
  assert.equal(calls[0][1].completed_since, "now");
  assert.deepEqual(my.items.map((c) => [c.id, c.kind, c.name]), [
    ["2001", "task", "Ship release 0.3"],
    ["2002", "task", "Review billing"],
  ]);
  assert.deepEqual(my.items[0].extra?.projects, ["Core", "Q4"]);
  assert.equal(my.nextCursor, "NEXT_TASKS");
  assert.deepEqual(knownTask("asana-list", "2001"), { name: "Ship release 0.3", projects: ["Core", "Q4"] });

  const unread1 = await asana.listConversations!(call, { unreadOnly: true, limit: 1 });
  assert.deepEqual(calls[1], ["get_notifications", { limit: 1 }]);
  assert.deepEqual(unread1.items.map((c) => [c.id, c.unreadCount]), [["2001", undefined]], "projects dropped, limit honored, no fake unreadCount");
  assert.equal(unread1.nextCursor, "1:", "overflow stays in cursor before advancing offset");
  const unread2 = await asana.listConversations!(call, { unreadOnly: true, limit: 1, cursor: unread1.nextCursor });
  assert.deepEqual(unread2.items.map((c) => c.id), ["2002"], "second task from same notification page is not lost");
  assert.equal(unread2.nextCursor, "0:NEXT_NOTIF");

  const named = await asana.listConversations!(call, { query: "billing", limit: 10 });
  assert.equal(calls[3][0], "search_objects");
  assert.equal(calls[3][1].resource_type, "task");
  assert.deepEqual(named.items.map((c) => c.id), ["2002"]);
  assert.equal(await code(asana.listConversations!(call, { query: "billing", cursor: "X", limit: 10 })), "invalid_request");
  forgetWorkspace("asana-list");
  assert.equal(knownTask("asana-list", "2001"), undefined);
});

test("getMessages returns task description and human comments newest first, follows story pages and attributes creator not assignee", async () => {
  const paged = fakeCall("asana-msgs", {
    get_task_stories: (args) =>
      args.offset === "PAGE2"
        ? { data: [STORIES_1[2]] }
        : { data: [STORIES_1[0], STORIES_1[1], STORIES_1[3]], next_page: { offset: "PAGE2" } },
  });
  const first = await asana.getMessages!(paged.call, { conversationId: "2001", limit: 2 });
  assert.equal(paged.calls.filter(([t]) => t === "get_task_stories").length, 2, "follows story next_page.offset");
  assert.deepEqual(first.items.map((m) => [m.id, m.text, m.outgoing]), [
    ["4003", "Shipped staging", true],
    ["4002", "Looks ready", false],
  ]);
  assert.equal(first.items[0].extra?.isPinned, true);
  assert.equal(first.nextCursor, "1");
  const second = await asana.getMessages!(paged.call, { conversationId: "2001", limit: 2, cursor: "1" });
  assert.deepEqual(second.items.map((m) => [m.id, m.text, m.extra?.kind, m.from.id, m.outgoing]), [
    ["2001", "Checklist for 0.3", "task_description", "1002", false],
  ], "description attributed to creator, not assignee");
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual(knownTask("asana-msgs", "2001"), { name: "Ship release 0.3", projects: ["Core", "Q4"] });

  const filtered = await asana.getMessages!(paged.call, { conversationId: "2001", after: "2026-12-02T00:00:00Z", before: "2026-12-03T00:00:00Z", limit: 10 });
  assert.deepEqual(filtered.items.map((m) => m.id), ["4002"]);

  assert.equal(await code(asana.getMessages!(paged.call, { conversationId: "2001", threadId: "t1", limit: 5 })), "unsupported");
  assert.equal(await code(asana.getMessages!(paged.call, { conversationId: "not-a-gid", limit: 5 })), "invalid_request");
  assert.equal(await code(asana.getMessages!(paged.call, { conversationId: "2001", cursor: "bad", limit: 5 })), "invalid_request");
  forgetWorkspace("asana-msgs");
});

test("search uses search_tasks, falls back to search_objects on non-Premium workspaces, and searches inside one task", async () => {
  const { call, calls } = fakeCall("asana-search");
  const found = await asana.search!(call, { query: "release", after: "2026-12-01T00:00:00Z", limit: 5 });
  const searchCall = calls.find(([t]) => t === "search_tasks");
  assert.ok(searchCall, "search_tasks called");
  assert.equal(searchCall[1].text, "release");
  assert.equal(searchCall[1].modified_at_after, "2026-12-01T00:00:00Z");
  assert.deepEqual(found.items.map((m) => [m.id, m.from.id, m.outgoing]), [["2001", "1002", false]], "search attributes creator, not assignee");

  const free = fakeCall("asana-free", {
    search_tasks: () => {
      throw new Error("402 Payment Required: Premium required for search_tasks");
    },
    search_objects: () => ({ data: [{ ...TASK_2, created_by: { gid: "1001", name: "Ada Lovelace" } }] }),
  });
  const fallback = await asana.search!(free.call, { query: "billing", limit: 5 });
  assert.deepEqual(fallback.items.map((m) => [m.id, m.from.id, m.outgoing]), [["2002", "1001", true]], "fallback search also attributes creator");
  assert.match(fallback.notes![0], /Asana Premium/);

  const inTask = await asana.search!(call, { query: "staging", conversationId: "2001", limit: 5 });
  assert.deepEqual(inTask.items.map((m) => m.id), ["4003"]);
  assert.equal(await code(asana.search!(call, { query: "x", after: "yesterday", limit: 1 })), "invalid_request");
  assert.equal(await code(asana.search!(call, { query: "x", cursor: "1", limit: 1 })), "invalid_request");
  forgetWorkspace("asana-search");
  forgetWorkspace("asana-free");
});

test("repeated story offsets and 1001-message histories report truncation and accept four-digit page cursors", async () => {
  // Stalled/repeated offset breaks, deduplicates stories, and warns that history is partial.
  const stalled = fakeCall("asana-stalled", {
    get_task_stories: () => ({ data: [STORIES_1[2]], next_page: { offset: "STUCK" } }),
  });
  const partialHistory = await asana.getMessages!(stalled.call, { conversationId: "2001", limit: 10 });
  assert.equal(partialHistory.items.filter((m) => m.id === "4002").length, 1, "duplicate story dropped");
  assert.match(partialHistory.notes?.[0] ?? "", /most recent comment pages/);
  const partialSearch = await asana.search!(stalled.call, { query: "ready", conversationId: "2001", limit: 10 });
  assert.match(partialSearch.notes?.[0] ?? "", /most recent comment pages/);
  forgetWorkspace("asana-stalled");

  // 10 pages x 100 comments + 1 description = 1001 messages; cursor "1000" is accepted.
  const huge = fakeCall("asana-huge", {
    get_task_stories: (args) => {
      const page = args.offset ? Number(args.offset) : 0;
      const base = page * 100;
      const data = Array.from({ length: 100 }, (_, i) => ({
        gid: String(10000 + base + i),
        type: "comment",
        resource_subtype: "comment_added",
        created_at: new Date(Date.UTC(2026, 11, 10, 0, 0, 0) - (base + i) * 1000).toISOString(),
        created_by: { gid: "1002", name: "Grace Hopper" },
        text: `Comment ${base + i}`,
      }));
      return { data, next_page: page < 10 ? { offset: String(page + 1) } : undefined };
    },
  });
  const p999 = await asana.getMessages!(huge.call, { conversationId: "2001", limit: 1, cursor: "999" });
  assert.equal(p999.nextCursor, "1000");
  assert.match(p999.notes?.[0] ?? "", /most recent comment pages/);
  const p1000 = await asana.getMessages!(huge.call, { conversationId: "2001", limit: 1, cursor: p999.nextCursor });
  assert.equal(p1000.items[0].id, "2001", "1001st message (description) is reachable");
  assert.equal(p1000.nextCursor, undefined);
  forgetWorkspace("asana-huge");
});

test("listContacts finds workspace users through search_objects", async () => {
  const { call, calls } = fakeCall();
  const page = await asana.listContacts!(call, { query: "Grace", limit: 10 });
  assert.equal(calls[0][0], "search_objects");
  assert.equal(calls[0][1].resource_type, "user");
  assert.deepEqual(page.items, [{ id: "1002", name: "Grace Hopper", email: "grace@example.com" }]);
});

test("send posts a plain-text comment on a task and refuses drafts, attachments, email fields or bad task IDs", async () => {
  const { call, calls } = fakeCall();
  assert.deepEqual(await asana.send!(call, { conversationId: "2001", text: "Deployed.", mode: "send" }), { status: "sent", id: "4999" });
  assert.deepEqual(calls, [["add_comment", { task_id: "2001", text: "Deployed." }]]);

  const before = calls.length;
  assert.equal(await code(asana.send!(call, { conversationId: "2001", text: "x", mode: "draft" })), "unsupported");
  assert.equal(await code(asana.send!(call, { conversationId: "2001", text: "x", attachment: "a.pdf", mode: "send" })), "unsupported");
  assert.equal(await code(asana.send!(call, { conversationId: "2001", text: "x", attachments: ["a.pdf"], mode: "send" })), "unsupported");
  assert.equal(await code(asana.send!(call, { conversationId: "2001", to: ["a@b.co"], text: "x", mode: "send" })), "unsupported");
  assert.equal(await code(asana.send!(call, { conversationId: "2001", replyTo: "4002", text: "x", mode: "send" })), "unsupported");
  assert.equal(await code(asana.send!(call, { text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(asana.send!(call, { conversationId: "abc", text: "x", mode: "send" })), "invalid_request");
  assert.equal(await code(asana.send!(call, { conversationId: "2001", text: "   ", mode: "send" })), "invalid_request");
  assert.equal(calls.length, before, "refused before calling Asana");
});
