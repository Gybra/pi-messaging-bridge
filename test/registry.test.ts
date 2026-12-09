import assert from "node:assert/strict";
import test from "node:test";
import { MessagingError } from "../src/errors.ts";
import { createRegistry, toolPrefix } from "../src/registry.ts";
import type { Config } from "../src/types/config.ts";
import { fakeProvider, reviewProvider } from "./helpers.ts";

const config: Config = {
  version: 1,
  accounts: [
    { provider: "whatsapp", account: "default", permissions: ["read"] },
    { provider: "whatsapp", account: "work", permissions: ["read"] },
    { provider: "asana", account: "acme", label: "Acme", permissions: ["read"] },
    { provider: "asana", account: "side-project", permissions: ["read"] },
  ],
};

function registry(tools: string[], enabled?: (p: { id: string }) => boolean) {
  return createRegistry([fakeProvider, reviewProvider], { toolNames: () => tools, config: () => config, enabled });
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
  assert.equal(toolPrefix("asana-side-project"), "mcp__asana_side_project__");
});

test("accounts are the configured ones, connected when their tools exist", () => {
  const r = registry(["mcp__whatsapp__list_chats", "mcp__asana_acme__post"]);
  const summary = r.accounts().map((a) => `${a.provider}/${a.account}:${a.available}`);
  assert.deepEqual(summary, ["whatsapp/default:true", "whatsapp/work:false", "asana/acme:true", "asana/side-project:false"]);
  assert.deepEqual(r.accounts()[0].capabilities, ["listConversations", "getMessages", "send"]);
  assert.equal(r.accounts()[2].label, "Acme");
  assert.deepEqual(createRegistry([fakeProvider], { toolNames: () => ["mcp__whatsapp__list_chats"], config: () => ({ version: 1, accounts: [] }) }).accounts(), [], "no implicit account");
});

test("an account whose server is not the one this package set up is not connected, even with tools", () => {
  const r = createRegistry([fakeProvider, reviewProvider], { toolNames: () => ["mcp__whatsapp__list_chats", "mcp__asana_acme__post"], config: () => config, usable: (p, account) => !(p.id === "asana" && account === "acme") });
  assert.deepEqual(r.accounts().filter((a) => a.available).map((a) => `${a.provider}/${a.account}`), ["whatsapp/default"]);
  assert.equal(code(() => r.resolve("asana", "acme")), "unavailable");
});

test("a provider this package does not manage now has no accounts and no tools", () => {
  const r = registry(["mcp__whatsapp__list_chats", "mcp__asana_acme__post"], (p) => p.id !== "whatsapp");
  assert.deepEqual(r.accounts().map((a) => a.provider), ["asana", "asana"]);
  assert.equal(r.byTool("mcp__whatsapp__send_message"), undefined);
  assert.equal(code(() => r.resolve("whatsapp")), "unknown_provider");
});

test("resolve picks the only connected account and explains every failure", () => {
  const r = registry(["mcp__whatsapp__list_chats", "mcp__asana_acme__post"]);
  assert.equal(r.resolve("whatsapp").account, "default");
  assert.equal(r.resolve("asana").account, "acme");
  assert.equal(code(() => r.resolve("signal")), "unknown_provider");
  assert.equal(code(() => r.resolve("asana", "nope")), "unknown_account");
  assert.equal(code(() => r.resolve("asana", "side-project")), "unavailable");
  const both = registry(["mcp__asana_acme__post", "mcp__asana_side_project__post"]);
  assert.equal(code(() => both.resolve("asana")), "ambiguous_account");
  assert.equal(code(() => registry([]).resolve("whatsapp")), "unavailable");
});

test("byTool maps raw tool names to their account", () => {
  const r = registry([]);
  assert.deepEqual([r.byTool("mcp__asana_side_project__post")?.account, r.byTool("mcp__asana_side_project__post")?.tool], ["side-project", "post"]);
  assert.equal(r.byTool("mcp__whatsapp__send_message")?.tool, "send_message");
  assert.deepEqual([r.byTool("mcp__whatsapp_work__send_message")?.account, r.byTool("mcp__whatsapp_work__send_message")?.tool], ["work", "send_message"]);
  assert.equal(r.byTool("mcp__notion__search"), undefined);
  assert.equal(r.byTool("bash"), undefined);
});
