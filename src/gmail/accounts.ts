// Gmail mailboxes: one registration of Google's Gmail MCP server per account, signed in through
// Pi's MCP OAuth with the user's own Google OAuth client. The Client ID is in this package's
// settings. The Client Secret is read from the OAuth client file Google lets the user download and
// kept in a private file of this package, or comes from an environment variable, referenced as ${VAR}.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isGoogleClientId, withAccount, withoutAccount } from "../config.ts";
import { DEFAULT_ACCOUNT } from "../bridges/instance.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { NAMES_CLIENT_FILE, newestClientFile, readClientFile, secretStore, shownPath } from "./client-file.ts";
import { forgetMailbox, gmail } from "../providers/gmail/index.ts";
import { enqueueReview, gmailWriteProblem, isGmailWrite, reviewGmail } from "../review.ts";
import type { BridgeAccounts, SaveHooks } from "../types/bridges.ts";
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
  /** Where browsers save downloads; the newest client_secret_*.json there is offered. */
  downloads?: string;
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  env: NodeJS.ProcessEnv;
};

/** The environment variable holding an account's Client Secret. */
export function secretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_GMAIL_CLIENT_SECRET" : `PI_MESSAGING_GMAIL_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
export const SECRETS_DIR = "pi-messaging-bridge-gmail";
const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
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
  const secrets = secretStore(join(deps.agentDir, SECRETS_DIR));

  /** The account's Client Secret as Pi should resolve it: its environment variable, else the one saved for its Client ID. */
  async function clientSecret(account: string): Promise<string | undefined> {
    const variable = secretVariable(account);
    if (deps.env[variable]) return `\${${variable}}`;
    const clientId = entry(account)?.clientId;
    return clientId ? secrets.secretFor(account, clientId) : undefined;
  }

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
        const secret = await clientSecret(account);
        if (!clientId || !secret) {
          unregister(account);
          continue;
        }
        // Registrations are kept in Pi's memory only: a secret from the private file never reaches mcp.json.
        const config = {
          url: GMAIL_MCP_URL,
          oauth: { clientId, clientSecret: secret, callbackPort: CALLBACK_PORT },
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
      const approved = await enqueueReview(() => reviewGmail(ctx, tool, input, `Gmail account "${named(account)}"`, controller.signal)).catch(() => false);
      open.delete(controller);
      ctx.signal?.removeEventListener("abort", stop);
      return approved ? undefined : { block: true, reason: `The user did not approve this email. ${nothing} Do not retry unless the user asks.` };
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Gmail needs Pi's interactive terminal.", "error");
      const variable = secretVariable(account);
      const current = entry(account)?.clientId;
      if (!current) {
        const ready = await ctx.ui.confirm(
          "Connect a Gmail account",
          [
            "Gmail uses Google's official Gmail MCP server with your own Google OAuth client. In a browser:",
            `1. Open ${SETUP_GUIDE}, section "Quick setup for personal use", and open the personal mode setup for a Desktop app. For a Google Workspace account, follow the guide's Workspace section and enable both Gmail API (gmail.googleapis.com) and Gmail MCP API (gmailmcp.googleapis.com).`,
            '2. Choose or create a project, keep Application type "Desktop app" and "Use this client for an AI-powered agent", agree and continue.',
            '3. Click "Download JSON" to save the client file (client_secret_….json). It holds the Client Secret, which Google shows only now.',
            "Continue when the file is downloaded.",
          ].join("\n"),
        );
        if (!ready) return ctx.ui.notify("Nothing was changed.", "info");
      }
      // Looked for only now, so a file downloaded while reading the steps is found.
      const found = await newestClientFile(deps.downloads ?? join(homedir(), "Downloads"));
      const choice = current
        ? `Press Enter to keep the saved client, or type the path of a client file${found ? ` (newest download: ${shownPath(found)})` : ""}.`
        : found
          ? `Press Enter to use ${shownPath(found)}, or type the path of another client file.`
          : "Type the path of the downloaded client file (for example ~/Downloads/client_secret_….json).";
      const typed = await ctx.ui.input(`${choice}\nUsing ${variable} in your shell profile instead? Type the Client ID.`, "");
      if (typed === undefined) return ctx.ui.notify("Nothing was changed.", "info");
      const answer = typed.trim().replace(/^~(?=\/|$)/, homedir());
      let clientId: string | undefined;
      let secret: string | undefined;
      let source: string | undefined;
      if (answer === "" && (current || !found)) {
        clientId = current;
      } else if (isGoogleClientId(answer)) {
        clientId = answer;
      } else {
        source = answer || found!;
        if (!isAbsolute(source)) return ctx.ui.notify("Type the full path of the client file, or the Client ID. Nothing was changed.", "error");
        try {
          ({ clientId, clientSecret: secret } = await readClientFile(source));
        } catch (error) {
          // Names the file only: never its content, which holds the secret.
          return ctx.ui.notify(`${(error as Error).message} (Google's "Download JSON"). Nothing was changed.`, "error");
        }
      }
      if (!clientId) {
        // Never echo the input: it may be the Client Secret pasted in the wrong field.
        return ctx.ui.notify("That is neither a client file nor a Google OAuth Client ID, which looks like 1234567890-abc123.apps.googleusercontent.com. Nothing was changed.", "error");
      }
      const saved = { ...(entry(account) ?? { provider: "gmail" as const, account, permissions: ["read" as const] }), clientId };
      // The settings and the saved secret change together inside the config lock: a snapshot conflict never touches secrets.
      const next = withAccount(deps.config(), saved);
      let previous: { clientId: string; clientSecret: string } | undefined;
      let rollbackFailed: string | undefined;
      try {
        await deps.save(
          next,
          secret
            ? {
                beforeCommit: async () => {
                  previous = await secrets.read(account);
                  await secrets.write(account, { clientId, clientSecret: secret });
                },
                rollback: async () => {
                  try {
                    await (previous ? secrets.write(account, previous) : secrets.remove(account));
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
        // Saving writes the settings, adopts them, then refreshes Pi: once adopted, the new pair is committed.
        if (deps.config() === next) {
          return ctx.ui.notify(`The Gmail account was saved, but Pi could not refresh its servers (${why}): choose Check the setup.`, "warning");
        }
        if (rollbackFailed) {
          return ctx.ui.notify(`The Gmail account could not be saved (${why}), and its saved secret could not be put back (${rollbackFailed}): choose Check the setup.`, "error");
        }
        return ctx.ui.notify(`The Gmail account could not be saved (${why}). Nothing was changed.`, "error");
      }
      const name = server(account);
      const allowed = saved.permissions.join(", ") || "nothing";
      const original = source ? ` Delete ${shownPath(source)}, or keep it somewhere private: it holds the Client Secret, and Pi now has its own copy.` : "";
      // A sign-in command only for a server this package registered: any other server of that name is not this mailbox.
      const blocked = blocker(account);
      if (blocked) return ctx.ui.notify(`Saved. ${blocked}${original}`, "warning");
      if (!registered.has(account)) {
        return ctx.ui.notify(
          `Saved. Pi has no Client Secret for this Client ID: choose Check the setup and give its downloaded client file, or set ${variable} in your shell profile and start Pi again from a new terminal.`,
          "warning",
        );
      }
      ctx.ui.notify(
        [
          `Saved${secret ? ", with the secret in a private file of Pi" : ""}. Now sign in: run /mcp login ${name} and choose the mailbox in the browser. Google asks for read, compose and modify access; the model may do only what this account allows in /messaging (now: ${allowed}).`,
          `Pi keeps one sign-in per server name: if "${name}" was signed in to another mailbox before, run /mcp logout ${name} first.${original}`,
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
          `Pi deletes the Client Secret it saved for this account. If you set ${secretVariable(account)} in your shell profile, remove it there.`,
        ].join("\n\n"),
      );
      if (!go) return;
      const next = withoutAccount(deps.config(), "gmail", account);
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
        // Not saved: the account stays, with its secret, for another try. Saved but not refreshed: go on.
        if (deps.config() !== next) return ctx.ui.notify(`The Gmail account "${named(account)}" was not disconnected (${(error as Error).message}).`, "error");
        problems.push(`Pi could not refresh its servers (${(error as Error).message})`);
      }
      unregister(account);
      if (secretError) problems.push(`its saved secret could not be deleted (${(secretError as Error).message})`);
      if (problems.length) return ctx.ui.notify(`Disconnected the Gmail account "${named(account)}", but ${problems.join(", and ")}.`, "warning");
      ctx.ui.notify(`Disconnected the Gmail account "${named(account)}".`, "info");
    },

    async uninstall() {
      const all = accounts();
      const notes: string[] = [];
      let secretError: unknown;
      if (all.length) {
        const next = all.reduce((config, a) => withoutAccount(config, "gmail", a.account), deps.config());
        try {
          // Commit removal and delete saved secrets under the same config lock so a concurrent add never loses its secret.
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
          if (deps.config() !== next) {
            return { notes: [`The Gmail accounts could not be removed (${(error as Error).message}).`], complete: false };
          }
          notes.push(`Pi could not refresh its servers (${(error as Error).message}).`);
        }
        for (const a of all) unregister(a.account);
      } else {
        // Retry path when no account remains in config: still verify snapshot under lock before deleting leftover secrets.
        try {
          await (deps.withSnapshot ? deps.withSnapshot(() => secrets.removeAll()) : secrets.removeAll());
        } catch (error) {
          secretError = error;
        }
      }
      if (secretError) {
        return { notes: [...notes, `The saved Gmail secrets could not be deleted (${(secretError as Error).message}): choose Uninstall again.`], complete: false };
      }
      if (!all.length) return { notes, complete: true };
      const variables = all.map((a) => secretVariable(a.account)).filter((v) => deps.env[v]);
      return {
        notes: [
          ...notes,
          `The Gmail sign-ins stay in Pi until you revoke them at ${REVOKE_PAGE}.${variables.length ? ` Remove ${variables.join(", ")} from your shell profile.` : ""}`,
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
      if (!(await clientSecret(account))) return `No Client Secret for this Client ID: choose Check the setup and give its downloaded client file, or set ${variable} in your shell profile.`;
      if (!registered.has(account)) return "Not added to Pi yet: choose Check the setup.";
      return `Gmail MCP server "${name}". If it is not connected, sign in with /mcp login ${name}.`;
    },

    async shutdown() {
      for (const controller of open) controller.abort();
    },

    guard(event) {
      // Only where a tool reads or runs: a path, or a shell command; text written into a file is not a destination.
      const target = PATH_TOOLS.has(event.toolName) ? event.input.path : SHELL_TOOLS.has(event.toolName) ? event.input.command : undefined;
      if (typeof target !== "string") return undefined;
      const text = target.toLowerCase();
      // Also as a POSIX shell spells it with backslash escapes ("client_secret_1\ \(1\).json"); elsewhere a backslash separates folders.
      const unescaped = event.toolName === "bash" ? text.replace(/\\/g, "") : text;
      if (text.includes(SECRETS_DIR) || NAMES_CLIENT_FILE.test(text) || NAMES_CLIENT_FILE.test(unescaped) || (SHELL_TOOLS.has(event.toolName) && /pi_messaging_gmail\w*client_secret/.test(text))) {
        return "Blocked: Gmail OAuth Client Secrets (Pi's saved copies, downloaded client_secret_*.json files and their environment variables) are off limits to the model.";
      }
      return undefined;
    },
  };
}
