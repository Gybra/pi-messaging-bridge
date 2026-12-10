// Google OAuth 2.0 loopback (PKCE) sign-in, token refresh, revocation, and private token storage for Gmail REST API v1.
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isGoogleClientId } from "../config.ts";
import { readSmallJson, shownPath } from "./client-file.ts";
import type { GmailClient, GmailFetch, GmailOAuthOptions, GmailToken } from "../types/gmail.ts";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const MAX_TOKEN_FILE = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function validToken(value: unknown): value is GmailToken {
  if (!isRecord(value)) return false;
  if (typeof value.clientId !== "string" || !isGoogleClientId(value.clientId)) return false;
  if (typeof value.refreshToken !== "string" || value.refreshToken.trim() === "") return false;
  if (value.accessToken !== undefined && typeof value.accessToken !== "string") return false;
  if (value.expiresAt !== undefined && (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt))) return false;
  if (value.email !== undefined && typeof value.email !== "string") return false;
  return true;
}

/** Keeps each Gmail account's OAuth tokens in a 0600 file bound to its Client ID. */
export function tokenStore(dir: string) {
  const file = (account: string) => join(dir, `${account}.token.json`);

  async function safeDir(): Promise<boolean> {
    const info = await lstat(dir).catch(() => undefined);
    return info === undefined || info.isDirectory();
  }

  async function read(account: string): Promise<GmailToken | undefined> {
    if (!(await safeDir())) return undefined;
    try {
      const value = await readSmallJson(file(account), MAX_TOKEN_FILE);
      return validToken(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  async function write(account: string, token: GmailToken): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory()) throw new Error(`${shownPath(dir)} is not a folder`);
    await chmod(dir, 0o700);
    const tmp = `${file(account)}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(token), { mode: 0o600, flag: "wx" });
      await rename(tmp, file(account));
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  return {
    /** Returns the saved token only when it belongs to this Client ID. */
    async tokenFor(account: string, clientId: string): Promise<GmailToken | undefined> {
      const saved = await read(account);
      return saved?.clientId === clientId ? saved : undefined;
    },
    read,
    write,
    async remove(account: string): Promise<void> {
      if (!(await safeDir())) throw new Error(`${shownPath(dir)} is not a folder`);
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
          ? ["cmd", ["/c", "start", "", url]]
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

/** Runs a loopback OAuth 2.0 + PKCE flow in the user's browser and returns the Gmail token. */
export async function authorizeGmail(client: GmailClient, options: GmailOAuthOptions = {}): Promise<GmailToken> {
  const fetchFn: GmailFetch = options.fetch ?? fetch;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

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
        finish(new Error("Gmail sign-in failed: OAuth state mismatch."));
        return;
      }
      const err = parsed.searchParams.get("error");
      if (err) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Sign-in cancelled", "You can close this tab and return to Pi."));
        finish(new Error(`Gmail sign-in was cancelled or denied (${err}).`));
        return;
      }
      const authCode = parsed.searchParams.get("code");
      if (!authCode) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Sign-in failed", "Missing authorization code. Return to Pi and try again."));
        finish(new Error("Gmail sign-in failed: missing authorization code."));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(htmlPage("Signed in to Gmail", "You can close this tab and return to Pi."));
      finish(undefined, authCode);
    });

    const finish = (err?: Error, authCode?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      server.close();
      if (err) reject(err);
      else resolve({ code: authCode!, redirectUri });
    };

    const onAbort = () => finish(new Error("Gmail sign-in was cancelled."));
    const timer = setTimeout(() => finish(new Error("Gmail sign-in timed out waiting for the browser callback.")), timeoutMs);
    timer.unref?.();
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    server.on("error", (err) => finish(err));

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        finish(new Error("Could not bind loopback callback port."));
        return;
      }
      redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const url = new URL(AUTH_URL);
      url.searchParams.set("client_id", client.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", GMAIL_SCOPE);
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("state", state);
      const authUrl = url.toString();
      options.onAuthUrl?.(authUrl);
      Promise.resolve((options.openBrowser ?? defaultOpenBrowser)(authUrl)).catch(() => undefined);
    });
  });

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: options.signal,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const detail = typeof data.error_description === "string" ? data.error_description : typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
    throw new Error(`Google rejected the authorization code (${detail}).`);
  }
  const accessToken = typeof data.access_token === "string" ? data.access_token : undefined;
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : undefined;
  if (!accessToken || !refreshToken) {
    throw new Error("Google did not return a refresh token. Revoke this app at myaccount.google.com/connections and sign in again.");
  }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
  const expiresAt = Date.now() + expiresIn * 1000;

  let email: string | undefined;
  try {
    const profileRes = await fetchFn(PROFILE_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: options.signal });
    if (profileRes.ok) {
      const profile = (await profileRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof profile.emailAddress === "string" && profile.emailAddress) email = profile.emailAddress;
    }
  } catch {
    // Non-fatal: the token is still usable without the profile email.
  }

  return { clientId: client.clientId, refreshToken, accessToken, expiresAt, ...(email ? { email } : {}) };
}

/** Exchanges a saved refresh token for a fresh access token. */
export async function refreshAccessToken(
  client: GmailClient,
  refreshToken: string,
  fetchFn: GmailFetch = fetch,
  signal?: AbortSignal,
): Promise<{ accessToken: string; expiresAt: number; refreshToken?: string }> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
  });
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof data.error === "string" ? data.error : "";
    const detail = typeof data.error_description === "string" ? data.error_description : code || `HTTP ${res.status}`;
    const err = new Error(`Gmail token refresh failed (${detail}).`);
    (err as Error & { oauthError?: string }).oauthError = code;
    throw err;
  }
  const accessToken = typeof data.access_token === "string" ? data.access_token : undefined;
  if (!accessToken) throw new Error("Gmail token refresh returned no access token.");
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
  const rotated = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : undefined;
  return { accessToken, expiresAt: Date.now() + expiresIn * 1000, ...(rotated ? { refreshToken: rotated } : {}) };
}

/** Best-effort revocation of an OAuth token at Google when disconnecting or uninstalling. */
export async function revokeToken(token: string, fetchFn: GmailFetch = fetch): Promise<void> {
  try {
    await fetchFn(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Best-effort: local deletion still proceeds even if offline.
  }
}
