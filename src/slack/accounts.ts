// Slack workspaces: direct Slack Web API access using the user's own Slack App (OAuth 2.0 user token)
// and optional Socket Mode App-Level Token (xapp-) for real-time push notifications.
// The Client ID is in this package's settings; Client Secret, App-Level Token and OAuth tokens are
// kept in private 0600 files inside pi-messaging-bridge-slack/ (or from ${VAR}).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DEFAULT_ACCOUNT, serverName } from "../bridges/instance.ts";
import { isSlackAppToken, isSlackClientId, withAccount, withoutAccount } from "../config.ts";
import { MessagingError } from "../errors.ts";
import { isClientSecret, isSafeDir, shownPath } from "../gmail/client-file.ts";
import { forgetSlackWorkspace, knownChannel } from "../providers/slack/index.ts";
import { enqueueReview, isSlackWrite, promptSecret, reviewSlack, slackWriteProblem } from "../review.ts";
import type { BridgeAccounts, SaveHooks } from "../types/bridges.ts";
import type { Config } from "../types/config.ts";
import type { SlackClient, SlackFetch, SlackOAuthOptions, SlackSecretRecord, SlackToken } from "../types/slack.ts";
import { createSlackApi } from "./api.ts";
import { authorizeSlack, revokeSlackToken, slackAppManifest, slackSecretStore, slackTokenStore } from "./oauth.ts";

const APPS_PORTAL = "https://api.slack.com/apps";
export const SLACK_SECRETS_DIR = "pi-messaging-bridge-slack";
const DOWNLOADS_DIR = "pi-messaging-bridge-downloads";
const MAX_FILENAME_BYTES = 120;
const BIDI_AND_CONTROL = /[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/g;
const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

type SlackDeps = {
  agentDir: string;
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  env: NodeJS.ProcessEnv;
  fetch?: SlackFetch;
  /** Injectable OAuth flow for tests. */
  authorize?(client: SlackClient, options?: SlackOAuthOptions): Promise<SlackToken>;
};

/** The environment variable holding an account's Slack Client Secret. */
export function slackSecretVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_SLACK_CLIENT_SECRET" : `PI_MESSAGING_SLACK_${account.toUpperCase().replaceAll("-", "_")}_CLIENT_SECRET`;
}

/** The environment variable holding an account's Slack Socket Mode App-Level Token (xapp-...). */
export function slackAppTokenVariable(account: string): string {
  return account === DEFAULT_ACCOUNT ? "PI_MESSAGING_SLACK_APP_TOKEN" : `PI_MESSAGING_SLACK_${account.toUpperCase().replaceAll("-", "_")}_APP_TOKEN`;
}

const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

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

function safeAttachmentName(raw: string | undefined, messageTs: string, fileId: string): string {
  const cleaned = basename(String(raw ?? "").replace(/\\/g, "/"))
    .replace(BIDI_AND_CONTROL, "_")
    .replace(/^\.+/, "")
    .trim();
  const base = truncateUtf8(cleaned, MAX_FILENAME_BYTES);
  const prefix = createHash("sha256").update(`${messageTs}\0${fileId}`).digest("hex").slice(0, 12);
  return `${prefix}-${base || "attachment"}`;
}

export function createSlackAccounts(deps: SlackDeps): BridgeAccounts {
  const ready = new Map<string, { teamId?: string; teamName?: string; userId?: string; userName?: string }>();
  const open = new Set<AbortController>();
  const dir = join(deps.agentDir, SLACK_SECRETS_DIR);
  const secrets = slackSecretStore(dir);
  const tokens = slackTokenStore(dir);

  const accounts = () => deps.config().accounts.filter((a) => a.provider === "slack");
  const entry = (account: string) => accounts().find((a) => a.account === account);
  const named = (account: string) => {
    const label = entry(account)?.label;
    return label ? `${label} (${account})` : account;
  };

  async function getClient(account: string): Promise<SlackClient | undefined> {
    const clientId = entry(account)?.clientId;
    if (!clientId) return undefined;
    const fromEnv = deps.env[slackSecretVariable(account)];
    if (fromEnv && isClientSecret(fromEnv)) return { clientId, clientSecret: fromEnv };
    const saved = await secrets.secretFor(account, clientId);
    return saved ? { clientId: saved.clientId, clientSecret: saved.clientSecret } : undefined;
  }

  async function getAppToken(account: string): Promise<string | undefined> {
    const fromEnv = deps.env[slackAppTokenVariable(account)];
    if (fromEnv && isSlackAppToken(fromEnv)) return fromEnv;
    const clientId = entry(account)?.clientId;
    if (!clientId) return undefined;
    const saved = await secrets.secretFor(account, clientId);
    return saved?.appToken;
  }

  const api = createSlackApi({ getClient, tokens, fetch: deps.fetch });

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
    ready.set(account, {
      teamId: token.teamId,
      teamName: token.teamName,
      userId: token.userId,
      userName: token.userName,
    });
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
      return { block: true, reason: `The Slack account "${account}" is not signed in through pi-messaging-bridge, so its tools are blocked. The user can check it with /messaging.` };
    }
    if (!isSlackWrite(tool)) return undefined;
    const problem = slackWriteProblem(input);
    if (problem) return { block: true, reason: problem };
    if (!interactive(ctx)) return { block: true, reason: "Slack messages are reviewed in Pi's interactive terminal, which this session does not have. Nothing was sent." };
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    open.add(controller);
    const info = ready.get(account);
    const who = [info?.teamName, info?.userName ? `@${info.userName}` : undefined].filter(Boolean).join(" · ");
    const from = who ? `Slack workspace "${named(account)}" (${who})` : `Slack workspace "${named(account)}"`;
    const channel = knownChannel(serverName("slack", account), String(input.channel));
    const approved = await enqueueReview(() => reviewSlack(ctx, input, from, channel, controller.signal)).catch(() => false);
    open.delete(controller);
    signal?.removeEventListener("abort", stop);
    return approved ? undefined : { block: true, reason: "The user did not approve this Slack message. Nothing was sent. Do not retry unless the user asks." };
  }

  async function downloadAttachment(account: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const channel = str(args.channel);
    const messageTs = str(args.messageTs);
    const requestedFileId = str(args.fileId);
    if (!channel || !messageTs) {
      throw new MessagingError("invalid_request", "channel and messageTs are required to download a Slack attachment.");
    }
    // Verify the file belongs to this conversation and message before fetching its private URL.
    const hist = (await api.call(account, "conversations.history", { channel, latest: messageTs, oldest: messageTs, inclusive: true, limit: 1 }, signal)) as Record<string, unknown>;
    const msgs = Array.isArray(hist.messages) ? hist.messages.filter(isRecord) : [];
    const msg = msgs.find((m) => str(m.ts) === messageTs) ?? msgs[0];
    const files = msg && Array.isArray(msg.files) ? msg.files.filter(isRecord) : [];
    const file = requestedFileId ? files.find((f) => str(f.id) === requestedFileId) : files[0];
    if (!file) {
      throw new MessagingError("invalid_request", "No matching Slack file was found on that message.");
    }
    const fileId = str(file.id) ?? "file";
    const downloadUrl = str(file.url_private_download) ?? str(file.url_private);
    if (!downloadUrl) {
      throw new MessagingError("provider_error", "Slack did not provide a private download URL for that file.");
    }
    const bytes = await api.downloadFile(account, downloadUrl, signal);
    const rootDir = join(deps.agentDir, DOWNLOADS_DIR);
    const slackDir = join(rootDir, "slack");
    const accountDir = join(slackDir, account);
    for (const d of [rootDir, slackDir, accountDir]) {
      if (!(await isSafeDir(d))) throw new MessagingError("provider_error", `${d} is not a folder.`);
    }
    await mkdir(accountDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(accountDir, 0o700);
    const name = str(file.name) ?? str(file.title);
    const mime = str(file.mimetype);
    const filePath = join(accountDir, safeAttachmentName(name, messageTs, fileId));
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

  async function removeCredentials(account: string): Promise<void> {
    const saved = await tokens.read(account);
    if (saved?.accessToken) await revokeSlackToken(saved.accessToken, deps.fetch);
    await tokens.remove(account).catch(() => undefined);
    await secrets.remove(account).catch(() => undefined);
    ready.delete(account);
    forgetSlackWorkspace(serverName("slack", account));
  }

  return {
    provider: "slack",

    async register(_ctx, names) {
      for (const account of [...ready.keys()]) if (!names.includes(account)) ready.delete(account);
      for (const account of names) await refreshAccount(account);
    },

    async approve(event, ctx, account, tool) {
      return approveWrite(ctx, account, tool, event.input as Record<string, unknown>, ctx.signal);
    },

    async call(ctx, account, tool, args, signal) {
      if (tool === "download_attachment") return downloadAttachment(account, args, signal);
      if (isSlackWrite(tool)) {
        const blocked = await approveWrite(ctx, account, tool, args, signal ?? ctx.signal);
        if (blocked) throw new MessagingError("not_permitted", blocked.reason);
      }
      return api.call(account, tool, args, signal);
    },

    async connect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Connecting Slack needs Pi's interactive terminal.", "error");
      const secretVar = slackSecretVariable(account);
      const appTokenVar = slackAppTokenVariable(account);
      const current = entry(account)?.clientId;
      if (!current) {
        const manifestJson = JSON.stringify(slackAppManifest(), null, 2);
        const readyToStart = await ctx.ui.confirm(
          "Connect a Slack workspace",
          [
            "Slack uses the Slack Web API directly with your own Slack App (and Socket Mode for push notifications). In a browser:",
            `1. Open ${APPS_PORTAL}, click "Create New App" → "From a manifest", pick your workspace, and paste this JSON manifest:`,
            manifestJson,
            '2. Open "Basic Information" and copy the Client ID and Client Secret.',
            '3. (Optional, for push notifications) Under "Basic Information" → "App-Level Tokens", create a token with scope connections:write (starts with xapp-).',
            "Continue when your Slack App is ready.",
          ].join("\n"),
        );
        if (!readyToStart) return ctx.ui.notify("Nothing was changed.", "info");
      }

      const typedId = await ctx.ui.input(
        current ? `Slack Client ID (press Enter to keep ${current}):` : "Slack Client ID (from Basic Information, e.g. 1234567890.1234567890123):",
        current ?? "",
      );
      if (typedId === undefined) return ctx.ui.notify("Nothing was changed.", "info");
      const clientId = typedId.trim() || current;
      if (!clientId || !isSlackClientId(clientId)) {
        return ctx.ui.notify("That is not a valid Slack Client ID (expected digits.digits). Nothing was changed.", "error");
      }

      const existingSecret = await secrets.secretFor(account, clientId);
      const envSecret = deps.env[secretVar];
      let clientSecret = envSecret && isClientSecret(envSecret) ? envSecret : existingSecret?.clientSecret;
      if (!clientSecret) {
        const entered = await promptSecret(
          ctx,
          "Slack Client Secret",
          `Paste the Client Secret from Basic Information (stored in ${shownPath(join(dir, `${account}.json`))}, mode 0600; or set ${secretVar}).`,
        );
        if (entered === undefined) return ctx.ui.notify("Nothing was changed.", "info");
        if (!isClientSecret(entered.trim())) {
          return ctx.ui.notify("That does not look like a valid Slack Client Secret. Nothing was changed.", "error");
        }
        clientSecret = entered.trim();
      }

      const existingAppToken = existingSecret?.appToken;
      const envAppToken = deps.env[appTokenVar];
      let appToken = envAppToken && isSlackAppToken(envAppToken) ? envAppToken : existingAppToken;
      const wantAppToken = await ctx.ui.confirm(
        "Socket Mode push notifications (optional)",
        appToken
          ? "A Socket Mode App-Level Token (xapp-) is already configured. Do you want to replace it?"
          : `Do you want to enter a Socket Mode App-Level Token (xapp-…) now for real-time push notifications? (You can also set ${appTokenVar} or add it later.)`,
      );
      if (wantAppToken) {
        const enteredApp = await promptSecret(
          ctx,
          "Slack App-Level Token (xapp-)",
          "Paste the App-Level Token with scope connections:write (starts with xapp-).",
        );
        if (enteredApp === undefined) return ctx.ui.notify("Nothing was changed.", "info");
        if (!isSlackAppToken(enteredApp.trim())) {
          return ctx.ui.notify("That does not look like a Slack App-Level Token (expected xapp-…). Nothing was changed.", "error");
        }
        appToken = enteredApp.trim();
      }

      const controller = new AbortController();
      open.add(controller);
      let token: SlackToken;
      try {
        const authFn = deps.authorize ?? authorizeSlack;
        token = await authFn(
          { clientId, clientSecret },
          {
            fetch: deps.fetch,
            signal: controller.signal,
            onAuthUrl: (url) => ctx.ui.notify(`Opening Slack sign-in in your browser. If it does not open, visit:\n${url}`, "info"),
          },
        );
      } catch (error) {
        return ctx.ui.notify((error as Error).message, "error");
      } finally {
        open.delete(controller);
      }

      const savedEntry = {
        ...(entry(account) ?? { provider: "slack" as const, account, permissions: ["read" as const] }),
        clientId,
        ...(token.teamName && !entry(account)?.label ? { label: token.teamName } : {}),
      };
      const next = withAccount(deps.config(), savedEntry);
      let previousSecret: SlackSecretRecord | undefined;
      let previousToken: SlackToken | undefined;
      try {
        await deps.save(next, {
          beforeCommit: async () => {
            previousSecret = await secrets.read(account);
            previousToken = await tokens.read(account);
            if (!envSecret || appToken) {
              await secrets.write(account, { clientId, clientSecret, ...(appToken ? { appToken } : {}) });
            }
            await tokens.write(account, token);
          },
          rollback: async () => {
            if (previousSecret) await secrets.write(account, previousSecret);
            else await secrets.remove(account);
            if (previousToken) await tokens.write(account, previousToken);
            else await tokens.remove(account);
          },
        });
      } catch (error) {
        return ctx.ui.notify(`Could not save Slack account: ${(error as Error).message}`, "error");
      }

      await refreshAccount(account);
      const who = [token.teamName, token.userName ? `@${token.userName}` : undefined].filter(Boolean).join(" · ");
      ctx.ui.notify(`Connected Slack workspace "${account}"${who ? ` (${who})` : ""}. Read-only until you grant more permissions in /messaging.`, "info");
    },

    async disconnect(ctx, account) {
      if (!interactive(ctx)) return ctx.ui.notify("Disconnecting Slack needs Pi's interactive terminal.", "error");
      const confirmed = await ctx.ui.confirm(
        `Disconnect Slack "${named(account)}"?`,
        "This revokes the local Slack token, removes the saved credentials and removes this workspace from pi-messaging-bridge.",
      );
      if (!confirmed) return ctx.ui.notify("Nothing was changed.", "info");
      await removeCredentials(account);
      await deps.save(withoutAccount(deps.config(), "slack", account));
      ctx.ui.notify(`Disconnected Slack workspace "${account}".`, "info");
    },

    async uninstall(_ctx, _choices) {
      const notes: string[] = [];
      for (const acc of accounts()) {
        try {
          await removeCredentials(acc.account);
        } catch (error) {
          notes.push(`Slack "${acc.account}": ${(error as Error).message}`);
        }
      }
      return { notes, complete: notes.length === 0 };
    },

    usable(account) {
      return ready.has(account);
    },

    async status(account) {
      const cfg = entry(account);
      if (!cfg?.clientId) return "not configured";
      const client = await getClient(account);
      if (!client) return `missing Client Secret (set ${slackSecretVariable(account)} or reconnect in /messaging)`;
      const token = await tokens.tokenFor(account, client.clientId);
      if (!token) return "not signed in";
      const appTok = await getAppToken(account);
      const who = [token.teamName, token.userName ? `@${token.userName}` : undefined].filter(Boolean).join(" · ");
      const socket = appTok ? "Socket Mode token set" : "no Socket Mode token";
      return who ? `signed in (${who}) · ${socket}` : `signed in · ${socket}`;
    },

    async shutdown(_reason) {
      for (const controller of open) controller.abort();
      open.clear();
    },

    guard(event) {
      if (PATH_TOOLS.has(event.toolName)) {
        const text = Object.values(event.input).filter((v): v is string => typeof v === "string").join("\n");
        if (text.includes(SLACK_SECRETS_DIR)) {
          return `Blocked: ${SLACK_SECRETS_DIR} holds private Slack credentials and tokens.`;
        }
      }
      if (SHELL_TOOLS.has(event.toolName)) {
        const cmd = String(event.input.command ?? "");
        if (cmd.includes(SLACK_SECRETS_DIR) || /PI_MESSAGING_SLACK_[A-Z0-9_]*(?:CLIENT_SECRET|APP_TOKEN)/.test(cmd)) {
          return "Blocked: shell commands may not read pi-messaging-bridge Slack credentials.";
        }
      }
      return undefined;
    },
  };
}
