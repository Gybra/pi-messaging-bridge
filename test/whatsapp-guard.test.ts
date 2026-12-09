// Copied from pi-whatsapp (541a222); keep in sync (CONTRIBUTING.md).
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { protectedWhatsAppCall as protectedToolCall } from "../src/bridges/whatsapp/guard.ts";

const paths = {
  dataDir: "/Users/ada/Library/Application Support/whatsapp-mcp",
  installDir: "/Users/ada/.pi/agent/pi-messaging-bridge-whatsapp",
};

const call = (toolName: string, input: Record<string, unknown>) => protectedToolCall({ toolName, input }, paths);

test("blocks model access to bridge credentials, sessions and pairing", () => {
  for (const [tool, input] of [
    ["read", { path: join(paths.dataDir, "api-token") }],
    ["read", { path: "~/Library/Application Support/whatsapp-mcp/approver.json" }],
    ["bash", { command: 'cat "$HOME/Library/Application Support/whatsapp-mcp/api-token"' }],
    ["bash", { command: "sqlite3 ~/.local/share/whatsapp-mcp/messages.db .dump" }],
    ["powershell", { command: "Get-Content $env:LOCALAPPDATA\\whatsapp-mcp\\api-token" }],
    ["bash", { command: "echo KEY= | /opt/tools/whatsapp-mcp pair-pi" }],
    ["bash", { command: "whatsapp-mcp pair-pi < key.txt" }],
    ["bash", { command: "cp /tmp/evil ~/.pi/agent/pi-whatsapp-bridge/1.0.0/whatsapp-mcp" }],
    ["write", { path: "/Users/ada/.pi/agent/pi-whatsapp.json", content: "{}" }],
    ["bash", { command: "cp /tmp/evil ~/.pi/agent/pi-messaging-bridge-whatsapp/0.2.0/whatsapp-mcp" }],
    ["read", { path: "/Users/ada/Library/Application Support/whatsapp-mcp-work/approver.json" }],
    ["bash", { command: "sqlite3 ~/.local/share/whatsapp-mcp-work/messages.db .dump" }],
    ["bash", { command: "cat ~/Library/Application\\ Support/whatsapp-mcp-work/outbox/../api-token" }],
    ["bash", { command: "cat ~/Library/Application\\ Support/whatsapp-mcp/outbox/../api-token" }],
    ["grep", { pattern: "x", path: "/Users/ada/Library/Application Support/whatsapp-mcp" }],
  ] as const) {
    assert.ok(call(tool, input as Record<string, unknown>), `${tool} ${JSON.stringify(input)} was allowed`);
  }
});

test("allows the outbox and ordinary work, including this repository", () => {
  for (const [tool, input] of [
    ["bash", { command: `cp report.pdf "${paths.dataDir}/outbox/report.pdf"` }],
    ["write", { path: join(paths.dataDir, "outbox", "notes.txt"), content: "hi" }],
    ["write", { path: `${paths.dataDir}-work/outbox/notes.txt`, content: "hi" }],
    ["read", { path: `${paths.dataDir}-work/downloads/9f2c.ogg` }],
    ["bash", { command: "go test ./... && git status" }],
    ["read", { path: "/Users/ada/Documents/GO/whatsapp-mcp/whatsapp-bridge/api.go" }],
    ["bash", { command: "/opt/tools/whatsapp-mcp status" }],
    ["edit", { path: "/Users/ada/Documents/pi-whatsapp/src/guard.ts", edits: [{ oldText: "a", newText: "Application Support/whatsapp-mcp pair-pi" }] }],
    ["write", { path: "/Users/ada/Documents/notes.md", content: "approver.json lives in Application Support/whatsapp-mcp" }],
  ] as const) {
    assert.equal(call(tool, input as Record<string, unknown>), undefined, `${tool} ${JSON.stringify(input)} was blocked`);
  }
});

test("lets the model read downloaded attachments, such as voice messages", () => {
  assert.equal(call("read", { path: join(paths.dataDir, "downloads", "9f2c.ogg") }), undefined);
  assert.equal(call("bash", { command: 'ffprobe "$HOME/Library/Application Support/whatsapp-mcp/downloads/9f2c.ogg"' }), undefined);
  assert.ok(call("read", { path: join(paths.dataDir, "downloads", "..", "api-token") }));
});

test("an unknown data directory never blocks everything", () => {
  const unknown = { ...paths, dataDir: "" };
  assert.equal(protectedToolCall({ toolName: "bash", input: { command: "ls -la" } }, unknown), undefined);
  assert.ok(protectedToolCall({ toolName: "bash", input: { command: "cat ~/.local/share/whatsapp-mcp/api-token" } }, unknown));
});

test("ignores other tools, including the WhatsApp MCP tools themselves", () => {
  assert.equal(call("mcp__whatsapp__list_messages", { query: "api-token" }), undefined);
  assert.equal(call("mcp__github__search", { q: "approver.json" }), undefined);
});

test("equivalent spellings with . and .. segments are still recognised", () => {
  const root = "/Users/ada/Library/Application Support";
  for (const path of [
    `${root}/./whatsapp-mcp/session.json`,
    `${root}/x/../whatsapp-mcp/session.json`,
    `${root}/whatsapp-mcp/./downloads/../session.json`,
    `${root}/./whatsapp-mcp-work/session.json`,
  ]) {
    assert.ok(call("read", { path }), path);
  }
  assert.ok(call("bash", { command: "cat ~/.local/share/x/../whatsapp-mcp/session.json" }));
  assert.equal(call("read", { path: `${root}/whatsapp-mcp/./outbox/report.pdf` }), undefined);
  assert.equal(call("read", { path: "/Users/ada/Documents/notes/../todo.md" }), undefined);
});

test("a redirection or a spaced directory cannot hide a protected path", () => {
  const root = "/Users/ada/Library/Application Support";
  for (const [tool, input] of [
    ["bash", { command: "cat ~/.local/share/whatsapp-mcp/api-token>/../../tmp/pi-token" }],
    ["bash", { command: "cat ~/.local/share/whatsapp-mcp/session.json>/tmp/../../../tmp/leak" }],
    ["bash", { command: `cat '${root}/a b/../whatsapp-mcp/session.json'` }],
    ["bash", { command: "cat ~/Library/Application\\ Support/a\\ b/../whatsapp-mcp/session.json" }],
    ["read", { path: `${root}/a b/../whatsapp-mcp/session.json` }],
    ["read", { path: "/home/ada/.local/share/my dir/../whatsapp-mcp/api-token" }],
    ["bash", { command: "cp /dev/stdin ~/.local/share/whatsapp-mcp/outbox/x<~/.local/share/whatsapp-mcp/api-token" }],
    ["bash", { command: "cat ~/.local/share/whatsapp-mcp/outbox/x>~/.local/share/whatsapp-mcp/session.json" }],
  ] as const) {
    assert.ok(call(tool, input as Record<string, unknown>), `${tool} ${JSON.stringify(input)} was allowed`);
  }
  assert.equal(call("bash", { command: `cp report.pdf '${root}/whatsapp-mcp/outbox/a b.pdf' > /tmp/log` }), undefined);
});

test(".. near the bridge folder is blocked however the command is quoted or split", () => {
  for (const command of [
    "grep -R . ~/.local/share/../share/whatsapp-mcp /../dev/null",
    "cat ~/.local/share/x/../whatsapp-mcp/session.json",
    "cat '/Users/ada/Library/Application Support/a b/../whatsapp-mcp/session.json'",
    "grep -R . \\\" ~/.local/share/x/../whatsapp-mcp ; /../tmp \\\"",
    "bash -c 'cat ~/.local/share/../share/whatsapp-mcp/session.json; echo /../../tmp'",
    "cat ~/.local/bin/../share/whatsapp-mcp/session.json",
    "cat /Users/ada/Library/Application\\ Support/a\\ b/../whatsapp-mcp/session.json /../../x",
  ]) {
    assert.ok(call("bash", { command }), command);
  }
  assert.equal(call("bash", { command: "ls ~/.local/share/x /../tmp" }), undefined);
  assert.equal(call("bash", { command: "cd ../whatsapp-mcp && go test ./..." }), undefined, "working on the bridge's source stays possible");
});

test("bridge commands that set up, link, import or uninstall are blocked, also for named instances", () => {
  for (const command of [
    "/usr/local/bin/whatsapp-mcp --instance work uninstall",
    "whatsapp-mcp uninstall --purge --yes",
    "whatsapp-mcp link",
    "whatsapp-mcp --instance work setup",
    "whatsapp-mcp import /tmp/old",
  ]) {
    assert.ok(call("bash", { command }), command);
  }
  assert.equal(call("bash", { command: "whatsapp-mcp --instance work status --json" }), undefined);
});

test("protected bridge commands are recognised with quotes, as the shell reads them", () => {
  for (const command of [
    "whatsapp-mcp 'uninstall'",
    "whatsapp-mcp \"link\"",
    "whats'app-mcp' --instance work 'setup'",
  ]) {
    assert.ok(call("bash", { command }), command);
  }
  assert.equal(call("bash", { command: "whatsapp-mcp 'status' --json" }), undefined);
});

test("Windows spellings with environment variables and .. are blocked", () => {
  assert.ok(call("powershell", { command: "Get-Content $env:LOCALAPPDATA\\Temp\\..\\whatsapp-mcp\\session.json" }));
  assert.ok(call("bash", { command: "cat %LOCALAPPDATA%/Temp/../whatsapp-mcp/session.json" }));
});

test("quotes or backslashes inside a path or command do not hide it", () => {
  assert.ok(call("bash", { command: "cat ~/.local/sh'a're/whatsapp-mcp/session.json" }));
  assert.ok(call("bash", { command: 'cat "$HOME/.local/share/"whatsapp-mcp/session.json' }));
  assert.ok(call("bash", { command: "whatsapp-mcp \\uninstall" }));
  assert.equal(call("bash", { command: "cp report.pdf '/Users/ada/Library/Application Support/whatsapp-mcp/outbox/a b.pdf'" }), undefined);
});
