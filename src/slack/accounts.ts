// Slack workspaces: direct Slack Web API access using the user's own Slack App (OAuth 2.0 user token)
// and optional Socket Mode App-Level Token (xapp-) for real-time push notifications.
// The Client ID is in this package's settings; Client Secret, App-Level Token and OAuth tokens are
// kept in private 0600 files inside pi-messaging-bridge-slack/ (or from ${VAR}).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { DEFAULT_ACCOUNT, serverName } from "../bridges/instance.ts";
import { isSlackAppToken, isSlackClientId, withAccount, withoutAccount } from "../config.ts";
import { MessagingError } from "../errors.ts";
import { isClientSecret, safeAttachmentName, shownPath, writeDownloadedFile } from "../gmail/client-file.ts";
import { forgetSlackWorkspace, knownChannel } from "../providers/slack/index.ts";
import { confirmScrollable, enqueueReview, isSlackWrite, promptSecret, reviewSlack, slackWriteProblem } from "../review.ts";
import type { SaveHooks } from "../types/bridges.ts";
import type { Config } from "../types/config.ts";
import type { SlackBridgeAccounts, SlackClient, SlackFetch, SlackOAuthOptions, SlackScheduledPreview, SlackSecretRecord, SlackToken } from "../types/slack.ts";
import { createSlackApi } from "./api.ts";
import { authorizeSlack, revokeSlackToken, slackAppManifest, slackSecretStore, slackTokenStore } from "./oauth.ts";

const APPS_PORTAL = "https://api.slack.com/apps";
export const SLACK_SECRETS_DIR = "pi-messaging-bridge-slack";
const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find", "grep"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

type SlackDeps = {
  agentDir: string;
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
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

export function createSlackAccounts(deps: SlackDeps): SlackBridgeAccounts {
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
    return saved?.clientSecret ? { clientId: saved.clientId, clientSecret: saved.clientSecret } : undefined;
  }

  async function getAppToken(account: string): Promise<string | undefined> {
    const fromEnv = deps.env[slackAppTokenVariable(account)];
    if (fromEnv && isSlackAppToken(fromEnv)) return fromEnv;
    const clientId = entry(account)?.clientId;
    if (!clientId) return undefined;
    const saved = await secrets.secretFor(account, clientId);
    return saved?.appToken;
  }

  async function getIdentity(account: string): Promise<{ teamId?: string; userId?: string } | undefined> {
    const cached = ready.get(account);
    if (cached) return { teamId: cached.teamId, userId: cached.userId };
    const clientId = entry(account)?.clientId;
    if (!clientId) return undefined;
    const tok = await tokens.tokenFor(account, clientId);
    return tok ? { teamId: tok.teamId, userId: tok.userId } : undefined;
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
    const problem = slackWriteProblem(tool, input);
    if (problem) return { block: true, reason: problem };
    const tail = tool === "chat.deleteScheduledMessage" ? "Nothing was cancelled." : tool === "chat.scheduleMessage" ? "Nothing was scheduled." : "Nothing was sent.";
    if (!interactive(ctx)) return { block: true, reason: `Slack messages are reviewed in Pi's interactive terminal, which this session does not have. ${tail}` };
    let scheduled: SlackScheduledPreview | undefined;
    if (tool === "chat.deleteScheduledMessage") {
      try {
        scheduled = await findScheduledMessage(account, String(input.channel), String(input.scheduled_message_id), signal);
      } catch {
        return { block: true, reason: "Could not load the scheduled message from Slack to review before cancelling. Nothing was cancelled." };
      }
      if (!scheduled) {
        return {
          block: true,
          reason: `Scheduled message ${String(input.scheduled_message_id)} was not found in channel ${String(input.channel)} (it may have already been sent or cancelled). Nothing was cancelled.`,
        };
      }
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    open.add(controller);
    const info = ready.get(account);
    const who = [info?.teamName, info?.userName ? `@${info.userName}` : undefined].filter(Boolean).join(" · ");
    const from = who ? `Slack workspace "${named(account)}" (${who})` : `Slack workspace "${named(account)}"`;
    const channel = knownChannel(serverName("slack", account), String(input.channel));
    const approved = await enqueueReview(() => reviewSlack(ctx, tool, input, from, channel, controller.signal, scheduled)).catch(() => false);
    open.delete(controller);
    signal?.removeEventListener("abort", stop);
    return approved ? undefined : { block: true, reason: `The user did not approve this Slack action. ${tail} Do not retry unless the user asks.` };
  }

  async function findScheduledMessage(account: string, channel: string, scheduledMessageId: string, signal?: AbortSignal): Promise<SlackScheduledPreview | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = (await api.call(
        account,
        "chat.scheduledMessages.list",
        { channel, limit: 100, ...(cursor ? { cursor } : {}) },
        signal,
      )) as Record<string, unknown>;
      const list = Array.isArray(res.scheduled_messages) ? res.scheduled_messages.filter(isRecord) : [];
      const found = list.find((m) => str(m.id) === scheduledMessageId);
      if (found) {
        const postAt = typeof found.post_at === "number" && Number.isSafeInteger(found.post_at) ? found.post_at : 0;
        const text = typeof found.text === "string" ? found.text : "";
        return { postAt, text };
      }
      const meta = isRecord(res.response_metadata) ? res.response_metadata : undefined;
      cursor = str(meta?.next_cursor);
      if (!cursor) break;
    }
    return undefined;
  }

  async function findMessage(account: string, channel: string, messageTs: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    const hist = (await api.call(account, "conversations.history", { channel, latest: messageTs, oldest: messageTs, inclusive: true, limit: 1 }, signal)) as Record<string, unknown>;
    const histMsgs = Array.isArray(hist.messages) ? hist.messages.filter(isRecord) : [];
    const exact = histMsgs.find((m) => str(m.ts) === messageTs);
    if (exact) return exact;

    // Thread replies are not returned by conversations.history; look up the exact ts via conversations.replies.
    const replies = (await api.call(
      account,
      "conversations.replies",
      { channel, ts: messageTs, oldest: messageTs, latest: messageTs, inclusive: true, limit: 2 },
      signal,
    )) as Record<string, unknown>;
    const replyMsgs = Array.isArray(replies.messages) ? replies.messages.filter(isRecord) : [];
    return replyMsgs.find((m) => str(m.ts) === messageTs);
  }

  async function downloadAttachment(account: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const channel = str(args.channel);
    const messageTs = str(args.messageTs);
    const requestedFileId = str(args.fileId);
    if (!channel || !messageTs) {
      throw new MessagingError("invalid_request", "channel and messageTs are required to download a Slack attachment.");
    }
    const msg = await findMessage(account, channel, messageTs, signal);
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
    const name = str(file.name) ?? str(file.title);
    const mime = str(file.mimetype);
    let filePath: string;
    try {
      filePath = await writeDownloadedFile(deps.agentDir, "slack", account, safeAttachmentName(name, messageTs, fileId), bytes);
    } catch (error) {
      throw new MessagingError("provider_error", (error as Error).message);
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
    getAppToken,
    getIdentity,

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
        const readyToStart = await confirmScrollable(
          ctx,
          "Connect a Slack workspace",
          [
            "Slack uses the Slack Web API directly with your own Slack App (and Socket Mode for push notifications). In a browser:",
            `1. Open ${APPS_PORTAL}, click "Create New App" → "From a manifest", pick your workspace, and paste this JSON manifest:`,
            manifestJson,
            '2. Open "Basic Information" and copy the Client ID and Client Secret.',
            '3. (Optional, for push notifications) Under "Basic Information" → "App-Level Tokens", create a token with scope connections:write (starts with xapp-).',
            "Continue when your Slack App is ready.",
          ].join("\n"),
          { label: "manifest", text: manifestJson },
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
      const envSecretRaw = deps.env[secretVar];
      const validEnvSecret = envSecretRaw && isClientSecret(envSecretRaw) ? envSecretRaw : undefined;
      let typedSecret: string | undefined;
      let clientSecret = validEnvSecret ?? existingSecret?.clientSecret;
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
        typedSecret = entered.trim();
        clientSecret = typedSecret;
      }

      const envAppTokenRaw = deps.env[appTokenVar];
      const validEnvAppToken = envAppTokenRaw && isSlackAppToken(envAppTokenRaw) ? envAppTokenRaw : undefined;
      const hasAppToken = Boolean(validEnvAppToken ?? existingSecret?.appToken);
      let typedAppToken: string | undefined;
      const wantAppToken = await ctx.ui.confirm(
        "Socket Mode push notifications (optional)",
        hasAppToken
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
        typedAppToken = enteredApp.trim();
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
      // Persist only user-typed secrets (never copy env-var secrets to disk), preserving prior saved fields.
      const diskClientSecret = typedSecret ?? existingSecret?.clientSecret;
      const diskAppToken = typedAppToken ?? existingSecret?.appToken;
      const nextSecretRecord: SlackSecretRecord | undefined =
        diskClientSecret || diskAppToken
          ? { clientId, ...(diskClientSecret ? { clientSecret: diskClientSecret } : {}), ...(diskAppToken ? { appToken: diskAppToken } : {}) }
          : undefined;

      let previousSecret: SlackSecretRecord | undefined;
      let previousToken: SlackToken | undefined;
      try {
        await deps.save(next, {
          beforeCommit: async () => {
            previousSecret = await secrets.read(account);
            previousToken = await tokens.read(account);
            if (nextSecretRecord) await secrets.write(account, nextSecretRecord);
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
      const target = PATH_TOOLS.has(event.toolName)
        ? Object.values(event.input).filter((v): v is string => typeof v === "string").join("\n")
        : SHELL_TOOLS.has(event.toolName)
          ? event.input.command
          : undefined;
      if (typeof target !== "string") return undefined;
      const text = target.toLowerCase();
      const unescaped = event.toolName === "bash" ? text.replace(/\\/g, "") : text;
      if (
        text.includes(SLACK_SECRETS_DIR) ||
        unescaped.includes(SLACK_SECRETS_DIR) ||
        (SHELL_TOOLS.has(event.toolName) && (/pi_messaging_slack_[a-z0-9_]*(?:client_secret|app_token)/.test(text) || /pi_messaging_slack_[a-z0-9_]*(?:client_secret|app_token)/.test(unescaped)))
      ) {
        return `Blocked: ${SLACK_SECRETS_DIR} holds private Slack credentials and tokens.`;
      }
      return undefined;
    },
  };
}
