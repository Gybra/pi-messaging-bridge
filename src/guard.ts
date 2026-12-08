// Keeps the model's file and shell tools away from this extension's permissions file and
// from Pi's MCP sign-in tokens. It inspects paths and commands; it is not a sandbox.

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);
const PROTECTED_NAMES = ["pi-messaging-bridge.json", "mcp-auth.json"];

const normalize = (s: string) => s.replace(/\\ /g, " ").replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();

/** Returns why the call is blocked, or undefined when it may run. */
export function protectedToolCall(event: { toolName: string; input: Record<string, unknown> }, configFile: string): string | undefined {
  const field = PATH_TOOLS.has(event.toolName) ? "path" : COMMAND_TOOLS.has(event.toolName) ? "command" : undefined;
  const value = field && event.input[field];
  if (typeof value !== "string") return undefined;
  const text = normalize(value);
  if ([normalize(configFile), ...PROTECTED_NAMES].some((name) => text.includes(name))) {
    return "Blocked: messaging permissions and sign-in tokens are off limits to the model. Ask the user to use /messaging-permissions or /mcp.";
  }
  return undefined;
}
