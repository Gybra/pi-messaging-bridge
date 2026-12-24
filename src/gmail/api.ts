// Direct Gmail REST API v1 client with single-flight OAuth token refresh and 401 retry.
import { randomBytes } from "node:crypto";
import { MessagingError } from "../errors.ts";
import { MAX_GMAIL_MESSAGE_BYTES } from "./client-file.ts";
import { buildMimeEmail, buildRawEmail } from "./mime.ts";
import { refreshAccessToken, type tokenStore } from "./oauth.ts";
import type { GmailAttachment, GmailClient, GmailFetch } from "../types/gmail.ts";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_UPLOAD_BASE = "https://gmail.googleapis.com/upload/gmail/v1/users/me";
const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

const withTimeout = (signal?: AbortSignal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS));

function listQuery(args: Record<string, unknown>): URLSearchParams {
  const query = new URLSearchParams();
  if (typeof args.q === "string" && args.q) query.set("q", args.q);
  if (typeof args.maxResults === "number") query.set("maxResults", String(args.maxResults));
  if (typeof args.pageToken === "string" && args.pageToken) query.set("pageToken", args.pageToken);
  return query;
}

function rawEmailInput(args: Record<string, unknown>, attachments?: readonly GmailAttachment[]) {
  return {
    to: args.to as string[],
    cc: args.cc as string[] | undefined,
    bcc: args.bcc as string[] | undefined,
    subject: args.subject as string | undefined,
    body: String(args.body ?? ""),
    inReplyTo: typeof args.inReplyTo === "string" ? args.inReplyTo : undefined,
    references: typeof args.references === "string" ? args.references : undefined,
    ...(attachments?.length ? { attachments } : {}),
  };
}

function buildMessageRaw(args: Record<string, unknown>): string {
  return buildRawEmail(rawEmailInput(args));
}

function buildMultipartRelated(metadata: Record<string, unknown>, rfc822: string): { contentType: string; body: string } {
  const boundary = `----=_PiUpload_${randomBytes(16).toString("hex")}`;
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: message/rfc822",
    "",
    rfc822,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return { contentType: `multipart/related; boundary="${boundary}"`, body };
}

function resolvedAttachmentsOf(args: Record<string, unknown>): readonly GmailAttachment[] | undefined {
  const list = args.resolvedAttachments;
  return Array.isArray(list) && list.length > 0 ? (list as GmailAttachment[]) : undefined;
}

type GmailApiDeps = {
  getClient(account: string): Promise<GmailClient | undefined>;
  tokens: ReturnType<typeof tokenStore>;
  fetch?: GmailFetch;
};

function apiErrorMessage(status: number, body: unknown): string {
  if (typeof body === "object" && body !== null && "error" in body) {
    const err = (body as { error?: { message?: unknown } }).error;
    if (typeof err?.message === "string" && err.message) return err.message;
  }
  return `Gmail API returned HTTP ${status}`;
}

export function createGmailApi(deps: GmailApiDeps) {
  const fetchFn: GmailFetch = deps.fetch ?? fetch;
  const refreshing = new Map<string, Promise<string>>();

  async function getAccessToken(account: string, forceRefresh = false): Promise<string> {
    const client = await deps.getClient(account);
    if (!client) {
      throw new MessagingError("unavailable", `The gmail account "${account}" has no saved OAuth client. Check /messaging.`);
    }
    const saved = await deps.tokens.tokenFor(account, client.clientId);
    if (!saved) {
      throw new MessagingError("unavailable", `The gmail account "${account}" is not signed in. Sign in with /messaging.`);
    }
    if (!forceRefresh && saved.accessToken && saved.expiresAt && saved.expiresAt > Date.now() + REFRESH_SKEW_MS) {
      return saved.accessToken;
    }
    const inflight = refreshing.get(account);
    if (inflight) return inflight;

    const promise = (async () => {
      try {
        // Never bind the shared single-flight refresh to one caller's signal.
        const fresh = await refreshAccessToken(client, saved.refreshToken, fetchFn, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
        // Re-check disk before writing so a concurrent disconnect or re-sign-in is never overwritten.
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
        if (oauthError === "invalid_grant") {
          throw new MessagingError("unavailable", `Gmail sign-in for "${account}" expired or was revoked. Sign in again with /messaging.`);
        }
        throw new MessagingError("provider_error", (error as Error).message);
      } finally {
        refreshing.delete(account);
      }
    })();
    refreshing.set(account, promise);
    return promise;
  }

  async function request(
    account: string,
    method: "GET" | "POST",
    path: string,
    options: { query?: URLSearchParams; body?: Record<string, unknown>; rawBody?: string; contentType?: string; base?: string; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const qs = options.query?.toString();
    const url = `${options.base ?? GMAIL_API_BASE}${path}${qs ? `?${qs}` : ""}`;
    const payload = options.rawBody !== undefined ? options.rawBody : options.body ? JSON.stringify(options.body) : undefined;
    const contentType = options.contentType ?? (options.body ? "application/json" : undefined);

    const run = async (forceRefresh: boolean) => {
      const token = await getAccessToken(account, forceRefresh);
      return fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(contentType ? { "Content-Type": contentType } : {}),
        },
        ...(payload !== undefined ? { body: payload } : {}),
        signal: withTimeout(options.signal),
      });
    };

    let res = await run(false);
    if (res.status === 401) res = await run(true);
    const data = await res.json().catch(() => undefined);
    if (!res.ok) {
      const msg = apiErrorMessage(res.status, data);
      if (res.status === 401) {
        throw new MessagingError("unavailable", `Gmail sign-in for "${account}" expired or was revoked. Sign in again with /messaging.`);
      }
      if (res.status === 403) throw new MessagingError("not_permitted", msg);
      if (res.status === 404) throw new MessagingError("invalid_request", msg);
      if (res.status === 429) throw new MessagingError("provider_error", "Gmail API rate limit reached. Try again in a moment.");
      throw new MessagingError("provider_error", msg);
    }
    return data ?? {};
  }

  /** Executes one internal Gmail operation directly against the Gmail REST API v1. */
  async function call(account: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    switch (tool) {
      case "list_threads":
        return request(account, "GET", "/threads", { query: listQuery(args), signal });
      case "get_thread": {
        const threadId = String(args.threadId ?? "");
        const query = new URLSearchParams();
        if (typeof args.format === "string") query.set("format", args.format);
        if (Array.isArray(args.metadataHeaders)) {
          for (const h of args.metadataHeaders) if (typeof h === "string") query.append("metadataHeaders", h);
        }
        return request(account, "GET", `/threads/${encodeURIComponent(threadId)}`, { query, signal });
      }
      case "list_messages":
        return request(account, "GET", "/messages", { query: listQuery(args), signal });
      case "get_message": {
        const messageId = String(args.messageId ?? "");
        const query = new URLSearchParams();
        if (typeof args.format === "string") query.set("format", args.format);
        if (Array.isArray(args.metadataHeaders)) {
          for (const h of args.metadataHeaders) if (typeof h === "string") query.append("metadataHeaders", h);
        }
        return request(account, "GET", `/messages/${encodeURIComponent(messageId)}`, { query, signal });
      }
      case "get_attachment": {
        const messageId = String(args.messageId ?? "");
        const attachmentId = String(args.attachmentId ?? "");
        return request(account, "GET", `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, { signal });
      }
      case "send_message": {
        const attachments = resolvedAttachmentsOf(args);
        if (attachments) {
          const rfc822 = buildMimeEmail(rawEmailInput(args, attachments));
          if (Buffer.byteLength(rfc822, "utf8") > MAX_GMAIL_MESSAGE_BYTES) {
            throw new MessagingError("invalid_request", "The email and its attachments exceed Gmail's 25 MB size limit.");
          }
          const metadata: Record<string, unknown> = typeof args.threadId === "string" && args.threadId ? { threadId: args.threadId } : {};
          const { contentType, body } = buildMultipartRelated(metadata, rfc822);
          return request(account, "POST", "/messages/send", {
            base: GMAIL_UPLOAD_BASE,
            query: new URLSearchParams({ uploadType: "multipart" }),
            rawBody: body,
            contentType,
            signal,
          });
        }
        const body: Record<string, unknown> = { raw: buildMessageRaw(args) };
        if (typeof args.threadId === "string" && args.threadId) body.threadId = args.threadId;
        return request(account, "POST", "/messages/send", { body, signal });
      }
      case "create_draft": {
        const attachments = resolvedAttachmentsOf(args);
        if (attachments) {
          const rfc822 = buildMimeEmail(rawEmailInput(args, attachments));
          if (Buffer.byteLength(rfc822, "utf8") > MAX_GMAIL_MESSAGE_BYTES) {
            throw new MessagingError("invalid_request", "The draft and its attachments exceed Gmail's 25 MB size limit.");
          }
          const message: Record<string, unknown> = typeof args.threadId === "string" && args.threadId ? { threadId: args.threadId } : {};
          const { contentType, body } = buildMultipartRelated({ message }, rfc822);
          return request(account, "POST", "/drafts", {
            base: GMAIL_UPLOAD_BASE,
            query: new URLSearchParams({ uploadType: "multipart" }),
            rawBody: body,
            contentType,
            signal,
          });
        }
        const message: Record<string, unknown> = { raw: buildMessageRaw(args) };
        if (typeof args.threadId === "string" && args.threadId) message.threadId = args.threadId;
        return request(account, "POST", "/drafts", { body: { message }, signal });
      }
      case "modify_thread_labels": {
        const threadId = String(args.threadId ?? "");
        const body: Record<string, unknown> = {};
        if (Array.isArray(args.addLabelIds)) body.addLabelIds = args.addLabelIds;
        if (Array.isArray(args.removeLabelIds)) body.removeLabelIds = args.removeLabelIds;
        return request(account, "POST", `/threads/${encodeURIComponent(threadId)}/modify`, { body, signal });
      }
      case "modify_message_labels": {
        const messageId = String(args.messageId ?? "");
        const body: Record<string, unknown> = {};
        if (Array.isArray(args.addLabelIds)) body.addLabelIds = args.addLabelIds;
        if (Array.isArray(args.removeLabelIds)) body.removeLabelIds = args.removeLabelIds;
        return request(account, "POST", `/messages/${encodeURIComponent(messageId)}/modify`, { body, signal });
      }
      default:
        throw new MessagingError("unsupported", `Unsupported Gmail operation "${tool}".`);
    }
  }

  return { call };
}
