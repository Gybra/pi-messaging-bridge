// Gmail mailboxes: direct Gmail REST API v1 access using the user's own Google OAuth Desktop client.
// The Client ID is in this package's settings; the Client Secret and OAuth tokens are kept in
// private 0600 files inside pi-messaging-bridge-gmail/ (or the Client Secret from ${VAR}).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { DEFAULT_ACCOUNT } from "../bridges/instance.ts";
import { isGoogleClientId, withAccount, withoutAccount } from "../config.ts";
import { MessagingError } from "../errors.ts";
import { enqueueReview, gmailWriteProblem, isGmailWrite, reviewGmail } from "../review.ts";
import type { BridgeAccounts, SaveHooks } from "../types/bridges.ts";
import type { Config } from "../types/config.ts";
import type { GmailClient, GmailFetch, GmailOAuthOptions, GmailToken } from "../types/gmail.ts";
import { createGmailApi } from "./api.ts";
import { isSafeDir, NAMES_CLIENT_FILE, newestClientFile, readClientFile, secretStore, shownPath } from "./client-file.ts";
import { authorizeGmail, revokeToken, tokenStore } from "./oauth.ts";

const SETUP_GUIDE = "https://console.cloud.google.com/apis/credentials";
const REVOKE_PAGE = "https://myaccount.google.com/connections";

type GmailDeps = {
  agentDir: string;
  /** Where browsers save downloads; the newest client_secret_*.json there is offered. */
  downloads?: string;
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  env: NodeJS.ProcessEnv;
  fetch?: GmailFetch;
  /** Injectable OAuth flow for tests. */
  authorize?(client: GmailClient, options?: GmailOAuthOptions): Promise<GmailToken>;
};

/** The environment variable holding an account's Client Secret. */
export function secretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_GMAIL_CLIENT_SECRET" : `PI_MESSAGING_GMAIL_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
export const SECRETS_DIR = "pi-messaging-bridge-gmail";
export const DOWNLOADS_DIR = "pi-messaging-bridge-downloads";
const MAX_ATTACHMENT_BYTES = 35 * 1024 * 1024;
const MAX_FILENAME_BYTES = 120;
const BIDI_AND_CONTROL = /[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/g;

function truncateUtf8(value: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

function safeAttachmentName(raw: string | undefined, messageId: string, attachmentId: string): string {
  const cleaned = basename(String(raw ?? "").replace(/\\/g, "/"))
    .replace(BIDI_AND_CONTROL, "_")
    .replace(/^\.+/, "")
    .trim();
  const base = truncateUtf8(cleaned, MAX_FILENAME_BYTES);
  const prefix = createHash("sha256").update(`${messageId}\0${attachmentId}`).digest("hex").slice(0, 12);
  return `${prefix}-${base || "attachment"}`;
}
const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export function createGmailAccounts(deps: GmailDeps): BridgeAccounts {
  const ready = new Map<string, { email?: string }>(); // account → signed-in state
  const open = new Set<AbortController>(); // reviews or OAuth waits open now, aborted on shutdown
  const dir = join(deps.agentDir, SECRETS_DIR);
  const secrets = secretStore(dir);
  const tokens = tokenStore(dir);

  const accounts = () => deps.config().accounts.filter((a) => a.provider === "gmail");
  const entry = (account: string) => accounts().find((a) => a.account === account);
  const named = (account: string) => {
    const label = entry(account)?.label;
    return label ? `${label} (${account})` : account;
  };

  /** The account's Client Secret from its environment variable or saved file. */
  async function clientSecret(account: string): Promise<string | undefined> {
    const fromEnv = deps.env[secretVariable(account)];
    if (fromEnv) return fromEnv;
    const clientId = entry(account)?.clientId;
    return clientId ? secrets.secretFor(account, clientId) : undefined;
  }

  async function getClient(account: string): Promise<GmailClient | undefined> {
    const clientId = entry(account)?.clientId;
    const secret = await clientSecret(account);
    return clientId && secret ? { clientId, clientSecret: secret } : undefined;
  }

  const api = createGmailApi({ getClient, tokens, fetch: deps.fetch });

  async function refreshAccount(account: string): Promise<boolean> {
    const client = await getClient(account);
    if (!client) {
      ready.delete(account);
      return false;
    }
    const token = await tokens.tokenFor(account, client.clientId);
    if (!token) {
      ready.delete(account);
      return false;
    }
    ready.set(account, { email: token.email });
    return true;
  }

  async function approveWrite(
    ctx: ExtensionContext,
    account: string,
    tool: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ block: true; reason: string } | undefined> {
    if (!ready.has(account)) {
      return { block: true, reason: `The Gmail account "${account}" is not signed in through pi-messaging-bridge, so its tools are blocked. The user can check it with /messaging.` };
    }
    if (!isGmailWrite(tool)) return undefined;
    const problem = gmailWriteProblem(tool, input);
    if (problem) return { block: true, reason: problem };
    const nothing = tool === "send_message" ? "Nothing was sent." : "No draft was saved.";
    if (!interactive(ctx)) return { block: true, reason: `Gmail messages are reviewed in Pi's interactive terminal, which this session does not have. ${nothing}` };
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    open.add(controller);
    const email = ready.get(account)?.email;
    const from = email ? `Gmail account "${named(account)}" <${email}>` : `Gmail account "${named(account)}"`;
    const approved = await enqueueReview(() => reviewGmail(ctx, tool, input, from, controller.signal)).catch(() => false);
    open.delete(controller);
    signal?.removeEventListener("abort", stop);
    return approved ? undefined : { block: true, reason: `The user did not approve this email. ${nothing} Do not retry unless the user asks.` };
  }

  return {
    provider: "gmail",

    async register(_ctx, names) {
      for (const account of [...ready.keys()]) if (!names.includes(account)) ready.delete(account);
      for (const account of names) await refreshAccount(account);
    },

    // Kept to satisfy BridgeAccounts and allow direct review serialization tests alongside Asana.
    async approve(event, ctx, account, tool) {
      return approveWrite(ctx, account, tool, event.input as Record<string, unknown>, ctx.signal);
    },

    async call(ctx, account, tool, args, signal) {
      if (tool === "download_attachment") {
        const messageId = String(args.messageId ?? "");
        const attachmentId = String(args.attachmentId ?? "");
        const name = typeof args.filename === "string" && args.filename ? args.filename : undefined;
        const mime = typeof args.mime === "string" && args.mime ? args.mime : undefined;
        const raw = (await api.call(account, "get_attachment", { messageId, attachmentId }, signal)) as { data?: unknown; size?: unknown };
        if (typeof raw?.data !== "string") {
          throw new MessagingError("provider_error", "Gmail did not return attachment data.");
        }
        const bytes = Buffer.from(raw.data, "base64url");
        if (bytes.length > MAX_ATTACHMENT_BYTES) {
          throw new MessagingError("provider_error", "Gmail attachment exceeds the 35 MB safety limit.");
        }
        const rootDir = join(deps.agentDir, DOWNLOADS_DIR);
        const gmailDir = join(rootDir, "gmail");
        const accountDir = join(gmailDir, account);
        for (const dir of [rootDir, gmailDir, accountDir]) {
          if (!(await isSafeDir(dir))) throw new MessagingError("provider_error", `${dir} is not a folder.`);
        }
        await mkdir(accountDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") await chmod(accountDir, 0o700);
        const filePath = join(accountDir, safeAttachmentName(name, messageId, attachmentId));
        const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await writeFile(tmp, bytes, { mode: 0o600 });
          await rename(tmp, filePath);
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
        return { path: filePath, ...(name ? { name } : {}), ...(mime ? { mime } : {}), size: bytes.length };
      }
      if (isGmailWrite(tool)) {
        const blocked = await approveWrite(ctx, account, tool, args, signal ?? ctx.signal);
        if (blocked) throw new MessagingError("not_permitted", blocked.reason);
      }
      return api.call(account, tool, args, signal);
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Gmail needs Pi's interactive terminal.", "error");
      const variable = secretVariable(account);
      const current = entry(account)?.clientId;
      if (!current) {
        const readyToStart = await ctx.ui.confirm(
          "Connect a Gmail account",
          [
            "Gmail uses the Gmail REST API directly with your own Google OAuth Desktop client. In a browser:",
            `1. Open ${SETUP_GUIDE}, enable the Gmail API (gmail.googleapis.com) in your project, and create an OAuth client ID of type "Desktop app".`,
            '2. Click "Download JSON" to save the client file (client_secret_….json). It holds the Client Secret, which Google shows only now.',
            "3. If your OAuth consent screen is in Testing mode, add your Gmail address under Test users.",
            "Continue when the file is downloaded (or if you already have one).",
          ].join("\n"),
        );
        if (!readyToStart) return ctx.ui.notify("Nothing was changed.", "info");
      }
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
          return ctx.ui.notify(`${(error as Error).message} (Google's "Download JSON"). Nothing was changed.`, "error");
        }
      }
      if (!clientId) {
        return ctx.ui.notify("That is neither a client file nor a Google OAuth Client ID, which looks like 1234567890-abc123.apps.googleusercontent.com. Nothing was changed.", "error");
      }
      const saved = { ...(entry(account) ?? { provider: "gmail" as const, account, permissions: ["read" as const] }), clientId };
      const next = withAccount(deps.config(), saved);
      let previous: GmailClient | undefined;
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
        if (deps.config() === next) {
          return ctx.ui.notify(`The Gmail account was saved, but Pi could not refresh its state (${why}): choose Check the setup.`, "warning");
        }
        if (rollbackFailed) {
          return ctx.ui.notify(`The Gmail account could not be saved (${why}), and its saved secret could not be put back (${rollbackFailed}): choose Check the setup.`, "error");
        }
        return ctx.ui.notify(`The Gmail account could not be saved (${why}). Nothing was changed.`, "error");
      }

      const original = source ? ` Delete ${shownPath(source)}, or keep it somewhere private: it holds the Client Secret, and Pi now has its own copy.` : "";
      const resolvedClient = await getClient(account);
      if (!resolvedClient) {
        return ctx.ui.notify(
          `Saved. Pi has no Client Secret for this Client ID: choose Check the setup and give its downloaded client file, or set ${variable} in your shell profile and start Pi again from a new terminal.`,
          "warning",
        );
      }

      const existingToken = await tokens.tokenFor(account, clientId);
      if (existingToken) {
        const reauth = await ctx.ui.confirm(
          `Already signed in to "${named(account)}"`,
          `This account already has a saved Gmail sign-in${existingToken.email ? ` (${existingToken.email})` : ""}. Sign in again in the browser to replace it?`,
        );
        if (!reauth) {
          await refreshAccount(account);
          return ctx.ui.notify(`Kept existing Gmail sign-in for "${named(account)}".${original}`, "info");
        }
      }

      const controller = new AbortController();
      const stop = () => controller.abort();
      if (ctx.signal?.aborted) stop();
      ctx.signal?.addEventListener("abort", stop, { once: true });
      open.add(controller);
      try {
        const runAuth = deps.authorize ?? authorizeGmail;
        const token = await runAuth(resolvedClient, {
          fetch: deps.fetch,
          signal: controller.signal,
          onAuthUrl: (url) => ctx.ui.notify(`Opening browser to sign in to Gmail. If it does not open, visit:\n${url}`, "info"),
        });
        await tokens.write(account, token);
        ready.set(account, { email: token.email });
        const allowed = saved.permissions.join(", ") || "nothing";
        ctx.ui.notify(
          `Signed in to Gmail${token.email ? ` as ${token.email}` : ""}. The model may do only what this account allows in /messaging (now: ${allowed}).${original}`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(`Gmail account saved, but sign-in did not complete (${(error as Error).message}). Choose Check the setup to try again.${original}`, "warning");
      } finally {
        open.delete(controller);
        ctx.signal?.removeEventListener("abort", stop);
      }
    },

    async disconnect(ctx, account) {
      const go = await ctx.ui.confirm(
        `Disconnect the Gmail account "${named(account)}"?`,
        [
          "Pi stops offering this mailbox and forgets its Client ID, Client Secret, and saved OAuth tokens. Your mail is not touched.",
          `Pi will attempt to revoke the OAuth token with Google. You can also check ${REVOKE_PAGE}.`,
          `If you set ${secretVariable(account)} in your shell profile, remove it there.`,
        ].join("\n\n"),
      );
      if (!go) return;
      const savedToken = await tokens.read(account);
      const next = withoutAccount(deps.config(), "gmail", account);
      const problems: string[] = [];
      let secretError: unknown;
      try {
        await deps.save(next, {
          afterCommit: async () => {
            try {
              await secrets.remove(account);
              await tokens.remove(account);
            } catch (error) {
              secretError = error;
            }
          },
        });
      } catch (error) {
        if (deps.config() !== next) return ctx.ui.notify(`The Gmail account "${named(account)}" was not disconnected (${(error as Error).message}).`, "error");
        problems.push(`Pi could not refresh its state (${(error as Error).message})`);
      }
      ready.delete(account);
      if (savedToken?.refreshToken) await revokeToken(savedToken.refreshToken, deps.fetch);
      if (secretError) problems.push(`its saved secret or token could not be deleted (${(secretError as Error).message})`);
      if (problems.length) return ctx.ui.notify(`Disconnected the Gmail account "${named(account)}", but ${problems.join(", and ")}.`, "warning");
      ctx.ui.notify(`Disconnected the Gmail account "${named(account)}".`, "info");
    },

    async uninstall() {
      const all = accounts();
      const notes: string[] = [];
      let secretError: unknown;
      const savedTokens = await Promise.all(all.map((a) => tokens.read(a.account)));
      if (all.length) {
        const next = all.reduce((config, a) => withoutAccount(config, "gmail", a.account), deps.config());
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
          if (deps.config() !== next) {
            return { notes: [`The Gmail accounts could not be removed (${(error as Error).message}).`], complete: false };
          }
          notes.push(`Pi could not refresh its state (${(error as Error).message}).`);
        }
        for (const a of all) ready.delete(a.account);
      } else {
        try {
          await (deps.withSnapshot ? deps.withSnapshot(() => secrets.removeAll()) : secrets.removeAll());
        } catch (error) {
          secretError = error;
        }
      }
      for (const token of savedTokens) {
        if (token?.refreshToken) await revokeToken(token.refreshToken, deps.fetch);
      }
      // Downloaded Gmail attachments are kept on disk (never deleted automatically on uninstall).
      if (secretError) {
        return { notes: [...notes, `The saved Gmail secrets could not be deleted (${(secretError as Error).message}): choose Uninstall again.`], complete: false };
      }
      if (!all.length) return { notes, complete: true };
      const variables = all.map((a) => secretVariable(a.account)).filter((v) => deps.env[v]);
      return {
        notes: [
          ...notes,
          `Revoked saved Gmail tokens (you can also verify at ${REVOKE_PAGE}).${variables.length ? ` Remove ${variables.join(", ")} from your shell profile.` : ""}`,
        ],
        complete: true,
      };
    },

    usable: (account) => ready.has(account),

    async status(account) {
      const variable = secretVariable(account);
      if (!entry(account)?.clientId) return "No Client ID saved: choose Check the setup.";
      if (!(await clientSecret(account))) return `No Client Secret for this Client ID: choose Check the setup and give its downloaded client file, or set ${variable} in your shell profile.`;
      if (!ready.has(account)) return "Not signed in to Gmail yet: choose Check the setup to sign in.";
      const email = ready.get(account)?.email;
      return email ? `Gmail REST API — signed in as ${email}.` : "Gmail REST API — signed in.";
    },

    async shutdown() {
      for (const controller of open) controller.abort();
    },

    guard(event) {
      const target = PATH_TOOLS.has(event.toolName) ? event.input.path : SHELL_TOOLS.has(event.toolName) ? event.input.command : undefined;
      if (typeof target !== "string") return undefined;
      const text = target.toLowerCase();
      const unescaped = event.toolName === "bash" ? text.replace(/\\/g, "") : text;
      if (text.includes(SECRETS_DIR) || NAMES_CLIENT_FILE.test(text) || NAMES_CLIENT_FILE.test(unescaped) || (SHELL_TOOLS.has(event.toolName) && /pi_messaging_gmail\w*client_secret/.test(text))) {
        return "Blocked: Gmail OAuth secrets and tokens (Pi's saved copies, downloaded client_secret_*.json files and their environment variables) are off limits to the model.";
      }
      return undefined;
    },
  };
}
