// Asana workspaces: one registration of Asana's official MCP server V2 per account, signed in
// through Pi's MCP OAuth with the user's own Asana MCP app. The Client ID is in this package's
// settings. The Client Secret is kept in a private file of this package (0600 in a 0700 folder)
// or comes from an environment variable, referenced as ${VAR}, which wins when set.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_ACCOUNT } from "../bridges/instance.ts";
import { isAsanaClientId, withAccount, withoutAccount } from "../config.ts";
import { isClientSecret, secretStore } from "../gmail/client-file.ts";
import { asana, forgetWorkspace, knownTask } from "../providers/asana/index.ts";
import { asanaWriteProblem, confirmScrollable, enqueueReview, isAsanaWrite, promptSecret, reviewAsana } from "../review.ts";
import type { BridgeAccounts, SaveHooks } from "../types/bridges.ts";
import type { Config } from "../types/config.ts";

export const ASANA_MCP_URL = "https://mcp.asana.com/v2/mcp";
// Fixed loopback callback port so the user can register http://127.0.0.1:53682/callback in Asana.
const CALLBACK_PORT = 53682;
const DEVELOPER_CONSOLE = "https://app.asana.com/0/my-apps";
const REVOKE_PAGE = "https://app.asana.com/0/my-apps";
// Every Asana write, preview and confirm tool stays hidden except add_comment; the policy blocks them anyway.
const TOOL_EXPOSURE: Record<string, "hidden" | "codemode"> = { "*": "hidden", ...Object.fromEntries(Object.keys(asana.toolClasses).map((tool) => [tool, "codemode" as const])) };

type AsanaDeps = {
  agentDir: string;
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  env: NodeJS.ProcessEnv;
};

/** The environment variable holding an account's Client Secret. */
export function secretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_ASANA_CLIENT_SECRET" : `PI_MESSAGING_ASANA_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
export const SECRETS_DIR = "pi-messaging-bridge-asana";
const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const namespace = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

type Configured = { servers: Map<string, string>; unreadable?: string };

async function readConfigured(agentDir: string, cwd: string): Promise<Configured> {
  const configured: Configured = { servers: new Map() };
  for (const source of [join(cwd, ".pi", "mcp.json"), join(agentDir, "mcp.json")]) {
    let text: string;
    try {
      text = await readFile(source, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") configured.unreadable ??= `${source} cannot be read`;
      continue;
    }
    try {
      const servers = (JSON.parse(text.replace(/^\uFEFF/, "")) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
      for (const name of Object.keys(servers)) if (!configured.servers.has(namespace(name))) configured.servers.set(namespace(name), source);
    } catch {
      configured.unreadable ??= `${source} is not valid JSON`;
    }
  }
  return configured;
}

function conflictIn(configured: Configured, name: string): string | undefined {
  const source = configured.servers.get(namespace(name));
  if (source) return `${source} defines a server Pi uses instead of "${name}", so /mcp login or logout for that name would act on it: rename or remove it, then restart Pi`;
  return configured.unreadable && `${configured.unreadable}, so it may define a server Pi uses instead of "${name}": repair the file or restore read access, then restart Pi`;
}

export function createAsanaAccounts(pi: ExtensionAPI, deps: AsanaDeps): BridgeAccounts {
  const registered = new Map<string, string>();
  const open = new Set<AbortController>();
  let atStart: Configured | undefined;
  const conflicts = new Map<string, string>();
  const refused = new Map<string, "conflict" | "other">();

  const accounts = () => deps.config().accounts.filter((a) => a.provider === "asana");
  const entry = (account: string) => accounts().find((a) => a.account === account);
  const named = (account: string) => {
    const label = entry(account)?.label;
    return label ? `${label} (${account})` : account;
  };
  const server = (account: string) => asana.server(account);
  const secrets = secretStore(join(deps.agentDir, SECRETS_DIR), isAsanaClientId);

  async function clientSecret(account: string): Promise<string | undefined> {
    const variable = secretVariable(account);
    if (deps.env[variable]) return `\${${variable}}`;
    const clientId = entry(account)?.clientId;
    return clientId ? secrets.secretFor(account, clientId) : undefined;
  }

  function blocker(account: string): string | undefined {
    const conflict = conflicts.get(account);
    if (conflict) return `The Asana account "${named(account)}" is blocked: ${conflict}.`;
    const kind = refused.get(account);
    if (kind) {
      const blocked = `The Asana account "${named(account)}" is blocked: Pi did not add its server "${server(account)}"`;
      return kind === "conflict"
        ? `${blocked} because another extension already uses that server name, so /mcp login or logout for that name would act on another server. Remove the extension that uses that name, or connect the workspace under another account name.`
        : `${blocked}. Fix the server registration problem, then choose Check the setup.`;
    }
    return undefined;
  }

  function unregister(account: string): void {
    if (registered.delete(account)) pi.unregisterMcpServer(server(account));
    forgetWorkspace(server(account));
  }

  return {
    provider: "asana",

    async register(ctx, names) {
      atStart ??= await readConfigured(deps.agentDir, ctx.cwd);
      for (const account of [...registered.keys()]) if (!names.includes(account)) unregister(account);
      for (const account of names) {
        const clientId = entry(account)?.clientId;
        const found = conflicts.get(account) ?? conflictIn(atStart, server(account)) ?? conflictIn(await readConfigured(deps.agentDir, ctx.cwd), server(account));
        if (found) {
          unregister(account);
          const known = conflicts.has(account);
          conflicts.set(account, found);
          if (!known) ctx.ui.notify(blocker(account)!, "warning");
          continue;
        }
        const secret = await clientSecret(account);
        if (!clientId || !secret) {
          unregister(account);
          continue;
        }
        const config = {
          url: ASANA_MCP_URL,
          oauth: { clientId, clientSecret: secret, callbackPort: CALLBACK_PORT },
          exposure: "codemode" as const,
          toolExposure: TOOL_EXPOSURE,
          description: `Asana workspace "${named(account)}" (pi-messaging-bridge)`,
        };
        const key = JSON.stringify(config);
        if (registered.get(account) === key) continue;
        unregister(account);
        try {
          pi.registerMcpServer(server(account), config);
          registered.set(account, key);
          refused.delete(account);
        } catch (error) {
          // Classify without echoing raw registration error text, which might carry registration details.
          const message = (error as Error).message;
          refused.set(account, /already registered by extension|conflicts with registered server/.test(message) ? "conflict" : "other");
          ctx.ui.notify(blocker(account)!, "warning");
        }
      }
    },

    async approve(event, ctx, account, tool) {
      if (!registered.has(account)) {
        return { block: true, reason: `The Asana account "${account}" is not connected through pi-messaging-bridge in this session, so its tools are blocked. The user can check it with /messaging.` };
      }
      if (!isAsanaWrite(tool)) return undefined;
      const input = event.input as Record<string, unknown>;
      const problem = asanaWriteProblem(input);
      if (problem) return { block: true, reason: problem };
      if (!interactive(ctx)) return { block: true, reason: "Asana comments are reviewed in Pi's interactive terminal, which this session does not have. Nothing was posted." };
      const controller = new AbortController();
      const stop = () => controller.abort();
      if (ctx.signal?.aborted) stop();
      ctx.signal?.addEventListener("abort", stop, { once: true });
      open.add(controller);
      const task = knownTask(server(account), String(input.task_id));
      const approved = await enqueueReview(() => reviewAsana(ctx, input, `Asana account "${named(account)}"`, task, controller.signal)).catch(() => false);
      open.delete(controller);
      ctx.signal?.removeEventListener("abort", stop);
      return approved ? undefined : { block: true, reason: "The user did not approve this Asana comment. Nothing was posted. Do not retry unless the user asks." };
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Asana needs Pi's interactive terminal.", "error");
      const variable = secretVariable(account);
      const current = entry(account)?.clientId;
      if (!current) {
        const ready = await confirmScrollable(
          ctx,
          "Connect an Asana workspace",
          [
            "Asana uses Asana's official MCP server with your own Asana MCP app. In a browser:",
            `1. Open ${DEVELOPER_CONSOLE} and click "Create new app".`,
            '2. Choose app type "Asana MCP" (not a standard API app), accept the API terms and create it.',
            `3. Under "OAuth", add the Redirect URL http://127.0.0.1:${CALLBACK_PORT}/callback and save.`,
            '4. Under "Manage distribution", add the workspace you want to connect.',
            "Continue when you have the app's Client ID and Client Secret.",
          ].join("\n"),
        );
        if (!ready) return ctx.ui.notify("Nothing was changed.", "info");
      }
      const idPrompt = current
        ? `Asana Client ID (press Enter to keep ${current}):`
        : "Asana Client ID (the numeric ID shown in Asana Developer Console):";
      const typedId = await ctx.ui.input(idPrompt, "");
      if (typedId === undefined) return ctx.ui.notify("Nothing was changed.", "info");
      const clientId = typedId.trim() || current;
      if (!clientId || !isAsanaClientId(clientId)) {
        // Never echo the input: the user may have pasted the Client Secret in the Client ID field.
        return ctx.ui.notify("That does not look like an Asana Client ID (digits only, e.g. 1221313202338413). Nothing was changed.", "error");
      }
      const existingSecret = await secrets.read(account);
      let secret: string | undefined;
      if (!deps.env[variable]) {
        const hasMatchingSecret = existingSecret?.clientId === clientId;
        const secretPrompt = hasMatchingSecret
          ? `Asana Client Secret (press Enter to keep the saved secret, or paste a new one; saved in a private file of Pi; ${variable} in your shell profile wins if set):`
          : `Asana Client Secret (saved in a private file of Pi; leave empty if you prefer setting ${variable} in your shell profile):`;
        const typedSecret = await promptSecret(ctx, "Asana Client Secret", secretPrompt);
        if (typedSecret === undefined) return ctx.ui.notify("Nothing was changed.", "info");
        const trimmed = typedSecret.trim();
        if (trimmed) {
          if (!isClientSecret(trimmed)) {
            // Never echo the input: it may be a secret with stray characters.
            return ctx.ui.notify("That does not look like an Asana Client Secret (letters, digits, - and _, 10-200 characters). Nothing was changed.", "error");
          }
          secret = trimmed;
        }
      }
      const saved = { ...(entry(account) ?? { provider: "asana" as const, account, permissions: ["read" as const] }), clientId };
      // The settings and the saved secret change together inside the config lock: a snapshot conflict never touches secrets.
      const next = withAccount(deps.config(), saved);
      let lockedPrevious: { clientId: string; clientSecret: string } | undefined;
      let rollbackFailed: string | undefined;
      try {
        await deps.save(
          next,
          secret
            ? {
                beforeCommit: async () => {
                  lockedPrevious = await secrets.read(account);
                  await secrets.write(account, { clientId, clientSecret: secret });
                },
                rollback: async () => {
                  try {
                    await (lockedPrevious ? secrets.write(account, lockedPrevious) : secrets.remove(account));
                  } catch (undo) {
                    rollbackFailed = (undo as Error).message;
                    throw undo;
                  }
                },
              }
            : undefined,
        );
      } catch (error) {
        const why = (error as Error).message;
        if (deps.config() === next) {
          return ctx.ui.notify(`The Asana account was saved, but Pi could not refresh its servers (${why}): choose Check the setup.`, "warning");
        }
        if (rollbackFailed) {
          return ctx.ui.notify(`The Asana account could not be saved (${why}), and its saved secret could not be put back (${rollbackFailed}): choose Check the setup.`, "error");
        }
        return ctx.ui.notify(`The Asana account could not be saved (${why}). Nothing was changed.`, "error");
      }
      const name = server(account);
      const allowed = saved.permissions.join(", ") || "nothing";
      const blocked = blocker(account);
      if (blocked) return ctx.ui.notify(`Saved. ${blocked}`, "warning");
      if (!registered.has(account)) {
        return ctx.ui.notify(
          `Saved. Pi has no Client Secret for this Client ID: choose Check the setup and paste its Client Secret, or set ${variable} in your shell profile and start Pi again from a new terminal.`,
          "warning",
        );
      }
      ctx.ui.notify(
        [
          `Saved${secret ? ", with the secret in a private file of Pi" : ""}. Now sign in: run /mcp login ${name} and authorize the workspace in the browser. Asana MCP grants full access to the workspace; the model may do only what this account allows in /messaging (now: ${allowed}), and only comments are ever allowed as writes.`,
          `Pi keeps one sign-in per server name: if "${name}" was signed in to another workspace before, run /mcp logout ${name} first.`,
        ].join(" "),
        "info",
      );
    },

    async disconnect(ctx, account) {
      const name = server(account);
      const signIn = registered.has(account)
        ? `Pi keeps its sign-in until you run /mcp logout ${name}: to delete it, cancel and do that first. You can also revoke the app at ${REVOKE_PAGE}.`
        : `To delete a sign-in Pi may keep for it, revoke the app at ${REVOKE_PAGE}.`;
      const go = await ctx.ui.confirm(
        `Disconnect the Asana account "${named(account)}"?`,
        [
          "Pi stops offering this workspace and forgets its Client ID. Your Asana tasks are not touched.",
          signIn,
          `Pi deletes the Client Secret it saved for this account. If you set ${secretVariable(account)} in your shell profile, remove it there.`,
        ].join("\n\n"),
      );
      if (!go) return;
      const next = withoutAccount(deps.config(), "asana", account);
      const problems: string[] = [];
      let secretError: unknown;
      try {
        await deps.save(next, {
          afterCommit: async () => {
            try {
              await secrets.remove(account);
            } catch (error) {
              secretError = error;
            }
          },
        });
      } catch (error) {
        if (deps.config() !== next) return ctx.ui.notify(`The Asana account "${named(account)}" was not disconnected (${(error as Error).message}).`, "error");
        problems.push(`Pi could not refresh its servers (${(error as Error).message})`);
      }
      unregister(account);
      if (secretError) problems.push(`its saved secret could not be deleted (${(secretError as Error).message})`);
      if (problems.length) return ctx.ui.notify(`Disconnected the Asana account "${named(account)}", but ${problems.join(", and ")}.`, "warning");
      ctx.ui.notify(`Disconnected the Asana account "${named(account)}".`, "info");
    },

    async uninstall() {
      const all = accounts();
      const notes: string[] = [];
      let secretError: unknown;
      if (all.length) {
        const next = all.reduce((config, a) => withoutAccount(config, "asana", a.account), deps.config());
        try {
          await deps.save(next, {
            afterCommit: async () => {
              try {
                await secrets.removeAll();
              } catch (error) {
                secretError = error;
              }
            },
          });
        } catch (error) {
          // Uncommitted: keep the accounts and their saved secrets intact for another try.
          if (deps.config() !== next) {
            return { notes: [`The Asana accounts could not be removed (${(error as Error).message}).`], complete: false };
          }
          notes.push(`Pi could not refresh its servers (${(error as Error).message}).`);
        }
        for (const a of all) unregister(a.account);
      } else {
        try {
          await (deps.withSnapshot ? deps.withSnapshot(() => secrets.removeAll()) : secrets.removeAll());
        } catch (error) {
          secretError = error;
        }
      }
      if (secretError) {
        return { notes: [...notes, `The saved Asana secrets could not be deleted (${(secretError as Error).message}): choose Uninstall again.`], complete: false };
      }
      if (!all.length) return { notes, complete: true };
      const variables = all.map((a) => secretVariable(a.account)).filter((v) => deps.env[v]);
      return {
        notes: [
          ...notes,
          `The Asana sign-ins stay in Pi until you revoke them at ${REVOKE_PAGE}.${variables.length ? ` Remove ${variables.join(", ")} from your shell profile.` : ""}`,
        ],
        complete: true,
      };
    },

    usable: (account) => registered.has(account),

    async status(account) {
      const variable = secretVariable(account);
      const name = server(account);
      if (!entry(account)?.clientId) return "No Client ID saved: choose Check the setup.";
      const blocked = blocker(account);
      if (blocked) return blocked;
      if (!(await clientSecret(account))) return `No Client Secret for this Client ID: choose Check the setup and paste its Client Secret, or set ${variable} in your shell profile.`;
      if (!registered.has(account)) return "Not added to Pi yet: choose Check the setup.";
      return `Asana MCP server "${name}". If it is not connected, sign in with /mcp login ${name}.`;
    },

    async shutdown() {
      for (const controller of open) controller.abort();
    },

    guard(event) {
      const target = PATH_TOOLS.has(event.toolName) ? event.input.path : SHELL_TOOLS.has(event.toolName) ? event.input.command : undefined;
      if (typeof target !== "string") return undefined;
      const text = target.toLowerCase();
      if (text.includes(SECRETS_DIR) || (SHELL_TOOLS.has(event.toolName) && /pi_messaging_asana\w*client_secret/.test(text))) {
        return "Blocked: Asana OAuth Client Secrets (Pi's saved copies and their environment variables) are off limits to the model.";
      }
      return undefined;
    },
  };
}
