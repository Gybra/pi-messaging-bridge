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

test("a quoted Gmail reply draft is blocked outside the facade when a read allowlist is set", () => {
  const target = (s = settings({ permissions: ["read", "draft"] })) => ({ provider: gmail, account: "default", server: "gmail", settings: s, tool: "create_draft" });
  const reply = { to: ["ada@example.com"], body: "x", replyToMessageId: "1a25b4aef756dcf2" };
  assert.equal(policyBlock(target(), reply, false), undefined, "no allowlist: the review decides");
  const limited = settings({ permissions: ["read", "draft"], readFrom: ["t1"] });
  assert.match(policyBlock(target(limited), reply, false)!, /use messaging_send/);
  assert.equal(policyBlock(target(limited), reply, true), undefined, "the facade checks the thread itself");
  assert.equal(policyBlock(target(limited), { to: ["ada@example.com"], body: "x" }, false), undefined, "a new email quotes nothing");
});
