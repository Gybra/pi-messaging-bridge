// Copied from pi-whatsapp (541a222), src/guard.ts; keep in sync (CONTRIBUTING.md).
// Keeps the model away from the bridge's credentials, session and pairing.
// It inspects the paths and commands of Pi's file and shell tools. A determined
// process running as the user can still reach these files; this only stops the
// direct routes a prompt-injected model would try first.

// Adapted: every account's data directory (the default one and its "-NAME" instance
// siblings) is covered, and this package's own config file is guarded by src/guard.ts.

type GuardPaths = { dataDir: string; installDir: string };

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);
// The bridge data directory as written with ~, $HOME or %LOCALAPPDATA%, on each OS.
const DATA_DIR_SUFFIXES = ["application support/whatsapp-mcp", ".local/share/whatsapp-mcp", "appdata/local/whatsapp-mcp", "localappdata/whatsapp-mcp"];

// "/./" is dropped here: unlike "dir/..", it can never hide a path across a shell operator.
const normalize = (s: string) => s.replace(/\\ /g, " ").replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "").toLowerCase();
// The same text with "." and "dir/.." segments resolved. A segment may hold spaces but never crosses
// a quote or a shell operator, so a redirection cannot hide a protected path.
function resolveSegments(text: string): string {
  const end = "(?=[/\\s\"'`;|&<>]|$)";
  let resolved = text.replace(new RegExp(`/\\.${end}`, "g"), "");
  for (let before = ""; before !== resolved; ) {
    before = resolved;
    resolved = resolved.replace(new RegExp(`/(?!\\.\\.${end})[^/"'\`;|&<>\\n]+/\\.\\.${end}`), "");
  }
  return resolved;
}
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Returns why the call is blocked, or undefined when it may run. */
export function protectedWhatsAppCall(event: { toolName: string; input: Record<string, unknown> }, paths: GuardPaths): string | undefined {
  const field = PATH_TOOLS.has(event.toolName) ? "path" : COMMAND_TOOLS.has(event.toolName) ? "command" : undefined;
  const value = field && event.input[field];
  if (typeof value !== "string") return undefined;
  const dataRoots = [normalize(paths.dataDir), ...DATA_DIR_SUFFIXES].filter(Boolean);
  const installDir = normalize(paths.installDir);
  // The install directory also matches by its name, so ~ or $HOME spellings are caught.
  const protectedRoots = [...dataRoots, installDir, installDir.split("/").pop() ?? "", "pi-whatsapp-bridge", "pi-whatsapp.json"].filter(Boolean);
  // The text as written and with its segments resolved: either one reaching a protected path blocks the call.
  const exposes = (written: string): boolean => {
    let text = written;
    // The outbox holds files staged for sending (each still reviewed by the user) and
    // downloads holds received attachments the user may ask the model to work with.
    // An allowed path ends at a space, a quote or a shell operator, redirections included.
    for (const root of dataRoots) {
      text = text.replace(new RegExp(`${escapeRegExp(root)}(?:-[a-z0-9-]+)?/(?:outbox|downloads)(?:/[^\\s"'\`;|&<>]*)?`, "g"), (match) => (match.includes("..") ? match : ""));
    }
    return protectedRoots.some((root) => text.includes(root)) || (field === "command" && /(^|[\s/"'])pair-pi\b/.test(text));
  };
  const text = normalize(value);
  if (exposes(text) || exposes(resolveSegments(text))) {
    return "Blocked: the WhatsApp bridge's credentials, session and pairing are off limits to the model. Only the bridge's outbox and downloads folders may be used. Ask the user to do this themselves.";
  }
  return undefined;
}
