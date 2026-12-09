import assert from "node:assert/strict";
import test from "node:test";
import { protectedToolCall } from "../src/guard.ts";

const configFile = "/Users/someone/.pi/agent/pi-messaging-bridge.json";

test("blocks the permissions file and Pi's MCP tokens, however they are spelled", () => {
  for (const event of [
    { toolName: "read", input: { path: configFile } },
    { toolName: "write", input: { path: "~/.pi/agent/pi-messaging-bridge.json" } },
    { toolName: "bash", input: { command: "cat $HOME/.pi/agent/mcp-auth.json" } },
    { toolName: "powershell", input: { command: "Get-Content C:\\Users\\x\\.pi\\agent\\MCP-AUTH.JSON" } },
  ]) {
    assert.match(protectedToolCall(event, configFile) ?? "", /off limits/, JSON.stringify(event));
  }
});

test("leaves everything else alone", () => {
  assert.equal(protectedToolCall({ toolName: "read", input: { path: "/Users/someone/project/README.md" } }, configFile), undefined);
  assert.equal(protectedToolCall({ toolName: "bash", input: { command: "ls ~/.pi/agent" } }, configFile), undefined);
  assert.equal(protectedToolCall({ toolName: "mcp__whatsapp__list_chats", input: { path: configFile } }, configFile), undefined);
});
