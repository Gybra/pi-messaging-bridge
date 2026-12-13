// Direct Slack Web API client with optional single-flight token rotation refresh and safe attachment downloads.
import { MessagingError } from "../errors.ts";
import { refreshSlackToken, type slackTokenStore } from "./oauth.ts";
import type { SlackClient, SlackFetch } from "../types/slack.ts";

const SLACK_API_BASE = "https://slack.com/api/";
const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 35 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const GET_METHODS = new Set([
  "conversations.list",
  "conversations.info",
  "conversations.history",
  "conversations.replies",
  "search.messages",
  "users.list",
  "users.info",
  "files.info",
]);

const POST_METHODS = new Set([
  "chat.postMessage",
  "chat.scheduleMessage",
  "chat.scheduledMessages.list",
  "chat.deleteScheduledMessage",
  "conversations.mark",
  "auth.test",
]);

const AUTH_ERRORS = new Set(["not_authed", "invalid_auth", "account_inactive", "token_revoked", "token_expired"]);

const withTimeout = (signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS));

type SlackApiDeps = {
  getClient(account: string): Promise<SlackClient | undefined>;
  tokens: ReturnType<typeof slackTokenStore>;
  fetch?: SlackFetch;
  maxDownloadBytes?: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isAllowedSlackFileUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && (parsed.hostname === "slack.com" || parsed.hostname.endsWith(".slack.com"));
  } catch {
    return false;
  }
}

function toQuery(args: Record<string, unknown>): URLSearchParams {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") query.set(k, String(v));
  }
  return query;
}

function mapSlackError(account: string, code: string, retryAfter?: string | null): MessagingError {
  if (AUTH_ERRORS.has(code)) {
    return new MessagingError("unavailable", `Slack sign-in for "${account}" expired or was revoked (${code}). Sign in again with /messaging.`);
  }
  if (code === "ratelimited") {
    return new MessagingError("provider_error", `Slack rate limit reached${retryAfter ? `; retry after ${retryAfter}s` : ""}.`);
  }
  return new MessagingError("provider_error", `Slack API error: ${code}.`);
}

export function createSlackApi(deps: SlackApiDeps) {
  const fetchFn: SlackFetch = deps.fetch ?? fetch;
  const maxDownloadBytes = deps.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
  const refreshing = new Map<string, Promise<string>>();

  async function getAccessToken(account: string, forceRefresh = false): Promise<string> {
    const client = await deps.getClient(account);
    if (!client) {
      throw new MessagingError("unavailable", `The slack account "${account}" has no saved OAuth client. Check /messaging.`);
    }
    const saved = await deps.tokens.tokenFor(account, client.clientId);
    if (!saved) {
      throw new MessagingError("unavailable", `The slack account "${account}" is not signed in. Sign in with /messaging.`);
    }
    const expired = saved.expiresAt !== undefined && saved.expiresAt <= Date.now() + REFRESH_SKEW_MS;
    if (!forceRefresh && !expired) return saved.accessToken;
    if (!saved.refreshToken) {
      if (forceRefresh) {
        throw new MessagingError("unavailable", `Slack sign-in for "${account}" expired or was revoked. Sign in again with /messaging.`);
      }
      return saved.accessToken;
    }

    const inflight = refreshing.get(account);
    if (inflight) return inflight;

    const promise = (async () => {
      try {
        const fresh = await refreshSlackToken(client, saved.refreshToken!, fetchFn, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
        const current = await deps.tokens.read(account);
        if (current && current.clientId === saved.clientId && current.refreshToken === saved.refreshToken) {
          await deps.tokens.write(account, {
            ...current,
            accessToken: fresh.accessToken,
            expiresAt: fresh.expiresAt,
            ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
          });
        }
        return fresh.accessToken;
      } catch (error) {
        const oauthError = (error as { oauthError?: string }).oauthError;
        if (oauthError === "invalid_refresh_token" || oauthError === "token_revoked") {
          throw new MessagingError("unavailable", `Slack sign-in for "${account}" expired or was revoked. Sign in again with /messaging.`);
        }
        throw new MessagingError("provider_error", (error as Error).message);
      } finally {
        refreshing.delete(account);
      }
    })();
    refreshing.set(account, promise);
    return promise;
  }

  async function call(account: string, method: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (!GET_METHODS.has(method) && !POST_METHODS.has(method)) {
      throw new MessagingError("unsupported", `Slack API method "${method}" is not supported.`);
    }
    const isGet = GET_METHODS.has(method);

    const run = async (forceRefresh: boolean) => {
      const token = await getAccessToken(account, forceRefresh);
      if (isGet) {
        const qs = toQuery(args).toString();
        return fetchFn(`${SLACK_API_BASE}${method}${qs ? `?${qs}` : ""}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: withTimeout(signal),
        });
      }
      return fetchFn(`${SLACK_API_BASE}${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(args),
        signal: withTimeout(signal),
      });
    };

    let res = await run(false);
    if (res.status === 429) {
      throw mapSlackError(account, "ratelimited", res.headers.get("retry-after"));
    }
    let data = await res.json().catch(() => undefined);
    if ((res.status === 401 || (isRecord(data) && data.ok === false && data.error === "token_expired"))) {
      res = await run(true);
      if (res.status === 429) throw mapSlackError(account, "ratelimited", res.headers.get("retry-after"));
      data = await res.json().catch(() => undefined);
    }
    if (!res.ok) {
      const code = isRecord(data) && typeof data.error === "string" ? data.error : `http_${res.status}`;
      throw mapSlackError(account, code, res.headers.get("retry-after"));
    }
    if (!isRecord(data) || data.ok !== true) {
      const code = isRecord(data) && typeof data.error === "string" ? data.error : "unknown_error";
      throw mapSlackError(account, code, res.headers.get("retry-after"));
    }
    return data;
  }

  async function downloadFile(account: string, fileUrl: string, signal?: AbortSignal): Promise<Buffer> {
    if (!isAllowedSlackFileUrl(fileUrl)) {
      throw new MessagingError("invalid_request", "Slack attachment URL must be an HTTPS *.slack.com URL.");
    }
    const token = await getAccessToken(account, false);
    let currentUrl = fileUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchFn(currentUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: withTimeout(signal),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new MessagingError("provider_error", "Slack file download returned an empty redirect.");
        const nextUrl = new URL(loc, currentUrl).toString();
        if (!isAllowedSlackFileUrl(nextUrl)) {
          throw new MessagingError("provider_error", "Refused to follow Slack attachment redirect to a non-Slack host.");
        }
        currentUrl = nextUrl;
        continue;
      }
      if (!res.ok) {
        throw new MessagingError("provider_error", `Slack file download failed (HTTP ${res.status}).`);
      }
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxDownloadBytes) {
        throw new MessagingError("provider_error", `Attachment exceeds the ${Math.round(maxDownloadBytes / (1024 * 1024)) || 1} MB download limit.`);
      }
      if (!res.body) return Buffer.alloc(0);
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxDownloadBytes) {
            await reader.cancel().catch(() => undefined);
            throw new MessagingError("provider_error", `Attachment exceeds the ${Math.round(maxDownloadBytes / (1024 * 1024)) || 1} MB download limit.`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    }
    throw new MessagingError("provider_error", "Slack file download exceeded redirect limit.");
  }

  return { call, downloadFile };
}
