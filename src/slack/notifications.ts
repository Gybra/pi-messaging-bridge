// Opt-in in-session push notifications for Slack via Socket Mode (native WebSocket, notify-only).
import { formatNotification, NOTIFICATION_CUSTOM_TYPE } from "../notifications.ts";
import type { SlackFetch, SlackNotificationTarget, SlackSocketDeps, SlackSocketNotifier, SlackWebSocket } from "../types/slack.ts";

const CONNECTIONS_OPEN_URL = "https://slack.com/api/apps.connections.open";
const DEFAULT_RECONNECT_MS = 2_000;
const DEFAULT_MAX_RECONNECT_MS = 60_000;
const OPEN_TIMEOUT_MS = 15_000;
const MAX_SEEN = 2000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

type Watcher = {
  target: SlackNotificationTarget;
  ws?: SlackWebSocket;
  timer?: ReturnType<typeof setTimeout>;
  abort: AbortController;
  backoffMs: number;
  connected: boolean;
  stopped: boolean;
  missingAppToken: boolean;
  lastError?: string;
  seen: Set<string>;
};

function rememberSeen(seen: Set<string>, id: string): void {
  seen.delete(id);
  seen.add(id);
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
}

function allowedChannel(target: SlackNotificationTarget, channelId: string): boolean {
  return !target.readFrom || target.readFrom.includes(channelId);
}

function tsToIso(ts: string | undefined): string | undefined {
  if (!ts) return undefined;
  const sec = Number.parseFloat(ts);
  return Number.isFinite(sec) ? new Date(Math.round(sec * 1000)).toISOString() : undefined;
}

/** Maintains one Socket Mode WebSocket per enabled Slack account while Pi is running. */
export function createSlackSocketNotifier(deps: SlackSocketDeps): SlackSocketNotifier {
  const fetchFn: SlackFetch = deps.fetch ?? fetch;
  const createWs = deps.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as SlackWebSocket);
  const baseReconnectMs = Math.max(10, deps.reconnectMs ?? DEFAULT_RECONNECT_MS);
  const maxReconnectMs = Math.max(baseReconnectMs, deps.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS);
  const watchers = new Map<string, Watcher>();

  function scheduleReconnect(w: Watcher, immediate = false): void {
    if (w.stopped) return;
    if (w.timer) clearTimeout(w.timer);
    const delay = immediate ? baseReconnectMs : w.backoffMs;
    w.backoffMs = Math.min(w.backoffMs * 2, maxReconnectMs);
    w.timer = setTimeout(() => {
      w.timer = undefined;
      void connect(w);
    }, delay);
    w.timer.unref?.();
  }

  async function handleEvent(w: Watcher, payload: Record<string, unknown>): Promise<void> {
    const event = isRecord(payload.event) ? payload.event : undefined;
    if (!event || event.type !== "message") return;
    const subtype = str(event.subtype);
    if (subtype && subtype !== "file_share") return;

    const channel = str(event.channel);
    const ts = str(event.ts);
    if (!channel || !ts) return;

    const dedupeKey = `${channel}:${ts}`;
    if (w.seen.has(dedupeKey)) return;

    const identity = await deps.getIdentity(w.target.account);
    if (w.stopped) return;
    const teamId = str(payload.team_id) ?? str(event.team);
    if (identity?.teamId && teamId && teamId !== identity.teamId) return;

    const userId = str(event.user);
    if (identity?.userId && userId === identity.userId) return;

    await deps.beforeRead?.();
    if (w.stopped || !allowedChannel(w.target, channel)) return;

    rememberSeen(w.seen, dedupeKey);

    const [chatName, sender] = await Promise.all([
      deps.resolveChannel?.(w.target.account, channel).catch(() => undefined),
      userId ? deps.resolveUser?.(w.target.account, userId).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    if (w.stopped || !allowedChannel(w.target, channel)) return;

    const text = str(event.text) ?? (subtype === "file_share" ? "[file]" : undefined);
    deps.emit({
      customType: NOTIFICATION_CUSTOM_TYPE,
      content: formatNotification(w.target, {
        chatName: chatName ?? channel,
        sender: sender ?? userId,
        text,
      }),
      display: true,
      details: {
        provider: "slack",
        account: w.target.account,
        label: w.target.label,
        conversationId: channel,
        messageId: ts,
        timestamp: tsToIso(ts),
      },
    });
  }

  async function connect(w: Watcher): Promise<void> {
    if (w.stopped) return;
    try {
      const appToken = await deps.getAppToken(w.target.account);
      if (w.stopped) return;
      if (!appToken) {
        w.missingAppToken = true;
        w.connected = false;
        w.lastError = undefined;
        return;
      }
      w.missingAppToken = false;

      const res = await fetchFn(CONNECTIONS_OPEN_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${appToken}`, "Content-Type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.any([w.abort.signal, AbortSignal.timeout(OPEN_TIMEOUT_MS)]),
      });
      const data = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (w.stopped) return;
      if (!res.ok || !isRecord(data) || data.ok !== true || !str(data.url)) {
        const code = isRecord(data) ? str(data.error) : undefined;
        throw new Error(code ? `apps.connections.open failed: ${code}` : `apps.connections.open failed (HTTP ${res.status})`);
      }

      const ws = createWs(str(data.url)!);
      w.ws = ws;

      ws.addEventListener("open", () => {
        if (w.stopped || w.ws !== ws) return;
        w.connected = true;
        w.lastError = undefined;
        w.backoffMs = baseReconnectMs;
      });

      ws.addEventListener("message", (ev) => {
        if (w.stopped || w.ws !== ws) return;
        let frame: unknown;
        try {
          frame = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data ?? ""));
        } catch {
          return;
        }
        if (!isRecord(frame)) return;
        const envelopeId = str(frame.envelope_id);
        if (envelopeId) {
          try {
            ws.send(JSON.stringify({ envelope_id: envelopeId }));
          } catch {
            // Socket may already be closing; close handler will reconnect.
          }
        }
        if (frame.type === "disconnect") {
          w.connected = false;
          try {
            ws.close();
          } catch {
            // Ignore close errors.
          }
          return;
        }
        if (frame.type === "events_api" && isRecord(frame.payload)) {
          void handleEvent(w, frame.payload);
        }
      });

      ws.addEventListener("error", () => {
        if (w.stopped || w.ws !== ws) return;
        w.lastError = "Socket Mode connection error";
      });

      ws.addEventListener("close", () => {
        if (w.ws === ws) w.ws = undefined;
        w.connected = false;
        if (!w.stopped) scheduleReconnect(w);
      });
    } catch (error) {
      if (w.stopped || w.abort.signal.aborted) return;
      w.connected = false;
      w.lastError = error instanceof Error ? error.message.slice(0, 120) : "Socket Mode failed";
      scheduleReconnect(w);
    }
  }

  function stopWatcher(account: string): void {
    const w = watchers.get(account);
    if (!w) return;
    w.stopped = true;
    w.connected = false;
    if (w.timer) clearTimeout(w.timer);
    w.abort.abort();
    const ws = w.ws;
    w.ws = undefined;
    try {
      ws?.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    watchers.delete(account);
  }

  return {
    sync(targets) {
      const wanted = new Set(targets.map((t) => t.account));
      for (const account of [...watchers.keys()]) {
        if (!wanted.has(account)) stopWatcher(account);
      }
      for (const target of targets) {
        const existing = watchers.get(target.account);
        if (existing) {
          existing.target = target;
          if (existing.missingAppToken && !existing.ws && !existing.timer) {
            void connect(existing);
          }
          continue;
        }
        const watcher: Watcher = {
          target,
          abort: new AbortController(),
          backoffMs: baseReconnectMs,
          connected: false,
          stopped: false,
          missingAppToken: false,
          seen: new Set(),
        };
        watchers.set(target.account, watcher);
        void connect(watcher);
      }
    },

    status(account) {
      const w = watchers.get(account);
      if (!w) return undefined;
      if (w.missingAppToken) return "on · missing Socket Mode App-Level Token (xapp-)";
      if (w.connected) return "on (Socket Mode connected)";
      return w.lastError ? `on (reconnecting) · last error: ${w.lastError}` : "on (connecting via Socket Mode)";
    },

    stop() {
      for (const account of [...watchers.keys()]) stopWatcher(account);
    },
  };
}
