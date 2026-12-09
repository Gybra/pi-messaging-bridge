import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { configPath, EMPTY_CONFIG, loadConfig, OPERATIONS, saveConfig, withAccount } from "../src/config.ts";
import { protectedToolCall } from "../src/guard.ts";
import { telegram } from "../src/providers/telegram/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import { policyBlock } from "../src/policy.ts";
import { createRegistry } from "../src/registry.ts";
import { registerTools } from "../src/tools.ts";
import type { AccountConfig, AccountStatus, Config } from "../src/types/config.ts";
import type { Operation, Provider } from "../src/types/provider.ts";

type Deps = { agentDir: string; providers: readonly Provider[] };

export default function (pi: ExtensionAPI): void {
  setup(pi, { agentDir: getAgentDir(), providers: [whatsapp, telegram] });
}

export function setup(pi: ExtensionAPI, deps: Deps): void {
  const file = configPath(deps.agentDir);
  let config: Config = EMPTY_CONFIG;
  // Calls made by the messaging_* tools; their provider calls skip the read allowlist, which the tools apply themselves.
  const facadeCalls = new Set<string>();
  const registry = createRegistry(deps.providers, { toolNames: () => pi.getAllTools().map((t) => t.name), config: () => config });
  // Pi lists tools only after loading, so the accounts are known from session_start on.
  const refreshTools = () => registerTools(pi, registry, facadeCalls, registry.accounts());
  registerTools(pi, registry, facadeCalls, []);

  pi.on("session_start", async (_event, ctx) => {
    try {
      config = await loadConfig(file);
    } catch (error) {
      config = EMPTY_CONFIG; // an unreadable file never grants anything
      ctx.ui.notify(`${(error as Error).message}. Every messaging account is read-only until it is fixed.`, "warning");
    }
    refreshTools();
  });

  pi.on("tool_call", async (event) => {
    const input = event.input as Record<string, unknown>;
    const guarded = protectedToolCall({ toolName: event.toolName, input }, file);
    if (guarded) return { block: true, reason: guarded };
    const target = registry.byTool(event.toolName);
    if (!target) return undefined;
    const reason = policyBlock(target, input, event.parentToolCallId !== undefined && facadeCalls.has(event.parentToolCallId));
    return reason ? { block: true, reason } : undefined;
  });

  pi.registerCommand("messaging-status", {
    description: "Show the messaging accounts, whether they are connected and what the model may do with them",
    handler: async (_args, ctx) => {
      const accounts = registry.accounts();
      ctx.ui.notify(accounts.length ? accounts.map(describe).join("\n") : "No messaging provider is installed yet.", "info");
    },
  });

  pi.registerCommand("messaging-permissions", {
    description: "Choose what the model may do with each messaging account: read, send, drafts, mark as read, labels",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) return ctx.ui.notify("Changing permissions needs Pi's interactive terminal.", "error");
      const accounts = registry.accounts();
      if (accounts.length === 0) return ctx.ui.notify("No messaging provider is installed yet.", "info");
      const choice = await ctx.ui.select("Which account?", accounts.map(name));
      const status = accounts.find((a) => name(a) === choice);
      if (!status) return;
      const entry = await editAccount(ctx, status, config.accounts.find((a) => a.provider === status.provider && a.account === status.account));
      if (!entry) return ctx.ui.notify("Permissions unchanged.", "info");
      try {
        const next = withAccount(config, entry);
        await saveConfig(file, next);
        config = next;
        refreshTools();
        ctx.ui.notify(`Saved: ${describe({ ...status, permissions: entry.permissions })}`, "info");
      } catch (error) {
        ctx.ui.notify(`Permissions not saved: ${(error as Error).message}`, "error");
      }
    },
  });
}

const name = (a: AccountStatus) => `${a.provider}/${a.account}${a.label ? ` (${a.label})` : ""}`;

function describe(a: AccountStatus): string {
  return `${name(a)} · ${a.available ? "connected" : "not connected"} · allowed: ${a.permissions.join(", ") || "nothing"}`;
}

const LABELS: Record<Operation, string> = { read: "Read and search", send: "Send (each message reviewed)", draft: "Create drafts", mark_read: "Mark as read", labels: "Change labels" };

/** Lets the user toggle permissions and edit allowlists; returns the new entry, or undefined if cancelled. */
async function editAccount(ctx: ExtensionCommandContext, status: AccountStatus, current: AccountConfig | undefined): Promise<AccountConfig | undefined> {
  const entry: AccountConfig = current
    ? structuredClone(current)
    : { provider: status.provider, account: status.account, permissions: ["read"], sendTo: [] };
  for (;;) {
    const toggles = OPERATIONS.map((op) => `${entry.permissions.includes(op) ? "[x]" : "[ ]"} ${LABELS[op]}`);
    const sendTo = `Send allowlist: ${entry.sendTo.length ? entry.sendTo.join(", ") : "empty"}`;
    const readFrom = `Read only from: ${entry.readFrom ? entry.readFrom.join(", ") : "all conversations"}`;
    const choice = await ctx.ui.select(`Permissions for ${name(status)}`, [...toggles, sendTo, readFrom, "Save", "Cancel"]);
    if (choice === undefined || choice === "Cancel") return undefined;
    if (choice === "Save") return entry;
    if (choice === sendTo) {
      const value = await ctx.ui.input("Conversations the model may send to (IDs or addresses, comma-separated)", entry.sendTo.join(", "));
      if (value !== undefined) entry.sendTo = splitList(value);
      continue;
    }
    if (choice === readFrom) {
      const value = await ctx.ui.input("Conversations the model may read (IDs, comma-separated; empty for all)", entry.readFrom?.join(", ") ?? "");
      if (value !== undefined) entry.readFrom = splitList(value).length ? splitList(value) : undefined;
      if (entry.readFrom === undefined) delete entry.readFrom;
      continue;
    }
    const op = OPERATIONS[toggles.indexOf(choice)];
    if (entry.permissions.includes(op)) {
      entry.permissions = entry.permissions.filter((p) => p !== op);
    } else if (op === "read" || (await ctx.ui.confirm(`Allow: ${LABELS[op]}?`, "The model may then propose this operation for this account. Sends go only to the allowlist, and you review every message before it is sent."))) {
      entry.permissions = [...entry.permissions, op];
    }
  }
}

const splitList = (value: string) => [...new Set(value.split(",").map((s) => s.trim()).filter(Boolean))];
