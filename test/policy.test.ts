import assert from "node:assert/strict";
import test from "node:test";
import { policyBlock } from "../src/policy.ts";
import { fakeProvider, reviewProvider, settings } from "./helpers.ts";

const wa = (tool: string, s = settings()) => ({ provider: fakeProvider, account: "default", server: "whatsapp", settings: s, tool });

test("reads are allowed by default, unknown tools never", () => {
  assert.equal(policyBlock(wa("list_chats"), {}, false), undefined);
  assert.match(policyBlock(wa("delete_everything"), {}, false)!, /not supported/);
});

test("sends need the permission and an allowlisted recipient", () => {
  assert.match(policyBlock(wa("send_message"), { recipient: "123" }, false)!, /Sending is not enabled.*\/messaging-permissions/);
  const allowed = settings({ permissions: ["read", "send"], sendTo: ["123"] });
  assert.match(policyBlock(wa("send_message", allowed), { recipient: "999" }, false)!, /"999" is not in the send allowlist/);
  assert.match(policyBlock(wa("send_message", allowed), {}, false)!, /no recipient/);
  assert.equal(policyBlock(wa("send_message", allowed), { recipient: "123" }, true), undefined);
});

test("every recipient of a multi-recipient send is checked, and review providers cannot send yet", () => {
  const target = { provider: reviewProvider, account: "acme", server: "slack-acme", settings: settings({ permissions: ["send"], sendTo: ["C1"] }), tool: "post" };
  assert.match(policyBlock(target, { channels: ["C1", "C2"] }, false)!, /"C2" is not in the send allowlist/);
  assert.match(policyBlock(target, { channels: ["C1"] }, false)!, /needs the review screen/);
});

test("a read allowlist limits raw calls but leaves facade calls to the facade", () => {
  const limited = settings({ readFrom: ["a@s.whatsapp.net"] });
  assert.match(policyBlock(wa("list_chats", limited), {}, false)!, /limits access/);
  assert.match(policyBlock(wa("list_messages", limited), { chat_jid: "b@s.whatsapp.net" }, false)!, /limits access/);
  assert.equal(policyBlock(wa("list_messages", limited), { chat_jid: "a@s.whatsapp.net" }, false), undefined);
  assert.equal(policyBlock(wa("list_chats", limited), {}, true), undefined);
});
