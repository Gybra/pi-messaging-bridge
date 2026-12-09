// Gmail mailboxes: one registration of Google's Gmail MCP server per account, signed in through
// Pi's MCP OAuth with the user's own Google OAuth client. The Client ID is in this package's
// settings; the Client Secret only in an environment variable, referenced as ${VAR}.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isGoogleClientId, withAccount, withoutAccount } from "../config.ts";
import { DEFAULT_ACCOUNT } from "../bridges/instance.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { forgetMailbox, gmail } from "../providers/gmail/index.ts";
import { gmailWriteProblem, isGmailWrite, reviewGmail } from "../review.ts";
import type { BridgeAccounts } from "../types/bridges.ts";
import type { Config } from "../types/config.ts";

export const GMAIL_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";
// The loopback port of Pi's OAuth callback; a Desktop app client accepts any.
const CALLBACK_PORT = 53682;
const SETUP_GUIDE = "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server";
const REVOKE_PAGE = "https://myaccount.google.com/connections";
// Tools this package does not support stay hidden; the policy blocks them anyway.
const TOOL_EXPOSURE: Record<string, "hidden" | "codemode"> = { "*": "hidden", ...Object.fromEntries(Object.keys(gmail.toolClasses).map((tool) => [tool, "codemode" as const])) };

type GmailDeps = {
  agentDir: string;
  config(): Config;
  save(next: Config): Promise<void>;
  env: NodeJS.ProcessEnv;
};

/** The environment variable holding an account's Client Secret. */
export function secretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_GMAIL_CLIENT_SECRET" : `PI_MESSAGING_GMAIL_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
// Pi tells servers apart by their tool namespace, where every character other than letters, digits and _ is _.
const namespace = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

/** The servers the project's and the user's mcp.json define, by namespace, and the files that cannot be read. */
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

/** Why Pi might use another server than this package's for `name`, judged by these files, and the fix. */
function conflictIn(configured: Configured, name: string): string | undefined {
  const source = configured.servers.get(namespace(name));
  if (source) return `${source} defines a server Pi uses instead of "${name}", so /mcp login or logout for that name would act on it: rename or remove it, then restart Pi`;
  return configured.unreadable && `${configured.unreadable}, so it may define a server Pi uses instead of "${name}": repair the file or restore read access, then restart Pi`;
}

export function createGmailAccounts(pi: ExtensionAPI, deps: GmailDeps): BridgeAccounts {
  const registered = new Map<string, string>(); // account → the registration, as JSON
  let reviews: Promise<unknown> = Promise.resolve(); // one review at a time
  const open = new Set<AbortController>(); // reviews shown or waiting, closed on shutdown
  // Pi reads mcp.json files when it starts: what they defined then counts until Pi restarts, even
  // for a mailbox added later, and so does a conflict seen once.
  let atStart: Configured | undefined;
  const conflicts = new Map<string, string>(); // account → why and how to fix it
  const refused = new Map<string, string>(); // account → Pi's reason for not registering its server

  const accounts = () => deps.config().accounts.filter((a) => a.provider === "gmail");
  const entry = (account: string) => accounts().find((a) => a.account === account);
  const named = (account: string) => {
    const label = entry(account)?.label;
    return label ? `${label} (${account})` : account;
  };
  const server = (account: string) => gmail.server(account);

  /** Why an account's server is not this package's, when it is not: never a sign-in command then. */
  function blocker(account: string): string | undefined {
    const conflict = conflicts.get(account);
    if (conflict) return `The Gmail account "${named(account)}" is blocked: ${conflict}.`;
    const reason = refused.get(account);
    if (reason) {
      const blocked = `The Gmail account "${named(account)}" is blocked: Pi did not add its server "${server(account)}" (${reason})`;
      // Pi's wording when another extension holds the name (core/extensions/loader.js).
      return /already registered by extension|conflicts with registered server/.test(reason)
        ? `${blocked}, so /mcp login or logout for that name would act on another server. Remove the extension that uses that name, or connect the mailbox under another account name.`
        : `${blocked}. Fix that, then choose Check the setup.`;
    }
    return undefined;
  }

  function unregister(account: string): void {
    if (registered.delete(account)) pi.unregisterMcpServer(server(account));
    forgetMailbox(server(account));
  }

  return {
    provider: "gmail",

    async register(ctx, names) {
      atStart ??= await readConfigured(deps.agentDir, ctx.cwd);
      for (const account of [...registered.keys()]) if (!names.includes(account)) unregister(account);
      for (const account of names) {
        const clientId = entry(account)?.clientId;
        const variable = secretVariable(account);
        // A server of the same name in an mcp.json would replace this one, with another mailbox or tools.
        const found = conflicts.get(account) ?? conflictIn(atStart, server(account)) ?? conflictIn(await readConfigured(deps.agentDir, ctx.cwd), server(account));
        if (found) {
          unregister(account);
          const known = conflicts.has(account);
          conflicts.set(account, found);
          if (!known) ctx.ui.notify(blocker(account)!, "warning");
          continue;
        }
        // Without its secret the sign-in cannot work: the account shows as not connected.
        if (!clientId || !deps.env[variable]) {
          unregister(account);
          continue;
        }
        const config = {
          url: GMAIL_MCP_URL,
          oauth: { clientId, clientSecret: `\${${variable}}`, callbackPort: CALLBACK_PORT },
          exposure: "codemode" as const,
          toolExposure: TOOL_EXPOSURE,
          description: `Gmail mailbox "${named(account)}" (pi-messaging-bridge)`,
        };
        const key = JSON.stringify(config);
        if (registered.get(account) === key) continue;
        unregister(account); // a changed client may sign in to another mailbox: forget what was read
        try {
          pi.registerMcpServer(server(account), config);
          registered.set(account, key);
          refused.delete(account);
        } catch (error) {
          refused.set(account, (error as Error).message);
          ctx.ui.notify(blocker(account)!, "warning");
        }
      }
    },

    async approve(event, ctx, account, tool) {
      // Only the server registered here is this mailbox: not one from an mcp.json, nor one without its secret.
      if (!registered.has(account)) {
        return { block: true, reason: `The Gmail account "${account}" is not connected through pi-messaging-bridge in this session, so its tools are blocked. The user can check it with /messaging.` };
      }
      if (!isGmailWrite(tool)) return undefined;
      const input = event.input as Record<string, unknown>;
      const problem = gmailWriteProblem(tool, input);
      if (problem) return { block: true, reason: problem };
      const nothing = tool === "send_message" ? "Nothing was sent." : "No draft was saved.";
      if (!interactive(ctx)) return { block: true, reason: `Gmail messages are reviewed in Pi's interactive terminal, which this session does not have. ${nothing}` };
      const controller = new AbortController();
      const stop = () => controller.abort();
      if (ctx.signal?.aborted) stop();
      ctx.signal?.addEventListener("abort", stop, { once: true });
      open.add(controller);
      const review = reviews.then(() => reviewGmail(ctx, tool, input, `Gmail account "${named(account)}"`, controller.signal));
      reviews = review.catch(() => undefined);
      const approved = await review.catch(() => false);
      open.delete(controller);
      ctx.signal?.removeEventListener("abort", stop);
      return approved ? undefined : { block: true, reason: `The user did not approve this email. ${nothing} Do not retry unless the user asks.` };
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Gmail needs Pi's interactive terminal.", "error");
      const variable = secretVariable(account);
      const current = entry(account)?.clientId;
      const steps = [
        "Gmail uses Google's official Gmail MCP server with your own Google OAuth client. In a browser:",
        `1. Open ${SETUP_GUIDE}, section "Quick setup for personal use", and open the personal mode setup for a Desktop app. For a Google Workspace account, follow the guide's Workspace section instead.`,
        '2. Choose or create a project, keep Application type "Desktop app" and "Use this client for an AI-powered agent", agree and continue.',
        `3. Put the Client Secret in your shell profile, never in Pi: export ${variable}='…', then start Pi again from a new terminal.`,
        current ? "4. Paste the Client ID, or leave it empty to keep the saved one." : "4. Paste the Client ID (it ends with .apps.googleusercontent.com).",
      ];
      const typed = await ctx.ui.input(steps.join("\n"), current ?? "");
      if (typed === undefined) return ctx.ui.notify("Nothing was changed.", "info");
      const clientId = typed.trim() || current;
      if (!clientId || !isGoogleClientId(clientId)) {
        // Never echo the input: it may be the Client Secret pasted in the wrong field.
        return ctx.ui.notify("That is not a Google OAuth Client ID, which looks like 1234567890-abc123.apps.googleusercontent.com. Nothing was changed.", "error");
      }
      const saved = { ...(entry(account) ?? { provider: "gmail" as const, account, permissions: ["read" as const] }), clientId };
      await deps.save(withAccount(deps.config(), saved));
      const name = server(account);
      const allowed = saved.permissions.join(", ") || "nothing";
      // A sign-in command only for a server this package registered: any other server of that name is not this mailbox.
      const blocked = blocker(account);
      if (blocked) return ctx.ui.notify(`Saved. ${blocked}`, "warning");
      if (!registered.has(account)) {
        return ctx.ui.notify(
          `Saved. Pi cannot sign in until ${variable} holds the Client Secret: add export ${variable}='…' to your shell profile, start Pi again from a new terminal, then open this account in /messaging and choose Check the setup.`,
          "warning",
        );
      }
      ctx.ui.notify(
        [
          `Saved. Now sign in: run /mcp login ${name} and choose the mailbox in the browser. Google asks for read, compose and modify access; the model may do only what this account allows in /messaging (now: ${allowed}).`,
          `Pi keeps one sign-in per server name: if "${name}" was signed in to another mailbox before, run /mcp logout ${name} first.`,
        ].join(" "),
        "info",
      );
    },

    async disconnect(ctx, account) {
      const name = server(account);
      const signIn = registered.has(account)
        ? `Pi keeps its sign-in until you run /mcp logout ${name}: to delete it, cancel and do that first. You can also revoke the access at ${REVOKE_PAGE}.`
        : `To delete a sign-in Pi may keep for it, revoke the access at ${REVOKE_PAGE}.`;
      const go = await ctx.ui.confirm(
        `Disconnect the Gmail account "${named(account)}"?`,
        [
          "Pi stops offering this mailbox and forgets its Client ID. Your mail is not touched.",
          signIn,
          `The Client Secret stays in your shell profile (${secretVariable(account)}) until you remove it.`,
        ].join("\n\n"),
      );
      if (!go) return;
      await deps.save(withoutAccount(deps.config(), "gmail", account));
      unregister(account);
      ctx.ui.notify(`Disconnected the Gmail account "${named(account)}".`, "info");
    },

    async uninstall() {
      const all = accounts();
      if (!all.length) return { notes: [], complete: true };
      await deps.save(all.reduce((config, a) => withoutAccount(config, "gmail", a.account), deps.config()));
      for (const a of all) unregister(a.account);
      return {
        notes: [
          `The Gmail sign-ins stay in Pi until you revoke them at ${REVOKE_PAGE}. Remove ${all.map((a) => secretVariable(a.account)).join(", ")} from your shell profile.`,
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
      if (!deps.env[variable]) return `${variable} is not set in Pi's environment: add it to your shell profile and start Pi again from a new terminal.`;
      if (!registered.has(account)) return "Not added to Pi yet: choose Check the setup.";
      return `Gmail MCP server "${name}". If it is not connected, sign in with /mcp login ${name}.`;
    },

    async shutdown() {
      for (const controller of open) controller.abort();
    },

    guard(event) {
      const command = event.toolName === "bash" || event.toolName === "powershell" ? event.input.command : undefined;
      if (typeof command === "string" && /pi_messaging_gmail\w*client_secret/i.test(command)) {
        return "Blocked: the Gmail OAuth Client Secret is off limits to the model.";
      }
      return undefined;
    },
  };
}
