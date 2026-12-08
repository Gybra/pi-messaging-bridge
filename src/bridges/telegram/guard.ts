// Copied from pi-tg (48c1af8), src/guard.ts; keep in sync (CONTRIBUTING.md).
// Keeps the model away from the bridge's Telegram session, credentials, login and pairing.
// It inspects the paths and commands of Pi's file and shell tools. A determined
// process running as the user can still reach these files; this only stops the
// direct routes a prompt-injected model would try first.
import { posix } from "node:path";

// Adapted: every account's data directory (the default one and its "-NAME" instance
// siblings) is covered, commands with --instance are recognised, and this package's own
// config file is guarded by src/guard.ts.

type GuardPaths = { dataDir: string; installDir: string };

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);
// The bridge data directory as written with ~, $HOME or %LOCALAPPDATA%, on each OS.
const DATA_DIR_SUFFIXES = ["application support/tg-mcp", ".local/share/tg-mcp", "appdata/local/tg-mcp", "localappdata/tg-mcp"];
// Bridge commands that pair an approver, store credentials, log in or out, or delete data.
const PROTECTED_COMMAND = /(^|[\s/"'])pair-pi\b|tg-mcp(\.exe)?["']?\s+(--instance\s+\S+\s+)?(set-app|login|logout|uninstall|setup)\b/;

// "/./" is dropped here: unlike "dir/..", it can never hide a path across a shell operator.
const normalize = (s: string) => s.replace(/\\ /g, " ").replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "").toLowerCase();
/**
 * The paths in a tool's value with "." and "dir/.." resolved. A shell command is split into its
 * words first (quotes and escaped spaces kept), so ".." never reaches across arguments or operators.
 */
function resolvedPaths(value: string, isCommand: boolean): string {
  return (isCommand ? shellWords(value) : [value]).map((word) => posix.normalize(normalize(word))).join(" ");
}

function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "\\" && command[i + 1] === " ") {
      word += " ";
      i++;
    } else if (/[\s;|&<>()]/.test(c)) {
      if (word) words.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word) words.push(word);
  return words;
}
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Returns why the call is blocked, or undefined when it may run. */
export function protectedTelegramCall(event: { toolName: string; input: Record<string, unknown> }, paths: GuardPaths): string | undefined {
  const field = PATH_TOOLS.has(event.toolName) ? "path" : COMMAND_TOOLS.has(event.toolName) ? "command" : undefined;
  const value = field && event.input[field];
  if (typeof value !== "string") return undefined;
  const dataRoots = [normalize(paths.dataDir), ...DATA_DIR_SUFFIXES].filter(Boolean);
  const installDir = normalize(paths.installDir);
  // The install directory also matches by its name, so ~ or $HOME spellings are caught.
  const protectedRoots = [...dataRoots, installDir, installDir.split("/").pop() ?? "", "pi-tg-bridge", "pi-tg.json"].filter(Boolean);
  // The text as written and with its segments resolved: either one reaching a protected path blocks the call.
  const exposes = (written: string): boolean => {
    let text = written;
    // The outbox holds files staged for sending (each still reviewed by the user) and
    // downloads holds received attachments the user may ask the model to work with.
    // An allowed path ends at a space, a quote or a shell operator, redirections included.
    for (const root of dataRoots) {
      text = text.replace(new RegExp(`${escapeRegExp(root)}(?:-[a-z0-9-]+)?/(?:outbox|downloads)(?:/[^\\s"'\`;|&<>]*)?`, "g"), (match) => (match.includes("..") ? match : ""));
    }
    return protectedRoots.some((root) => text.includes(root)) || (field === "command" && PROTECTED_COMMAND.test(text));
  };
  const text = normalize(value);
  if (exposes(text) || exposes(resolvedPaths(value, field === "command"))) {
    return "Blocked: the Telegram bridge's session, credentials, login and pairing are off limits to the model. Only the bridge's outbox and downloads folders may be used. Ask the user to do this themselves.";
  }
  return undefined;
}
