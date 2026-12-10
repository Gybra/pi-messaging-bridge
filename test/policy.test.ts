import assert from "node:assert/strict";
import test from "node:test";
import { policyBlock } from "../src/policy.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { fakeProvider, reviewProvider, settings } from "./helpers.ts";

const wa = (tool: string, s = settings()) => ({ provider: fakeProvider, account: "default", server: "whatsapp", settings: s, tool });

test("reads are allowed by default, unknown tools never", () => {
  assert.equal(policyBlock(wa("list_chats"), {}, false), undefined);
  assert.match(policyBlock(wa("delete_everything"), {}, false)!, /not supported/);
});

test("sends need the permission, then go to any recipient", () => {
  assert.match(policyBlock(wa("send_message"), { recipient: "123" }, false)!, /Sending is not enabled.*\/messaging\./);
  const allowed = settings({ permissions: ["read", "send"] });
  assert.equal(policyBlock(wa("send_message", allowed), { recipient: "999" }, false), undefined);
  assert.equal(policyBlock(wa("send_message", allowed), { recipient: "123" }, true), undefined);
});

test("review providers' sends pass the policy with the permission; their review comes next", () => {
  const target = (permissions: ("read" | "send")[]) => ({ provider: reviewProvider, account: "acme", server: "asana-acme", settings: settings({ permissions }), tool: "post" });
  assert.match(policyBlock(target(["read"]), {}, false)!, /Sending is not enabled/);
  assert.equal(policyBlock(target(["send"]), {}, false), undefined);
});

test("a read allowlist limits raw calls but leaves facade calls to the facade", () => {
  const limited = settings({ readFrom: ["a@s.whatsapp.net"] });
  assert.match(policyBlock(wa("list_chats", limited), {}, false)!, /limits access/);
  assert.match(policyBlock(wa("list_messages", limited), { chat_jid: "b@s.whatsapp.net" }, false)!, /limits access/);
  assert.equal(policyBlock(wa("list_messages", limited), { chat_jid: "a@s.whatsapp.net" }, false), undefined);
  assert.equal(policyBlock(wa("list_chats", limited), {}, true), undefined);
});

test("a quoted Gmail reply draft needs reading and the facade; a new draft needs neither", () => {
  const target = (s = settings({ permissions: ["read", "draft"] })) => ({ provider: gmail, account: "default", server: "gmail", settings: s, tool: "create_draft" });
  const reply = { to: ["ada@example.com"], body: "x", replyToMessageId: "1a25b4aef756dcf2" };
  assert.match(policyBlock(target(), reply, false)!, /must go through messaging_send/, "raw calls never pick the quoted message");
  assert.equal(policyBlock(target(), reply, true), undefined, "the facade checks the thread itself");
  const draftOnly = settings({ permissions: ["draft"] });
  assert.match(policyBlock(target(draftOnly), reply, true)!, /Reading is not enabled.*quotes/);
  assert.equal(policyBlock(target(draftOnly), { to: ["ada@example.com"], body: "x" }, false), undefined, "a new email quotes nothing");
});

test("Gmail mark_read only allows removing UNREAD; mixed edits need both; malformed inputs and TRASH/SPAM are blocked", () => {
  const gm = (tool: string, s = settings({ permissions: ["mark_read"] })) => ({ provider: gmail, account: "default", server: "gmail", settings: s, tool });

  // mark_read alone allows removing UNREAD (including duplicates) only.
  assert.equal(policyBlock(gm("unlabel_thread"), { threadId: "t1", labelIds: ["UNREAD"] }, false), undefined);
  assert.equal(policyBlock(gm("unlabel_thread"), { threadId: "t1", labelIds: ["UNREAD", "UNREAD"] }, false), undefined);
  assert.equal(policyBlock(gm("update_message_labels"), { messageId: "m1", removeLabelIds: ["UNREAD"] }, false), undefined);
  assert.equal(policyBlock(gm("update_message_labels"), { messageId: "m1", addLabelIds: [], removeLabelIds: ["UNREAD"] }, false), undefined);
  assert.match(policyBlock(gm("unlabel_thread"), { threadId: "t1", labelIds: ["INBOX"] }, false)!, /Changing labels is not enabled/);
  assert.match(policyBlock(gm("unlabel_thread"), { threadId: "t1", labelIds: ["UNREAD", "INBOX"] }, false)!, /Changing labels is not enabled/);
  assert.match(policyBlock(gm("update_message_labels"), { messageId: "m1", addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] }, false)!, /Changing labels is not enabled/);
  assert.match(policyBlock(gm("label_thread"), { threadId: "t1", labelIds: ["STARRED"] }, false)!, /Changing labels is not enabled/);

  // labels alone cannot remove UNREAD (even mixed with another label); mixed edits require both mark_read and labels.
  const withLabels = settings({ permissions: ["labels"] });
  assert.equal(policyBlock(gm("label_thread", withLabels), { threadId: "t1", labelIds: ["STARRED"] }, false), undefined);
  assert.equal(policyBlock(gm("unlabel_thread", withLabels), { threadId: "t1", labelIds: ["INBOX"] }, false), undefined);
  assert.equal(policyBlock(gm("update_message_labels", withLabels), { messageId: "m1", addLabelIds: ["Label_1"] }, false), undefined);
  assert.match(policyBlock(gm("unlabel_thread", withLabels), { threadId: "t1", labelIds: ["UNREAD", "INBOX"] }, false)!, /Marking as read is not enabled/);
  assert.match(policyBlock(gm("update_message_labels", withLabels), { messageId: "m1", addLabelIds: ["STARRED"], removeLabelIds: [" unread "] }, false)!, /Marking as read is not enabled/);
  const both = settings({ permissions: ["mark_read", "labels"] });
  assert.equal(policyBlock(gm("unlabel_thread", both), { threadId: "t1", labelIds: ["UNREAD", "INBOX"] }, false), undefined);
  assert.equal(policyBlock(gm("update_message_labels", both), { messageId: "m1", addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] }, false), undefined);

  // TRASH and SPAM additions are always blocked, even with labels enabled.
  assert.match(policyBlock(gm("label_thread", withLabels), { threadId: "t1", labelIds: ["TRASH"] }, false)!, /TRASH or SPAM/);
  assert.match(policyBlock(gm("update_message_labels", withLabels), { messageId: "m1", addLabelIds: [" spam "] }, false)!, /TRASH or SPAM/);

  // Unknown keys, missing targets, and malformed label lists are rejected before classification.
  assert.match(policyBlock(gm("label_thread", both), { threadId: "t1", labelIds: ["STARRED"], extra: true }, false)!, /Unsupported field/);
  assert.match(policyBlock(gm("label_thread", both), { threadId: " ", labelIds: ["STARRED"] }, false)!, /threadId/);
  assert.match(policyBlock(gm("label_thread", both), { threadId: "t1", labelIds: [] }, false)!, /labelIds/);
  assert.match(policyBlock(gm("unlabel_thread", both), { threadId: "t1", labelIds: ["UNREAD"], extra: 1 }, false)!, /Unsupported field/);
  assert.match(policyBlock(gm("unlabel_thread", both), { threadId: "t1", labelIds: [123] }, false)!, /labelIds/);
  assert.match(policyBlock(gm("update_message_labels", both), { messageId: "m1", removeLabelIds: ["UNREAD"], add: ["TRASH"] }, false)!, /Unsupported field/);
  assert.match(policyBlock(gm("update_message_labels", both), { messageId: "", removeLabelIds: ["UNREAD"] }, false)!, /messageId/);
  assert.match(policyBlock(gm("update_message_labels", both), { messageId: "m1", addLabelIds: [], removeLabelIds: [] }, false)!, /at least one label/);
  assert.match(policyBlock(gm("update_message_labels", both), { messageId: "m1", addLabelIds: "STARRED" }, false)!, /addLabelIds/);
  assert.match(policyBlock(gm("update_message_labels", both), { messageId: "m1", removeLabelIds: [""] }, false)!, /removeLabelIds/);

  // readFrom limits raw thread label calls and blocks raw message-level label calls.
  const restricted = settings({ permissions: ["read", "mark_read", "labels"], readFrom: ["t1"] });
  assert.equal(policyBlock(gm("label_thread", restricted), { threadId: "t1", labelIds: ["STARRED"] }, false), undefined);
  assert.match(policyBlock(gm("label_thread", restricted), { threadId: "t2", labelIds: ["STARRED"] }, false)!, /limits access/);
  assert.match(policyBlock(gm("update_message_labels", restricted), { messageId: "m1", removeLabelIds: ["UNREAD"] }, false)!, /limits access/);
  assert.equal(policyBlock(gm("update_message_labels", restricted), { messageId: "m1", removeLabelIds: ["UNREAD"] }, true, { conversationId: "t1" }), undefined);
  assert.match(policyBlock(gm("update_message_labels", restricted), { messageId: "m1", removeLabelIds: ["UNREAD"] }, true, { conversationId: "t2" })!, /limits access/);
  assert.match(policyBlock(gm("get_message", restricted), { messageId: "m9" }, true, { conversationId: "t1", unverifiedMessage: true })!, /find this thread/i);
});
