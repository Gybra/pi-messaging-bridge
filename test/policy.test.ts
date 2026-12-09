import assert from "node:assert/strict";
import test from "node:test";
import { policyBlock } from "../src/policy.ts";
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
