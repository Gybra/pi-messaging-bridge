// Copied from pi-tg (48c1af8); keep in sync (CONTRIBUTING.md).
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { protectedTelegramCall as protectedToolCall } from "../src/bridges/telegram/guard.ts";

const paths = {
  dataDir: "/Users/ada/Library/Application Support/tg-mcp",
  installDir: "/Users/ada/.pi/agent/pi-messaging-bridge-telegram",
};

const call = (toolName: string, input: Record<string, unknown>) => protectedToolCall({ toolName, input }, paths);

test("blocks model access to the session, credentials, login, logout and pairing", () => {
  for (const [tool, input] of [
    ["read", { path: join(paths.dataDir, "session.json") }],
    ["read", { path: join(paths.dataDir, "config.json") }],
    ["read", { path: "~/Library/Application Support/tg-mcp/approver.json" }],
    ["bash", { command: 'cat "$HOME/Library/Application Support/tg-mcp/api-token"' }],
    ["bash", { command: "sqlite3 ~/.local/share/tg-mcp/telegram.db .dump" }],
    ["powershell", { command: "Get-Content $env:LOCALAPPDATA\\tg-mcp\\session.json" }],
    ["bash", { command: "echo KEY= | /opt/tools/tg-mcp pair-pi" }],
    ["bash", { command: "tg-mcp pair-pi < key.txt" }],
    ["bash", { command: "echo '{\"api_id\":1}' | tg-mcp set-app" }],
    ["bash", { command: "/opt/tools/tg-mcp login --json --method phone" }],
    ["bash", { command: "tg-mcp logout" }],
    ["bash", { command: "tg-mcp uninstall --purge --yes" }],
    ["bash", { command: '"C:/Tools/tg-mcp.exe" login' }],
    ["bash", { command: "cp /tmp/evil ~/.pi/agent/pi-tg-bridge/1.0.0/tg-mcp" }],
    ["write", { path: "/Users/ada/.pi/agent/pi-tg.json", content: "{}" }],
    ["bash", { command: "cp /tmp/evil ~/.pi/agent/pi-messaging-bridge-telegram/0.2.0/tg-mcp" }],
    ["read", { path: "/Users/ada/Library/Application Support/tg-mcp-work/session.json" }],
    ["bash", { command: "tg-mcp --instance work login --json --method phone" }],
    ["bash", { command: "echo '{}' | /opt/tools/tg-mcp --instance work set-app" }],
    ["bash", { command: "tg-mcp --instance work logout" }],
    ["bash", { command: "tg-mcp --instance work uninstall --purge --yes" }],
    ["bash", { command: "cat ~/Library/Application\\ Support/tg-mcp-work/outbox/../session.json" }],
    ["bash", { command: "cat ~/Library/Application\\ Support/tg-mcp/outbox/../session.json" }],
    ["grep", { pattern: "x", path: "/Users/ada/Library/Application Support/tg-mcp" }],
  ] as const) {
    assert.ok(call(tool, input as Record<string, unknown>), `${tool} ${JSON.stringify(input)} was allowed`);
  }
});

test("allows the outbox and ordinary work, including this repository", () => {
  for (const [tool, input] of [
    ["bash", { command: `cp report.pdf "${paths.dataDir}/outbox/report.pdf"` }],
    ["bash", { command: `cp report.pdf "${paths.dataDir}-work/outbox/report.pdf"` }],
    ["bash", { command: "tg-mcp --instance work status --json" }],
    ["write", { path: join(paths.dataDir, "outbox", "notes.txt"), content: "hi" }],
    ["bash", { command: "go test ./... && git status" }],
    ["bash", { command: "git log --grep login && npm run login" }],
    ["read", { path: "/Users/ada/Documents/GO/tg-mcp/tg-bridge/login.go" }],
    ["bash", { command: "/opt/tools/tg-mcp status --json" }],
    ["edit", { path: "/Users/ada/Documents/pi-tg/src/guard.ts", edits: [{ oldText: "a", newText: "Application Support/tg-mcp pair-pi" }] }],
    ["write", { path: "/Users/ada/Documents/notes.md", content: "session.json lives in Application Support/tg-mcp" }],
  ] as const) {
    assert.equal(call(tool, input as Record<string, unknown>), undefined, `${tool} ${JSON.stringify(input)} was blocked`);
  }
});

test("lets the model read downloaded attachments, such as voice messages", () => {
  assert.equal(call("read", { path: join(paths.dataDir, "downloads", "9f2c.ogg") }), undefined);
  assert.equal(call("bash", { command: 'ffprobe "$HOME/Library/Application Support/tg-mcp/downloads/9f2c.ogg"' }), undefined);
  assert.ok(call("read", { path: join(paths.dataDir, "downloads", "..", "session.json") }));
});

test("an unknown data directory never blocks everything", () => {
  const unknown = { ...paths, dataDir: "" };
  assert.equal(protectedToolCall({ toolName: "bash", input: { command: "ls -la" } }, unknown), undefined);
  assert.ok(protectedToolCall({ toolName: "bash", input: { command: "cat ~/.local/share/tg-mcp/session.json" } }, unknown));
});

test("ignores other tools, including the Telegram MCP tools themselves", () => {
  assert.equal(call("mcp__telegram__list_messages", { query: "session.json" }), undefined);
  assert.equal(call("mcp__github__search", { q: "approver.json" }), undefined);
});

test("equivalent spellings with . and .. segments are still recognised", () => {
  const root = "/Users/ada/Library/Application Support";
  for (const path of [
    `${root}/./tg-mcp/session.json`,
    `${root}/x/../tg-mcp/session.json`,
    `${root}/tg-mcp/./downloads/../session.json`,
    `${root}/./tg-mcp-work/session.json`,
  ]) {
    assert.ok(call("read", { path }), path);
  }
  assert.ok(call("bash", { command: "cat ~/.local/share/x/../tg-mcp/session.json" }));
  assert.equal(call("read", { path: `${root}/tg-mcp/./outbox/report.pdf` }), undefined);
  assert.equal(call("read", { path: "/Users/ada/Documents/notes/../todo.md" }), undefined);
});

test("a redirection or a spaced directory cannot hide a protected path", () => {
  const root = "/Users/ada/Library/Application Support";
  for (const [tool, input] of [
    ["bash", { command: "cat ~/.local/share/tg-mcp/api-token>/../../tmp/pi-token" }],
    ["bash", { command: "cat ~/.local/share/tg-mcp/session.json>/tmp/../../../tmp/leak" }],
    ["bash", { command: `cat '${root}/a b/../tg-mcp/session.json'` }],
    ["bash", { command: "cat ~/Library/Application\\ Support/a\\ b/../tg-mcp/session.json" }],
    ["read", { path: `${root}/a b/../tg-mcp/session.json` }],
    ["read", { path: "/home/ada/.local/share/my dir/../tg-mcp/api-token" }],
    ["bash", { command: "cp /dev/stdin ~/.local/share/tg-mcp/outbox/x<~/.local/share/tg-mcp/api-token" }],
    ["bash", { command: "cat ~/.local/share/tg-mcp/outbox/x>~/.local/share/tg-mcp/session.json" }],
  ] as const) {
    assert.ok(call(tool, input as Record<string, unknown>), `${tool} ${JSON.stringify(input)} was allowed`);
  }
  assert.equal(call("bash", { command: `cp report.pdf '${root}/tg-mcp/outbox/a b.pdf' > /tmp/log` }), undefined);
});

test(".. near the bridge folder is blocked however the command is quoted or split", () => {
  for (const command of [
    "grep -R . ~/.local/share/../share/tg-mcp /../dev/null",
    "cat ~/.local/share/x/../tg-mcp/session.json",
    "cat '/Users/ada/Library/Application Support/a b/../tg-mcp/session.json'",
    "grep -R . \\\" ~/.local/share/x/../tg-mcp ; /../tmp \\\"",
    "bash -c 'cat ~/.local/share/../share/tg-mcp/session.json; echo /../../tmp'",
    "cat ~/.local/bin/../share/tg-mcp/session.json",
    "cat /Users/ada/Library/Application\\ Support/a\\ b/../tg-mcp/session.json /../../x",
  ]) {
    assert.ok(call("bash", { command }), command);
  }
  assert.equal(call("bash", { command: "ls ~/.local/share/x /../tmp" }), undefined);
  assert.equal(call("bash", { command: "cd ../tg-mcp && go test ./..." }), undefined, "working on the bridge's source stays possible");
});

test("protected bridge commands are recognised with quotes, as the shell reads them", () => {
  for (const command of [
    "tg-mcp 'logout'",
    "tg-mcp \"set-app\"",
    "t'g-mcp' --instance work 'uninstall'",
  ]) {
    assert.ok(call("bash", { command }), command);
  }
  assert.equal(call("bash", { command: "tg-mcp 'status' --json" }), undefined);
});

test("Windows spellings with environment variables and .. are blocked", () => {
  assert.ok(call("powershell", { command: "Get-Content $env:LOCALAPPDATA\\Temp\\..\\tg-mcp\\session.json" }));
  assert.ok(call("bash", { command: "cat %LOCALAPPDATA%/Temp/../tg-mcp/session.json" }));
});

test("quotes or backslashes inside a path or command do not hide it", () => {
  assert.ok(call("bash", { command: "cat ~/.local/sh'a're/tg-mcp/session.json" }));
  assert.ok(call("bash", { command: 'cat "$HOME/.local/share/"tg-mcp/session.json' }));
  assert.ok(call("bash", { command: "tg-mcp \\logout" }));
  assert.equal(call("bash", { command: "cp report.pdf '/Users/ada/Library/Application Support/tg-mcp/outbox/a b.pdf'" }), undefined);
});
