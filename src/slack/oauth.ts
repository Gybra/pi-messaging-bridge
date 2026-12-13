// Slack OAuth 2.0 loopback sign-in, optional token rotation refresh, revocation, and private 0600 storage.
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { isSlackAppToken, isSlackClientId } from "../config.ts";
import { isClientSecret, isSafeDir, readSmallJson, shownPath, writePrivateJson } from "../gmail/client-file.ts";
import type { SlackClient, SlackFetch, SlackOAuthOptions, SlackSecretRecord, SlackToken } from "../types/slack.ts";

// Fixed loopback port distinct from Asana (53682) so users can paste the manifest redirect URL once.
export const SLACK_CALLBACK_PORT = 53683;
export const SLACK_USER_SCOPES = [
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  "search:read",
  "users:read",
  "files:read",
  "chat:write",
  "channels:write",
  "groups:write",
  "im:write",
  "mpim:write",
] as const;

const AUTH_URL = "https://slack.com/oauth/v2/authorize";
const TOKEN_URL = "https://slack.com/api/oauth.v2.access";
const AUTH_TEST_URL = "https://slack.com/api/auth.test";
const REVOKE_URL = "https://slack.com/api/auth.revoke";
const MAX_STORE_FILE = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** Ready-to-paste Slack App Manifest with loopback redirect, user scopes, and Socket Mode user events. */
export function slackAppManifest(name = "Pi Messaging Bridge") {
  return {
    display_information: {
      name,
      description: "Personal Slack access and notifications for Pi Messaging Bridge",
    },
    oauth_config: {
      redirect_urls: [`http://127.0.0.1:${SLACK_CALLBACK_PORT}/callback`],
      scopes: {
        user: [...SLACK_USER_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        user_events: ["message.channels", "message.groups", "message.im", "message.mpim"],
      },
      socket_mode_enabled: true,
      org_deploy_enabled: false,
    },
  };
}

function validSecretRecord(value: unknown): value is SlackSecretRecord {
  if (!isRecord(value)) return false;
  if (typeof value.clientId !== "string" || !isSlackClientId(value.clientId)) return false;
  if (value.clientSecret !== undefined && (typeof value.clientSecret !== "string" || !isClientSecret(value.clientSecret))) return false;
  if (value.appToken !== undefined && (typeof value.appToken !== "string" || !isSlackAppToken(value.appToken))) return false;
  return value.clientSecret !== undefined || value.appToken !== undefined;
}

function validToken(value: unknown): value is SlackToken {
  if (!isRecord(value)) return false;
  if (typeof value.clientId !== "string" || !isSlackClientId(value.clientId)) return false;
  if (typeof value.accessToken !== "string" || value.accessToken.trim() === "") return false;
  if (value.refreshToken !== undefined && (typeof value.refreshToken !== "string" || value.refreshToken.trim() === "")) return false;
  if (value.expiresAt !== undefined && (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt))) return false;
  if (value.teamId !== undefined && typeof value.teamId !== "string") return false;
  if (value.teamName !== undefined && typeof value.teamName !== "string") return false;
  if (value.userId !== undefined && typeof value.userId !== "string") return false;
  if (value.userName !== undefined && typeof value.userName !== "string") return false;
  return true;
}

/** Keeps each Slack account's Client Secret and optional Socket Mode App-Level Token in a 0600 file. */
export function slackSecretStore(dir: string) {
  const file = (account: string) => join(dir, `${account}.json`);

  async function read(account: string): Promise<SlackSecretRecord | undefined> {
    if (!(await isSafeDir(dir))) return undefined;
    try {
      const value = await readSmallJson(file(account), MAX_STORE_FILE);
      return validSecretRecord(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    async secretFor(account: string, clientId: string): Promise<SlackSecretRecord | undefined> {
      const saved = await read(account);
      return saved?.clientId === clientId ? saved : undefined;
    },
    read,
    write: (account: string, record: SlackSecretRecord) => writePrivateJson(dir, file(account), record),
    async remove(account: string): Promise<void> {
      if (!(await isSafeDir(dir))) throw new Error(`${shownPath(dir)} is not a folder`);
      await rm(file(account), { force: true });
    },
  };
}

/** Keeps each Slack account's OAuth user token in a 0600 file bound to its Client ID. */
export function slackTokenStore(dir: string) {
  const file = (account: string) => join(dir, `${account}.token.json`);

  async function read(account: string): Promise<SlackToken | undefined> {
    if (!(await isSafeDir(dir))) return undefined;
    try {
      const value = await readSmallJson(file(account), MAX_STORE_FILE);
      return validToken(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    async tokenFor(account: string, clientId: string): Promise<SlackToken | undefined> {
      const saved = await read(account);
      return saved?.clientId === clientId ? saved : undefined;
    },
    read,
    write: (account: string, token: SlackToken) => writePrivateJson(dir, file(account), token),
    async remove(account: string): Promise<void> {
      if (!(await isSafeDir(dir))) throw new Error(`${shownPath(dir)} is not a folder`);
      await rm(file(account), { force: true });
    },
  };
}

function defaultOpenBrowser(url: string): Promise<void> {
  return new Promise((resolve) => {
    const [cmd, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
    execFile(cmd, args, { windowsHide: true }, () => resolve());
  });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const htmlPage = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 16px"><h2>${title}</h2><p>${body}</p></body>`;

/** Runs a loopback OAuth 2.0 flow in the user's browser and returns the Slack user token. */
export async function authorizeSlack(client: SlackClient, options: SlackOAuthOptions = {}): Promise<SlackToken> {
  const fetchFn: SlackFetch = options.fetch ?? fetch;
  const state = randomBytes(24).toString("base64url");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const listenPort = options.port ?? SLACK_CALLBACK_PORT;

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let settled = false;
    let redirectUri = "";
    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsed.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      const returnedState = parsed.searchParams.get("state") ?? "";
      if (!safeEqual(returnedState, state)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Sign-in failed", "Invalid OAuth state. Return to Pi and try again."));
        finish(new Error("Slack sign-in failed: OAuth state mismatch."));
        return;
      }
      const err = parsed.searchParams.get("error");
      if (err) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Sign-in cancelled", "You can close this tab and return to Pi."));
        finish(new Error(`Slack sign-in was cancelled or denied (${err}).`));
        return;
      }
      const authCode = parsed.searchParams.get("code");
      if (!authCode) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Sign-in failed", "Missing authorization code. Return to Pi and try again."));
        finish(new Error("Slack sign-in failed: missing authorization code."));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Signed in to Slack", "You can close this tab and return to Pi."));
      finish(undefined, authCode);
    });

    const timer = setTimeout(() => finish(new Error("Slack sign-in timed out. Try again from /messaging.")), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish(new Error("Slack sign-in cancelled."));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    function finish(error?: Error, authCode?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      server.close();
      if (error) reject(error);
      else resolve({ code: authCode!, redirectUri });
    }

    server.on("error", (err) => finish(new Error(`Could not start local OAuth callback on port ${listenPort}: ${err.message}`)));
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        finish(new Error("Could not determine local callback port."));
        return;
      }
      redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const params = new URLSearchParams({
        client_id: client.clientId,
        user_scope: SLACK_USER_SCOPES.join(","),
        redirect_uri: redirectUri,
        state,
      });
      const authUrl = `${AUTH_URL}?${params}`;
      options.onAuthUrl?.(authUrl);
      Promise.resolve((options.openBrowser ?? defaultOpenBrowser)(authUrl)).catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
  });

  const exchange = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      redirect_uri: redirectUri,
    }).toString(),
    signal: options.signal,
  });
  const data = (await exchange.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  if (!exchange.ok || !isRecord(data) || data.ok !== true) {
    const codeErr = isRecord(data) ? str(data.error) : undefined;
    throw new Error(`Slack token exchange failed${codeErr ? `: ${codeErr}` : ` (HTTP ${exchange.status})`}.`);
  }

  const authedUser = isRecord(data.authed_user) ? data.authed_user : undefined;
  const accessToken = str(authedUser?.access_token);
  if (!accessToken) {
    throw new Error("Slack did not return a user access token. Check that User Token Scopes are configured in your Slack app.");
  }
  const refreshToken = str(authedUser?.refresh_token);
  const expiresIn = typeof authedUser?.expires_in === "number" ? authedUser.expires_in : undefined;
  const team = isRecord(data.team) ? data.team : undefined;

  let teamId = str(team?.id);
  let teamName = str(team?.name);
  let userId = str(authedUser?.id);
  let userName: string | undefined;

  try {
    const who = await fetchFn(AUTH_TEST_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: options.signal,
    });
    const whoData = (await who.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (who.ok && isRecord(whoData) && whoData.ok === true) {
      teamId ??= str(whoData.team_id);
      teamName ??= str(whoData.team);
      userId ??= str(whoData.user_id);
      userName = str(whoData.user);
    }
  } catch {
    // Best-effort identity enrichment; token is still valid.
  }

  return {
    clientId: client.clientId,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    ...(teamId ? { teamId } : {}),
    ...(teamName ? { teamName } : {}),
    ...(userId ? { userId } : {}),
    ...(userName ? { userName } : {}),
  };
}

/** Refreshes a rotating Slack OAuth user token via oauth.v2.access. */
export async function refreshSlackToken(
  client: SlackClient,
  refreshToken: string,
  fetchFn: SlackFetch = fetch,
  signal?: AbortSignal,
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
    signal,
  });
  const data = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  if (!res.ok || !isRecord(data) || data.ok !== true || !str(data.access_token)) {
    const oauthError = isRecord(data) ? str(data.error) : undefined;
    const err = new Error(`Slack token refresh failed${oauthError ? `: ${oauthError}` : ` (HTTP ${res.status})`}.`) as Error & { oauthError?: string };
    err.oauthError = oauthError;
    throw err;
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : undefined;
  return {
    accessToken: str(data.access_token)!,
    ...(str(data.refresh_token) ? { refreshToken: str(data.refresh_token) } : {}),
    ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
  };
}

/** Best-effort Slack token revocation on disconnect/uninstall. */
export async function revokeSlackToken(token: string, fetchFn: SlackFetch = fetch, signal?: AbortSignal): Promise<void> {
  try {
    await fetchFn(REVOKE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
  } catch {
    // Best-effort revocation; caller still removes local credentials.
  }
}
