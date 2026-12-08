// Copied from pi-tg (48c1af8); keep in sync (CONTRIBUTING.md).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bridgeDataDir, checkBridgeExecutable, findConfiguredServer, isSameBridge, legacyBridgePath, loadBridgeToken } from "../src/bridges/telegram/paths.ts";

const TOKEN = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";

test("resolves the bridge data directory like the Go bridge", () => {
  assert.equal(bridgeDataDir("darwin", {}, "/home/ada"), join("/home/ada", "Library", "Application Support", "tg-mcp"));
  assert.equal(bridgeDataDir("linux", {}, "/home/ada"), join("/home/ada", ".local", "share", "tg-mcp"));
  assert.equal(bridgeDataDir("linux", { XDG_DATA_HOME: "/data/xdg" }, "/home/ada"), join("/data/xdg", "tg-mcp"));
  assert.equal(bridgeDataDir("linux", { XDG_DATA_HOME: "relative" }, "/home/ada"), join("/home/ada", ".local", "share", "tg-mcp"));
  assert.throws(() => bridgeDataDir("win32", {}, "/home/ada"));
  assert.throws(() => bridgeDataDir("darwin", {}, "relative"));
});

function dataDir(content: string, mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-tg-test-"));
  writeFileSync(join(dir, "api-token"), content, { mode });
  chmodSync(join(dir, "api-token"), mode);
  return dir;
}

test("loads a private API token", async () => {
  assert.deepEqual(Buffer.from(await loadBridgeToken(dataDir(TOKEN))), Buffer.from(TOKEN, "hex"));
});

test("refuses tokens that are malformed, shared or redirected", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(loadBridgeToken(dataDir(TOKEN + "\n")), /not a tg-mcp API token/);
  await assert.rejects(loadBridgeToken(dataDir("short")), /not a tg-mcp API token/);
  await assert.rejects(loadBridgeToken(dataDir(TOKEN, 0o644)), /not a private file/);
  const target = dataDir(TOKEN);
  const linked = mkdtempSync(join(tmpdir(), "pi-tg-test-"));
  symlinkSync(join(target, "api-token"), join(linked, "api-token"));
  await assert.rejects(loadBridgeToken(linked), /not a private file/);
  await assert.rejects(loadBridgeToken(mkdtempSync(join(tmpdir(), "pi-tg-test-"))), /ENOENT/);
});


async function executable(dir: string, name: string, mode = 0o755): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, "#!/bin/sh\n");
  await chmod(path, mode);
  return path;
}

test("reads the bridge pi-tg was set up with, read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-tg-test-"));
  const path = join(dir, "pi-tg.json");
  assert.equal(await legacyBridgePath(dir), undefined);
  await writeFile(path, JSON.stringify({ bridgePath: "/opt/tg mcp/tg-mcp" }));
  assert.equal(await legacyBridgePath(dir), "/opt/tg mcp/tg-mcp");
  for (const bad of ['{"bridgePath":"relative"}', '{"bridgePath":"/x","token":"secret"}', "not json", "[]"]) {
    await writeFile(path, bad);
    assert.equal(await legacyBridgePath(dir), undefined, bad);
  }
  assert.equal(await readFile(path, "utf8"), "[]", "the file is never changed");
});

test("accepts only an absolute executable regular file as the bridge", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-tg test $(dir)-"));
  assert.equal(await checkBridgeExecutable(await executable(dir, "telegram mcp;rm -rf")), undefined, "spaces and shell metacharacters are fine: no shell is used");
  assert.match((await checkBridgeExecutable("tg-mcp")) ?? "", /absolute/);
  assert.match((await checkBridgeExecutable(join(dir, "missing"))) ?? "", /not found/);
  assert.match((await checkBridgeExecutable(dir)) ?? "", /not a file/);
  assert.match((await checkBridgeExecutable(await executable(dir, "plain", 0o644))) ?? "", /not executable/);
});

test("finds an existing telegram server in Pi's MCP files without changing them", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-tg-agent-"));
  const project = mkdtempSync(join(tmpdir(), "pi-tg-project-"));
  assert.equal(await findConfiguredServer(agentDir, project, "telegram"), undefined);
  const globalFile = join(agentDir, "mcp.json");
  const globalContent = JSON.stringify({ mcpServers: { telegram: { command: "/usr/bin/uv", args: ["run", "main.py"] }, whatsapp: { command: "/x", args: ["mcp"] } } });
  await writeFile(globalFile, globalContent);
  assert.deepEqual(await findConfiguredServer(agentDir, project, "telegram"), { source: globalFile, command: "/usr/bin/uv", args: ["run", "main.py"] });
  await mkdir(join(project, ".pi"));
  await writeFile(join(project, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { telegram: { command: "/opt/bin/tg-mcp", args: ["mcp"] } } }));
  const found = await findConfiguredServer(agentDir, project, "telegram");
  assert.equal(found?.source, join(project, ".pi", "mcp.json"), "a project entry overrides the global one");
  assert.ok(found && isSameBridge(found, "/opt/bin/tg-mcp", ["mcp"]));
  assert.ok(!isSameBridge({ source: "x", command: "/usr/bin/uv", args: ["mcp"] }, "/opt/bin/tg-mcp", ["mcp"]));
  await writeFile(join(project, ".pi", "mcp.json"), "{ broken");
  assert.equal((await findConfiguredServer(agentDir, project, "telegram"))?.source, globalFile, "a malformed file is ignored");
  assert.equal(await readFile(globalFile, "utf8"), globalContent);
});
