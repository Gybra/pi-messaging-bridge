// In-session push notifications for WhatsApp and Telegram via each bridge's loopback
// GET /api/events stream (events protocol v1). No polling: events carry identifiers only,
// previews come from POST /api/read/get_chat (never list_messages, so Telegram chats are
// never marked read), and catch-up uses scoped get_chat calls when readFrom is set or one
// POST /api/read/list_chats call otherwise.
import { Agent, request } from "node:http";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { BRIDGE_STATES as WA_STATES } from "./bridges/whatsapp/bridge-client.ts";
import { STATES as TG_STATES } from "./bridges/telegram/bridge-cli.ts";
import { escapeReviewText } from "./bridges/telegram/review.ts";
import { untrusted } from "./envelope.ts";
import type { BridgeEndpoint, BridgeEvent, ChatChoice, ConnectErrorCode, NotificationDetails, NotificationTarget, Notifier, NotifierDeps, NotifyProvider } from "./types/notifications.ts";

export const NOTIFICATION_CUSTOM_TYPE = "pi-messaging-bridge:notification";

const TITLES: Record<NotifyProvider, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };
const KNOWN_STATES: Record<NotifyProvider, readonly string[]> = { whatsapp: WA_STATES, telegram: TG_STATES };
const STATUS_BROADCAST = "status@broadcast";
const MAX_LINE_BYTES = 64 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_SEEN = 2000;
const MAX_CATCHUP_CHATS = 20;
const MAX_PREVIEW_CHARS = 180;
const DEFAULT_MAX_PENDING = 32;
const DEFAULT_RECONNECT_MS = 2_000;
const DEFAULT_MAX_RECONNECT_MS = 60_000;
const DEFAULT_STABLE_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 75_000; // 3x the bridges' 25s ping interval
const DEFAULT_READ_TIMEOUT_MS = 10_000;

const CONNECT_MESSAGES: Record<ConnectErrorCode, string> = {
  not_configured: "bridge not configured",
  not_running: "bridge not running",
  no_port: "bridge port unavailable",
  token_unavailable: "bridge token unavailable",
  status_unavailable: "bridge status unavailable",
  unsupported_platform: "not supported on this platform",
};

/** Safe, fixed-code failure from resolving a bridge's loopback endpoint. */
export class BridgeConnectError extends Error {
  readonly code: ConnectErrorCode;
  constructor(code: ConnectErrorCode) {
    super(CONNECT_MESSAGES[code]);
    this.code = code;
  }
}

class UnsupportedEventsError extends Error {
  constructor() {
    super("bridge does not support /api/events");
  }
}

class StreamError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`events stream error: ${code}`);
    this.code = code;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Parses one NDJSON line of events protocol v1; unknown event types or malformed lines return undefined. */
export function parseBridgeEvent(provider: NotifyProvider, line: string): BridgeEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  if (value.type === "ping") return { type: "ping" };
  if (value.type === "state" && typeof value.state === "string" && typeof value.connected === "boolean") {
    return { type: "state", state: value.state, connected: value.connected };
  }
  if (value.type !== "message") return undefined;
  if (provider === "whatsapp") {
    const conversationId = str(value.chat_jid);
    const messageId = str(value.id);
    if (!conversationId || !messageId || typeof value.is_from_me !== "boolean") return undefined;
    return { type: "message", conversationId, messageId, timestamp: str(value.timestamp), outgoing: value.is_from_me };
  }
  const conversationId = str(value.chat_id);
  const messageId = str(value.message_id);
  if (!conversationId || !messageId || typeof value.outgoing !== "boolean") return undefined;
  return { type: "message", conversationId, messageId, timestamp: str(value.date), outgoing: value.outgoing };
}

type PreviewData = { chatName: string; sender?: string; text?: string; media?: string; messageId?: string; timestamp?: string; outgoing?: boolean; conversationId?: string };

const sanitize = (value: string, max = MAX_PREVIEW_CHARS): string => {
  const escaped = escapeReviewText(value).text.replace(/\s+/g, " ").trim();
  return escaped.length > max ? `${escaped.slice(0, max - 1)}…` : escaped;
};

const summarizePreview = (preview: { chatName: string; sender?: string; text?: string; media?: string }) => {
  const chat = sanitize(preview.chatName, 80);
  const sender = preview.sender && preview.sender !== preview.chatName ? sanitize(preview.sender, 60) : undefined;
  const body = preview.text ? sanitize(preview.text, MAX_PREVIEW_CHARS) : preview.media ? `[${sanitize(preview.media, 40)}]` : "(new message)";
  return { chat, sender, body };
};

/** Formats one notify-only untrusted notification for pi.sendMessage using delimiter-safe wrapping. */
export function formatNotification(target: NotificationTarget, preview: { chatName: string; sender?: string; text?: string; media?: string }): string {
  const { chat, sender, body } = summarizePreview(preview);
  const payload = {
    ...(target.label ? { accountLabel: sanitize(target.label, 80) } : {}),
    chat,
    ...(sender ? { sender } : {}),
    message: body,
  };
  return [
    `New ${TITLES[target.provider]} message on ${target.account} (notification only):`,
    untrusted(`${target.provider}/${target.account}`, payload),
  ].join("\n");
}

function parseFallbackPayload(content: unknown): { chat?: string; sender?: string; message?: string } | undefined {
  if (typeof content !== "string") return undefined;
  const start = content.indexOf("<untrusted-data");
  const end = content.lastIndexOf("</untrusted-data>");
  if (start === -1 || end === -1 || end <= start) return undefined;
  const bodyStart = content.indexOf(">", start);
  if (bodyStart === -1 || bodyStart >= end) return undefined;
  try {
    const parsed = JSON.parse(content.slice(bodyStart + 1, end).trim());
    if (!isRecord(parsed)) return undefined;
    return { chat: str(parsed.chat), sender: str(parsed.sender), message: str(parsed.message) };
  } catch {
    return undefined;
  }
}

function formatClockTime(timestamp: string | undefined): string | undefined {
  if (!timestamp) return undefined;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Renders a notification custom message cleanly in Pi's TUI while keeping the untrusted JSON envelope intact for the LLM. */
export const renderNotificationMessage: MessageRenderer<NotificationDetails> = (message, options, theme) => {
  const details = message.details;
  if (!isRecord(details) || (details.provider !== "whatsapp" && details.provider !== "telegram") || typeof details.account !== "string") {
    return undefined;
  }
  const fallback = details.preview === undefined ? parseFallbackPayload(message.content) : undefined;
  const account = sanitize(str(details.label) ?? details.account, 80);
  const conversationId = str(details.conversationId);
  const messageId = str(details.messageId);
  const chatRaw = str(details.chat) ?? fallback?.chat ?? conversationId ?? "";
  const senderRaw = str(details.sender) ?? fallback?.sender;
  const chat = sanitize(chatRaw, 80);
  const sender = senderRaw && senderRaw !== chatRaw ? sanitize(senderRaw, 60) : undefined;
  const who = sender ? `${chat} (${sender})` : chat;
  const body = sanitize(str(details.preview) ?? fallback?.message ?? "(new message)", MAX_PREVIEW_CHARS);
  const time = formatClockTime(str(details.timestamp));

  let header = theme.fg("accent", theme.bold(`${TITLES[details.provider]} · ${account}`));
  if (who) header += theme.fg("muted", " · ") + theme.fg("customMessageText", theme.bold(who));
  if (time) header += theme.fg("dim", ` · ${time}`);

  const lines = [header, theme.fg("customMessageText", body)];
  if (options.expanded) {
    const meta = [
      conversationId ? `chat: ${sanitize(conversationId, 80)}` : undefined,
      messageId ? `id: ${sanitize(messageId, 80)}` : undefined,
      "untrusted (notify only)",
    ].filter(Boolean);
    lines.push(theme.fg("dim", meta.join(" · ")));
  }

  const box = new Box(options.outputPad, 1, (t) => theme.bg("customMessageBg", t));
  box.addChild(new Text(lines.join("\n"), 0, 0));
  return box;
};

async function readBridge(
  endpoint: BridgeEndpoint,
  tool: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs: number,
  recheck?: () => Promise<boolean>,
): Promise<unknown> {
  if (endpoint.token.length !== 32) throw new StreamError("invalid_token");
  if (signal.aborted) throw new StreamError("aborted");
  const verifiedSocket = endpoint.connectSocket ? await endpoint.connectSocket(signal) : undefined;
  if (recheck) {
    let ok = false;
    try {
      ok = await recheck();
    } catch {
      ok = false;
    }
    if (!ok || signal.aborted) {
      verifiedSocket?.destroy();
      throw new StreamError("aborted");
    }
  }
  const host = `127.0.0.1:${endpoint.port}`;
  const payload = Buffer.from(JSON.stringify(body));
  const agent = verifiedSocket ? undefined : new Agent({ keepAlive: false });
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      verifiedSocket?.destroy();
      agent?.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const req = request(
      {
        host: "127.0.0.1",
        port: endpoint.port,
        method: "POST",
        path: `/api/read/${tool}`,
        headers: {
          Host: host,
          Authorization: `Bearer ${Buffer.from(endpoint.token).toString("hex")}`,
          "Content-Type": "application/json",
          "Content-Length": payload.length,
        },
        ...(verifiedSocket ? { agent: undefined, createConnection: () => verifiedSocket } : { agent }),
        signal,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_READ_BYTES) {
            req.destroy(new StreamError("bad_response"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) return done(new StreamError(`http_${status}`));
          try {
            done(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            done(new StreamError("bad_response"));
          }
        });
        res.on("error", () => done(new StreamError(signal.aborted ? "aborted" : "unreachable")));
      },
    );
    // Explicit request deadline: Node does not arm socket timeouts on preconnected createConnection sockets.
    const deadlineTimer = setTimeout(() => req.destroy(new StreamError("timeout")), timeoutMs);
    deadlineTimer.unref?.();
    req.on("timeout", () => req.destroy(new StreamError("timeout")));
    req.on("error", (err) => done(err instanceof StreamError ? err : new StreamError(signal.aborted ? "aborted" : "unreachable")));
    req.end(payload);
  });
}

async function streamEvents(
  endpoint: BridgeEndpoint,
  provider: NotifyProvider,
  signal: AbortSignal,
  idleTimeoutMs: number,
  onEvent: (event: BridgeEvent) => void,
  recheck?: () => Promise<boolean>,
): Promise<void> {
  if (endpoint.token.length !== 32) throw new StreamError("invalid_token");
  if (signal.aborted) throw new StreamError("aborted");
  const verifiedSocket = endpoint.connectSocket ? await endpoint.connectSocket(signal) : undefined;
  if (recheck) {
    let ok = false;
    try {
      ok = await recheck();
    } catch {
      ok = false;
    }
    if (!ok || signal.aborted) {
      verifiedSocket?.destroy();
      throw new StreamError("aborted");
    }
  }
  const host = `127.0.0.1:${endpoint.port}`;
  const agent = verifiedSocket ? undefined : new Agent({ keepAlive: false });
  return new Promise((resolve, reject) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      verifiedSocket?.destroy();
      agent?.destroy();
      if (err) reject(err);
      else resolve();
    };
    const resetIdle = (req: ReturnType<typeof request>) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        req.destroy(new StreamError("idle_timeout"));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const req = request(
      {
        host: "127.0.0.1",
        port: endpoint.port,
        method: "GET",
        path: "/api/events",
        headers: {
          Host: host,
          Authorization: `Bearer ${Buffer.from(endpoint.token).toString("hex")}`,
          Accept: "application/x-ndjson",
        },
        ...(verifiedSocket ? { agent: undefined, createConnection: () => verifiedSocket } : { agent }),
        signal,
      },
      (res) => {
        resetIdle(req);
        const status = res.statusCode ?? 0;
        if (status === 404) {
          res.resume();
          return finish(new UnsupportedEventsError());
        }
        if (status !== 200) {
          res.resume();
          const code = status === 429 ? "busy" : status === 401 || status === 403 ? "unauthorized" : status === 503 ? "offline" : `http_${status}`;
          return finish(new StreamError(code));
        }
        let pendingBytes = 0;
        let parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          if (signal.aborted || settled) return;
          resetIdle(req);
          let start = 0;
          while (start < chunk.length) {
            const nl = chunk.indexOf(0x0a, start);
            const end = nl === -1 ? chunk.length : nl;
            const slice = chunk.subarray(start, end);
            pendingBytes += slice.length;
            if (pendingBytes > MAX_LINE_BYTES) {
              req.destroy(new StreamError("bad_response"));
              return;
            }
            if (slice.length) parts.push(slice);
            if (nl === -1) break;
            const line = Buffer.concat(parts).toString("utf8").trim();
            parts = [];
            pendingBytes = 0;
            start = nl + 1;
            if (!line) continue;
            const parsed = parseBridgeEvent(provider, line);
            if (parsed) onEvent(parsed);
          }
        });
        res.on("end", () => {
          if (settled) return;
          if (pendingBytes > MAX_LINE_BYTES) return finish(new StreamError("bad_response"));
          const tail = parts.length ? Buffer.concat(parts).toString("utf8").trim() : "";
          if (tail) {
            const parsed = parseBridgeEvent(provider, tail);
            if (parsed) onEvent(parsed);
          }
          finish();
        });
        res.on("error", () => finish(new StreamError(signal.aborted ? "aborted" : "unreachable")));
      },
    );
    // Start the idle deadline immediately so a socket that accepts but never sends headers still times out.
    resetIdle(req);
    req.on("error", (err) => finish(err instanceof StreamError ? err : new StreamError(signal.aborted ? "aborted" : "unreachable")));
    req.end();
  });
}

function parseChatSummary(provider: NotifyProvider, chat: Record<string, unknown>): PreviewData | undefined {
  if (provider === "whatsapp") {
    const conversationId = str(chat.jid);
    const chatName = str(chat.name) ?? conversationId;
    if (!chatName) return undefined;
    const last = isRecord(chat.last_message) ? chat.last_message : undefined;
    return {
      conversationId,
      chatName,
      sender: last ? str(last.sender_name) ?? str(last.sender) : undefined,
      text: last ? str(last.content) : undefined,
      media: last ? str(last.media_type) : undefined,
      messageId: last ? str(last.id) : undefined,
      timestamp: last ? str(last.timestamp) : str(chat.last_message_time),
      outgoing: last && typeof last.is_from_me === "boolean" ? last.is_from_me : typeof chat.last_is_from_me === "boolean" ? chat.last_is_from_me : undefined,
    };
  }
  const conversationId = str(chat.chat_id);
  const chatName = str(chat.name) ?? str(chat.username) ?? conversationId;
  if (!chatName) return undefined;
  const last = isRecord(chat.last_message) ? chat.last_message : undefined;
  return {
    conversationId,
    chatName,
    sender: last ? str(last.sender_name) ?? str(last.sender_id) : undefined,
    text: last ? str(last.text) : undefined,
    media: last ? str(last.media_type) : undefined,
    messageId: last ? str(last.message_id) : undefined,
    timestamp: last ? str(last.date) : str(chat.last_message_date),
    outgoing: last && typeof last.outgoing === "boolean" ? last.outgoing : undefined,
  };
}

function allowed(target: NotificationTarget, conversationId: string): boolean {
  if (target.provider === "whatsapp" && conversationId === STATUS_BROADCAST) return false;
  return !target.readFrom || target.readFrom.includes(conversationId);
}

function allowlistNarrowed(prev: string[] | undefined, next: string[] | undefined): boolean {
  if (next === undefined) return false;
  if (prev === undefined) return true;
  return prev.some((id) => !next.includes(id));
}

function formatState(provider: NotifyProvider, state: string, connected: boolean): string {
  if (KNOWN_STATES[provider].includes(state)) return state.replaceAll("_", " ");
  return connected ? "connected" : "disconnected";
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function addBounded(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > MAX_SEEN) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

type Watcher = {
  target: NotificationTarget;
  controller: AbortController;
  /** Aborted when readFrom changes (or the watcher stops) to cancel obsolete in-flight preview reads. */
  readController: AbortController;
  state: string;
  stoppedUnsupported: boolean;
};

function chatKind(provider: NotifyProvider, id: string, chat: Record<string, unknown>): ChatChoice["kind"] {
  if (provider === "whatsapp") return id.endsWith("@g.us") ? "group" : id.endsWith("@newsletter") ? "channel" : id.endsWith("@s.whatsapp.net") || id.endsWith("@lid") ? "contact" : undefined;
  // tg-mcp ChatRecord.kind (v0.2.0): user, bot, saved_messages, group, supergroup, forum or channel.
  const kind = str(chat.kind);
  if (kind === "user" || kind === "bot") return "contact";
  if (kind === "group" || kind === "supergroup" || kind === "forum") return "group";
  return kind === "channel" ? "channel" : kind === "saved_messages" ? "saved" : undefined;
}

function toChoice(provider: NotifyProvider, chat: Record<string, unknown>): ChatChoice | undefined {
  const summary = parseChatSummary(provider, chat);
  return summary?.conversationId ? { id: summary.conversationId, name: summary.chatName, kind: chatKind(provider, summary.conversationId, chat) } : undefined;
}

/**
 * Chats for the user's picker in /messaging (never shown to the model): names and IDs only, without
 * message bodies, and nothing is marked read. With `ids`, only those chats are described (get_chat each),
 * so a picker limited to Read only from never reads outside it; otherwise the most recent chats.
 */
export async function listRecentChats(
  endpoint: BridgeEndpoint,
  provider: NotifyProvider,
  limit: number,
  signal: AbortSignal,
  ids?: readonly string[],
  timeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<ChatChoice[]> {
  if (ids) {
    // Names are optional: every ID is returned, named when the bridge answered in time (the first `limit`).
    const out: ChatChoice[] = [];
    for (const [i, id] of ids.entries()) {
      let choice: ChatChoice | undefined;
      if (i < limit && !signal.aborted) {
        const body = provider === "whatsapp" ? { chat_jid: id, include_last_message: false } : { chat_id: id, include_last_message: false };
        try {
          const raw = await readBridge(endpoint, "get_chat", body, signal, timeoutMs);
          const chat = provider === "telegram" && isRecord(raw) ? raw.chat : raw;
          choice = isRecord(chat) ? toChoice(provider, chat) : undefined;
        } catch {
          // Unnamed: the chat stays offered by its ID.
        }
      }
      out.push(choice?.id === id ? choice : { id, name: id });
    }
    return out;
  }
  const body = provider === "whatsapp" ? { limit, page: 0, include_last_message: false } : { limit, include_last_message: false };
  const raw = await readBridge(endpoint, "list_chats", body, signal, timeoutMs);
  const list = provider === "whatsapp" ? (Array.isArray(raw) ? raw : []) : isRecord(raw) && Array.isArray(raw.chats) ? raw.chats : [];
  return list.filter(isRecord).map((c) => toChoice(provider, c)).filter((c): c is ChatChoice => Boolean(c));
}

type QueueTask =
  | { kind: "catchup"; isReconnect: boolean }
  | { kind: "message"; conversationId: string; messageId: string; timestamp?: string; dedupKey: string };

const keyOf = (provider: NotifyProvider, account: string) => `${provider}/${account}`;

/** Manages loopback push-event watchers for opted-in WhatsApp and Telegram accounts. */
export function createNotifier(deps: NotifierDeps): Notifier {
  const initialBackoff = deps.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const maxBackoff = deps.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS;
  const stableMs = deps.stableMs ?? DEFAULT_STABLE_MS;
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const readTimeoutMs = deps.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const maxPending = Math.max(1, deps.maxPending ?? DEFAULT_MAX_PENDING);
  const now = deps.now ?? Date.now;

  const watchers = new Map<string, Watcher>();
  /** Messages already emitted to Pi (or dismissed as outgoing/old on reconnect). */
  const delivered = new Set<string>();
  /** Latest-message IDs observed during initial baseline seeding; checked only on reconnect catch-up. */
  const baseline = new Set<string>();
  /** Message IDs announced on the live stream so initial baseline seeding never marks them pre-existing. */
  const liveSeen = new Set<string>();

  async function fetchChatSummary(
    endpoint: BridgeEndpoint,
    watcher: Watcher,
    conversationId: string,
    signal: AbortSignal,
  ): Promise<PreviewData | undefined> {
    const provider = watcher.target.provider;
    const body = provider === "whatsapp" ? { chat_jid: conversationId, include_last_message: true } : { chat_id: conversationId, include_last_message: true };
    const recheck = async () => {
      if (deps.beforeRead) await deps.beforeRead();
      return !signal.aborted && !watcher.controller.signal.aborted && allowed(watcher.target, conversationId);
    };
    const raw = await readBridge(endpoint, "get_chat", body, signal, readTimeoutMs, recheck);
    const chat = provider === "telegram" && isRecord(raw) ? (isRecord(raw.chat) ? raw.chat : undefined) : isRecord(raw) ? raw : undefined;
    return chat ? parseChatSummary(provider, chat) : undefined;
  }

  async function fetchPreview(
    endpoint: BridgeEndpoint,
    watcher: Watcher,
    conversationId: string,
    messageId: string,
    connSignal: AbortSignal,
  ): Promise<{ chatName: string; sender?: string; text?: string; media?: string } | undefined> {
    if (deps.beforeRead) await deps.beforeRead();
    const readSignal = AbortSignal.any([connSignal, watcher.readController.signal]);
    if (readSignal.aborted || !allowed(watcher.target, conversationId)) return undefined;
    try {
      const summary = await fetchChatSummary(endpoint, watcher, conversationId, readSignal);
      if (deps.beforeRead) await deps.beforeRead();
      if (readSignal.aborted || watcher.controller.signal.aborted || !allowed(watcher.target, conversationId)) return undefined;
      if (!summary) return { chatName: conversationId };
      // Require both conversationId and messageId to match before attaching preview details.
      if (summary.conversationId !== conversationId) return { chatName: conversationId };
      if (summary.messageId !== messageId) return { chatName: summary.chatName };
      return { chatName: summary.chatName, sender: summary.sender, text: summary.text, media: summary.media };
    } catch {
      if (deps.beforeRead) await deps.beforeRead();
      if (readSignal.aborted || watcher.controller.signal.aborted || !allowed(watcher.target, conversationId)) return undefined;
      return { chatName: conversationId };
    }
  }

  async function readRecent(endpoint: BridgeEndpoint, watcher: Watcher, connSignal: AbortSignal): Promise<PreviewData[]> {
    if (deps.beforeRead) await deps.beforeRead();
    const target = watcher.target;
    const readSignal = AbortSignal.any([connSignal, watcher.readController.signal]);
    if (readSignal.aborted) return [];
    // Restricted accounts never call account-wide list_chats: read only explicitly allowed chat IDs.
    if (target.readFrom !== undefined) {
      const results: PreviewData[] = [];
      let checked = 0;
      for (const id of target.readFrom) {
        if (deps.beforeRead) await deps.beforeRead();
        if (readSignal.aborted || watcher.controller.signal.aborted) break;
        if (!allowed(watcher.target, id)) continue;
        if (++checked > MAX_CATCHUP_CHATS) break;
        try {
          const summary = await fetchChatSummary(endpoint, watcher, id, readSignal);
          if (deps.beforeRead) await deps.beforeRead();
          if (summary && summary.conversationId === id && !watcher.controller.signal.aborted && allowed(watcher.target, id)) results.push(summary);
        } catch {
          if (deps.beforeRead) await deps.beforeRead();
          if (readSignal.aborted || watcher.controller.signal.aborted) break;
          // One missing or unreadable chat in readFrom must not block the remaining allowed chats.
        }
      }
      return results;
    }
    const body = target.provider === "whatsapp" ? { limit: MAX_CATCHUP_CHATS, page: 0, include_last_message: true } : { limit: MAX_CATCHUP_CHATS, include_last_message: true };
    const recheckList = async () => {
      if (deps.beforeRead) await deps.beforeRead();
      return !readSignal.aborted && !watcher.controller.signal.aborted && watcher.target.readFrom === undefined;
    };
    const raw = await readBridge(endpoint, "list_chats", body, readSignal, readTimeoutMs, recheckList);
    if (deps.beforeRead) await deps.beforeRead();
    if (readSignal.aborted || watcher.controller.signal.aborted || watcher.target.readFrom !== undefined) return [];
    const list = target.provider === "whatsapp" ? (Array.isArray(raw) ? raw : undefined) : isRecord(raw) && Array.isArray(raw.chats) ? raw.chats : undefined;
    if (!list) return [];
    return list.filter(isRecord).map((c) => parseChatSummary(target.provider, c)).filter((x): x is PreviewData => Boolean(x));
  }

  function startWatcher(watcher: Watcher): void {
    const { signal } = watcher.controller;
    signal.addEventListener("abort", () => watcher.readController.abort(), { once: true });
    // Bridges emit second-resolution timestamps (e.g. tg-mcp time.Unix(..., 0)); floor to match wire precision.
    const startedAtSec = Math.floor(now() / 1000) * 1000;
    let sawFirstStream = false;
    let backoff = initialBackoff;

    const emitOne = (conversationId: string, messageId: string, timestamp: string | undefined, preview: { chatName: string; sender?: string; text?: string; media?: string }) => {
      if (signal.aborted) return;
      const target = watcher.target;
      if (!allowed(target, conversationId)) return;
      const dedupKey = `${target.provider}\0${target.account}\0${conversationId}\0${messageId}`;
      if (!addBounded(delivered, dedupKey)) return;
      const { chat, sender, body } = summarizePreview(preview);
      const details: NotificationDetails = {
        provider: target.provider,
        account: target.account,
        ...(target.label ? { label: sanitize(target.label, 80) } : {}),
        conversationId,
        messageId,
        ...(timestamp ? { timestamp } : {}),
        chat,
        ...(sender ? { sender } : {}),
        preview: body,
      };
      deps.emit({
        customType: NOTIFICATION_CUSTOM_TYPE,
        content: formatNotification(target, preview),
        display: true,
        details,
      });
    };

    const run = async () => {
      while (!signal.aborted) {
        if (deps.beforeRead) await deps.beforeRead();
        if (signal.aborted) return;
        let endpoint: BridgeEndpoint;
        try {
          endpoint = await deps.connect(watcher.target.provider, watcher.target.account, signal);
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof BridgeConnectError && error.code === "unsupported_platform") {
            watcher.state = "Notifications: not supported on this platform";
            return; // Platform cannot verify loopback peer identity: fail closed without retrying.
          }
          const reason = error instanceof BridgeConnectError ? CONNECT_MESSAGES[error.code] : "bridge unavailable";
          watcher.state = `Notifications: waiting for bridge (${reason})`;
          if (!(await sleep(backoff, signal))) return;
          backoff = Math.min(backoff * 2, maxBackoff);
          continue;
        }
        // Check immediately after the await so a watcher stopped mid-connect never opens a stream.
        if (signal.aborted) return;

        const connController = new AbortController();
        const connSignal = AbortSignal.any([signal, connController.signal]);
        const pending: QueueTask[] = [];
        const pendingKeys = new Set<string>();
        let overflowed = false;
        let draining = false;
        let drainDone: Promise<void> = Promise.resolve();

        const runCatchUp = async (isReconnect: boolean) => {
          try {
            const chats = await readRecent(endpoint, watcher, connSignal);
            // Revalidate after collecting the batch (including after error exits) before emitting buffered previews.
            if (deps.beforeRead) await deps.beforeRead();
            if (connSignal.aborted || watcher.controller.signal.aborted) return;
            for (const c of chats) {
              if (!c.conversationId || !c.messageId) continue;
              if (!allowed(watcher.target, c.conversationId)) continue;
              const dedupKey = `${watcher.target.provider}\0${watcher.target.account}\0${c.conversationId}\0${c.messageId}`;
              // Unknown direction (missing or malformed field) is neither delivered nor recorded in any dedup set,
              // so a later catch-up or live event that confirms it as incoming still notifies once.
              if (c.outgoing === undefined) continue;
              if (!isReconnect) {
                if (liveSeen.has(dedupKey)) continue;
                // A message unambiguously newer than watcher startup (a later second) arrived after opt-in,
                // e.g. while earlier connection attempts failed: deliver it instead of seeding it as old.
                const firstMs = c.timestamp ? Date.parse(c.timestamp) : NaN;
                if (!c.outgoing && !Number.isNaN(firstMs) && firstMs >= startedAtSec + 1000 && !delivered.has(dedupKey)) {
                  emitOne(c.conversationId, c.messageId, c.timestamp, { chatName: c.chatName, sender: c.sender, text: c.text, media: c.media });
                  continue;
                }
                addBounded(baseline, dedupKey);
                continue;
              }
              if (delivered.has(dedupKey) || baseline.has(dedupKey)) continue;
              if (c.outgoing) {
                addBounded(delivered, dedupKey);
                continue;
              }
              const ms = c.timestamp ? Date.parse(c.timestamp) : NaN;
              if (!Number.isNaN(ms) && ms < startedAtSec) {
                addBounded(delivered, dedupKey);
                continue;
              }
              emitOne(c.conversationId, c.messageId, c.timestamp, { chatName: c.chatName, sender: c.sender, text: c.text, media: c.media });
            }
          } catch {
            // Catch-up is best effort; live events still arrive on the open stream.
          }
        };

        const pump = async () => {
          draining = true;
          try {
            while (!connSignal.aborted && pending.length > 0) {
              const task = pending.shift()!;
              if (task.kind === "catchup") {
                if (task.isReconnect) overflowed = false;
                await runCatchUp(task.isReconnect);
                continue;
              }
              pendingKeys.delete(task.dedupKey);
              if (connSignal.aborted || delivered.has(task.dedupKey)) continue;
              if (!allowed(watcher.target, task.conversationId)) continue;
              const preview = await fetchPreview(endpoint, watcher, task.conversationId, task.messageId, connSignal);
              if (preview) emitOne(task.conversationId, task.messageId, task.timestamp, preview);
            }
          } finally {
            draining = false;
          }
        };

        const enqueue = (task: QueueTask) => {
          if (connSignal.aborted) return;
          if (task.kind === "catchup") {
            if (!pending.some((t) => t.kind === "catchup" && t.isReconnect === task.isReconnect)) pending.push(task);
          } else {
            if (delivered.has(task.dedupKey) || pendingKeys.has(task.dedupKey) || overflowed) return;
            if (pending.length >= maxPending) {
              // Bounded queue: drop queued message previews and coalesce into one reconnect catch-up.
              overflowed = true;
              for (let i = pending.length - 1; i >= 0; i--) {
                const item = pending[i];
                if (item.kind === "message") {
                  pendingKeys.delete(item.dedupKey);
                  pending.splice(i, 1);
                }
              }
              if (!pending.some((t) => t.kind === "catchup" && t.isReconnect)) pending.push({ kind: "catchup", isReconnect: true });
            } else {
              pendingKeys.add(task.dedupKey);
              pending.push(task);
            }
          }
          if (!draining) drainDone = pump();
        };

        let sawState = false;
        let connectedAt: number | undefined;
        const recheckStream = async () => {
          if (deps.beforeRead) await deps.beforeRead();
          return !connSignal.aborted && !signal.aborted;
        };
        try {
          await streamEvents(endpoint, watcher.target.provider, connSignal, idleTimeoutMs, (event) => {
            if (event.type === "ping") {
              if (connectedAt !== undefined && now() - connectedAt >= stableMs) backoff = initialBackoff;
              if (deps.beforeRead) void deps.beforeRead().catch(() => undefined);
              return;
            }
            if (event.type === "state") {
              watcher.state = `Notifications: listening (${formatState(watcher.target.provider, event.state, event.connected)})`;
              if (!sawState) {
                sawState = true;
                connectedAt = now();
                const isReconnect = sawFirstStream;
                sawFirstStream = true;
                enqueue({ kind: "catchup", isReconnect });
              }
              return;
            }
            if (event.type !== "message" || event.outgoing) return;
            const target = watcher.target;
            if (!allowed(target, event.conversationId)) return;
            const dedupKey = `${target.provider}\0${target.account}\0${event.conversationId}\0${event.messageId}`;
            addBounded(liveSeen, dedupKey);
            enqueue({ kind: "message", conversationId: event.conversationId, messageId: event.messageId, timestamp: event.timestamp, dedupKey });
          }, recheckStream);
          connController.abort();
          pending.length = 0;
          pendingKeys.clear();
          await drainDone.catch(() => undefined);
          if (signal.aborted) return;
          if (connectedAt !== undefined && now() - connectedAt >= stableMs) backoff = initialBackoff;
          watcher.state = "Notifications: reconnecting";
        } catch (error) {
          connController.abort();
          pending.length = 0;
          pendingKeys.clear();
          await drainDone.catch(() => undefined);
          if (signal.aborted) return;
          if (error instanceof UnsupportedEventsError) {
            watcher.stoppedUnsupported = true;
            watcher.state = "Notifications: bridge does not support /api/events — update the bridge binary, then run Check the setup to reconnect";
            return; // Older bridge release: no automatic retry, no polling fallback.
          }
          if (connectedAt !== undefined && now() - connectedAt >= stableMs) backoff = initialBackoff;
          const code = error instanceof StreamError ? error.code : "unreachable";
          watcher.state = `Notifications: reconnecting (${code})`;
        }
        if (!(await sleep(backoff, signal))) return;
        backoff = Math.min(backoff * 2, maxBackoff);
      }
    };
    void run();
  }

  function spawn(target: NotificationTarget): void {
    const watcher: Watcher = {
      target,
      controller: new AbortController(),
      readController: new AbortController(),
      state: "Notifications: connecting…",
      stoppedUnsupported: false,
    };
    watchers.set(keyOf(target.provider, target.account), watcher);
    startWatcher(watcher);
  }

  return {
    sync(targets) {
      const wanted = new Map(targets.map((t) => [keyOf(t.provider, t.account), t]));
      for (const [k, watcher] of [...watchers.entries()]) {
        if (!wanted.has(k)) {
          watcher.controller.abort();
          watchers.delete(k);
        }
      }
      for (const [k, target] of wanted) {
        const existing = watchers.get(k);
        if (existing) {
          const pathChanged = existing.target.bridgePath !== target.bridgePath;
          const narrowed = allowlistNarrowed(existing.target.readFrom, target.readFrom);
          if (pathChanged) {
            // Restart on any bridgePath change so active, connecting, or stopped-404 watchers switch cleanly.
            existing.controller.abort();
            watchers.delete(k);
            spawn(target);
            continue;
          }
          existing.target = target;
          if (narrowed) {
            // Cancel any in-flight preview or catch-up read taken under the previous allowlist.
            existing.readController.abort();
            existing.readController = new AbortController();
          }
          continue;
        }
        spawn(target);
      }
    },

    retry(provider, account) {
      const k = keyOf(provider, account);
      const existing = watchers.get(k);
      if (!existing || !existing.stoppedUnsupported) return;
      const target = existing.target;
      existing.controller.abort();
      watchers.delete(k);
      spawn(target);
    },

    status(provider, account) {
      return watchers.get(keyOf(provider, account))?.state;
    },

    stop() {
      for (const watcher of watchers.values()) watcher.controller.abort();
      watchers.clear();
    },
  };
}
