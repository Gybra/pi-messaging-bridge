import assert from "node:assert/strict";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { createRegistry, toolPrefix } from "../src/registry.ts";
import type { Config } from "../src/types/config.ts";
import { fakeProvider, reviewProvider } from "./helpers.ts";

const config: Config = {
  version: 1,
  accounts: [
    { provider: "slack", account: "acme", label: "Acme", permissions: ["read"], sendTo: [] },
    { provider: "slack", account: "side-project", permissions: ["read"], sendTo: [] },
  ],
};

function registry(tools: string[]) {
  return createRegistry([fakeProvider, reviewProvider], { toolNames: () => tools, config: () => config });
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as MessagingError).code;
  }
  return "none";
};

test("tool prefixes follow Pi's naming", () => {
  assert.equal(toolPrefix("slack-side-project"), "mcp__slack_side_project__");
});

test("accounts are configured ones plus defaults, connected when their tools exist", () => {
  const r = registry(["mcp__whatsapp__list_chats", "mcp__slack_acme__post"]);
  const summary = r.accounts().map((a) => `${a.provider}/${a.account}:${a.available}`);
  assert.deepEqual(summary, ["whatsapp/default:true", "slack/acme:true", "slack/side-project:false"]);
  assert.deepEqual(r.accounts()[0].capabilities, ["listConversations", "getMessages", "send"]);
  assert.equal(r.accounts()[1].label, "Acme");
});

test("resolve picks the only connected account and explains every failure", () => {
  const r = registry(["mcp__whatsapp__list_chats", "mcp__slack_acme__post"]);
  assert.equal(r.resolve("whatsapp").account, "default");
  assert.equal(r.resolve("slack").account, "acme");
  assert.equal(code(() => r.resolve("signal")), "unknown_provider");
  assert.equal(code(() => r.resolve("slack", "nope")), "unknown_account");
  assert.equal(code(() => r.resolve("slack", "side-project")), "unavailable");
  const both = registry(["mcp__slack_acme__post", "mcp__slack_side_project__post"]);
  assert.equal(code(() => both.resolve("slack")), "ambiguous_account");
  assert.equal(code(() => registry([]).resolve("whatsapp")), "unavailable");
});

test("byTool maps raw tool names to their account", () => {
  const r = registry([]);
  assert.deepEqual([r.byTool("mcp__slack_side_project__post")?.account, r.byTool("mcp__slack_side_project__post")?.tool], ["side-project", "post"]);
  assert.equal(r.byTool("mcp__whatsapp__send_message")?.tool, "send_message");
  assert.equal(r.byTool("mcp__notion__search"), undefined);
  assert.equal(r.byTool("bash"), undefined);
});
