// Gmail mailboxes: one registration of Google's Gmail MCP server per account, signed in through
// Pi's MCP OAuth with the user's own Google OAuth client. The Client ID is in this package's
// settings. The Client Secret is read from the OAuth client file Google lets the user download and
// kept in a private file of this package, or comes from an environment variable, referenced as ${VAR}.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isGoogleClientId, withAccount, withoutAccount } from "../config.ts";
import { DEFAULT_ACCOUNT } from "../bridges/instance.ts";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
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
  /** Where browsers save downloads; the newest client_secret_*.json there is offered. */
  downloads?: string;
  config(): Config;
  save(next: Config): Promise<void>;
  env: NodeJS.ProcessEnv;
};

/** The environment variable holding an account's Client Secret. */
export function secretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_GMAIL_CLIENT_SECRET" : `PI_MESSAGING_GMAIL_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
// Google's Client Secrets are letters, digits, - and _: nothing Pi could read as a $VAR or a !command.
const CLIENT_SECRET = /^[A-Za-z0-9_-]{10,200}$/;
const MAX_CLIENT_FILE = 64 * 1024;
export const SECRETS_DIR = "pi-messaging-bridge-gmail";
const FILE_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep", "bash", "powershell"]);

/** The Client ID and Secret of a Google OAuth client file; never repeats the file's content in an error. */
async function readClientFile(path: string): Promise<{ clientId: string; clientSecret: string }> {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_CLIENT_FILE) throw new Error(`${basename(path)} is not a Google OAuth client file`);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`${basename(path)} is not a Google OAuth client file`);
  }
  const client = (value as { installed?: Record<string, unknown>; web?: Record<string, unknown> } | null)?.installed;
  const clientId = client?.client_id;
  const clientSecret = client?.client_secret;
  if (typeof clientId !== "string" || !isGoogleClientId(clientId) || typeof clientSecret !== "string" || !CLIENT_SECRET.test(clientSecret)) {
    throw new Error(`${basename(path)} is not the file of a Desktop app OAuth client`);
  }
  return { clientId, clientSecret };
}

/** The newest client_secret_*.json in a folder, if any. */
async function newestClientFile(dir: string): Promise<string | undefined> {
  try {
    const names = (await readdir(dir)).filter((name) => /^client_secret_.*\.json$/.test(name));
    const dated = await Promise.all(names.map(async (name) => ({ path: join(dir, name), time: (await stat(join(dir, name))).mtimeMs })));
    return dated.sort((a, b) => b.time - a.time)[0]?.path;
  } catch {
    return undefined;
  }
}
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
  const secretsDir = join(deps.agentDir, SECRETS_DIR);
  const secretFile = (account: string) => join(secretsDir, `${account}.secret`);

  /** The account's Client Secret as Pi should resolve it: its environment variable, else this package's file. */
  async function clientSecret(account: string): Promise<string | undefined> {
    const variable = secretVariable(account);
    if (deps.env[variable]) return `\${${variable}}`;
    try {
      const saved = (await readFile(secretFile(account), "utf8")).trim();
      return CLIENT_SECRET.test(saved) ? saved : undefined;
    } catch {
      return undefined;
    }
  }

  /** Keeps the secret readable only by the user, written whole or not at all. */
  async function saveSecret(account: string, secret: string): Promise<void> {
    await mkdir(secretsDir, { recursive: true, mode: 0o700 });
    const tmp = `${secretFile(account)}.${process.pid}.tmp`;
    await writeFile(tmp, secret, { mode: 0o600 });
    await rename(tmp, secretFile(account));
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
      const found = await newestClientFile(deps.downloads ?? join(homedir(), "Downloads"));
      const steps = [
        "Gmail uses Google's official Gmail MCP server with your own Google OAuth client. In a browser:",
        `1. Open ${SETUP_GUIDE}, section "Quick setup for personal use", and open the personal mode setup for a Desktop app. For a Google Workspace account, follow the guide's Workspace section instead.`,
        '2. Choose or create a project, keep Application type "Desktop app" and "Use this client for an AI-powered agent", agree and continue.',
        '3. Click "Download JSON" to save the client file (client_secret_….json). Google shows the secret only now: keep the file if you will connect Pi on another computer.',
        current
          ? `4. Press Enter to keep the saved client, or type the path of a client file${found ? ` (newest download: ${found})` : ""}.`
          : found
            ? `4. Press Enter to use ${found}, or type the path of another client file.`
            : "4. Type the path of that file (for example ~/Downloads/client_secret_….json).",
        `Using ${variable} in your shell profile instead? Type the Client ID.`,
      ];
      const typed = await ctx.ui.input(steps.join("\n"), current ? "" : (found ?? ""));
      if (typed === undefined) return ctx.ui.notify("Nothing was changed.", "info");
      const answer = typed.trim().replace(/^~(?=\/|$)/, homedir());
      let clientId: string | undefined;
      let secret: string | undefined;
      if (answer === "" && (current || !found)) {
        clientId = current;
      } else if (isGoogleClientId(answer)) {
        clientId = answer;
      } else {
        const path = answer || found!;
        if (!isAbsolute(path)) return ctx.ui.notify("Type the full path of the client file, or the Client ID. Nothing was changed.", "error");
        try {
          ({ clientId, clientSecret: secret } = await readClientFile(path));
        } catch (error) {
          // The message names the file only: never its content, which holds the secret.
          return ctx.ui.notify(`${(error as Error).message} (Google's "Download JSON" of a Desktop app client). Nothing was changed.`, "error");
        }
      }
      if (!clientId) {
        // Never echo the input: it may be the Client Secret pasted in the wrong field.
        return ctx.ui.notify("That is neither a client file nor a Google OAuth Client ID, which looks like 1234567890-abc123.apps.googleusercontent.com. Nothing was changed.", "error");
      }
      if (secret) await saveSecret(account, secret);
      const saved = { ...(entry(account) ?? { provider: "gmail" as const, account, permissions: ["read" as const] }), clientId };
      await deps.save(withAccount(deps.config(), saved));
      const name = server(account);
      const allowed = saved.permissions.join(", ") || "nothing";
      // A sign-in command only for a server this package registered: any other server of that name is not this mailbox.
      const blocked = blocker(account);
      if (blocked) return ctx.ui.notify(`Saved. ${blocked}`, "warning");
      if (!registered.has(account)) {
        return ctx.ui.notify(
          `Saved. Pi has no Client Secret for this account: choose Check the setup and give the downloaded client file, or set ${variable} in your shell profile and start Pi again from a new terminal.`,
          "warning",
        );
      }
      ctx.ui.notify(
        [
          `Saved${secret ? ", with the secret in a private file of Pi" : ""}. Now sign in: run /mcp login ${name} and choose the mailbox in the browser. Google asks for read, compose and modify access; the model may do only what this account allows in /messaging (now: ${allowed}).`,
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
          `Pi deletes the Client Secret it saved for this account. If you set ${secretVariable(account)} in your shell profile, remove it there.`,
        ].join("\n\n"),
      );
      if (!go) return;
      await deps.save(withoutAccount(deps.config(), "gmail", account));
      unregister(account);
      await rm(secretFile(account), { force: true });
      ctx.ui.notify(`Disconnected the Gmail account "${named(account)}".`, "info");
    },

    async uninstall() {
      const all = accounts();
      if (!all.length) return { notes: [], complete: true };
      await deps.save(all.reduce((config, a) => withoutAccount(config, "gmail", a.account), deps.config()));
      for (const a of all) unregister(a.account);
      await rm(secretsDir, { recursive: true, force: true });
      const variables = all.map((a) => secretVariable(a.account)).filter((v) => deps.env[v]);
      return {
        notes: [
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
      if (!(await clientSecret(account))) return `No Client Secret: choose Check the setup and give the downloaded client file, or set ${variable} in your shell profile.`;
      if (!registered.has(account)) return "Not added to Pi yet: choose Check the setup.";
      return `Gmail MCP server "${name}". If it is not connected, sign in with /mcp login ${name}.`;
    },

    async shutdown() {
      for (const controller of open) controller.abort();
    },

    guard(event) {
      const command = event.toolName === "bash" || event.toolName === "powershell" ? event.input.command : undefined;
      const text = JSON.stringify(event.input).toLowerCase();
      if ((typeof command === "string" && /pi_messaging_gmail\w*client_secret/i.test(command)) || (FILE_TOOLS.has(event.toolName) && text.includes(SECRETS_DIR))) {
        return "Blocked: the Gmail OAuth Client Secret is off limits to the model.";
      }
      return undefined;
    },
  };
}
