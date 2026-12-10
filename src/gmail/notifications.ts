// Opt-in in-session polling notifications for Gmail (interval of minutes, notify-only, read-only metadata).
import { formatNotification, NOTIFICATION_CUSTOM_TYPE } from "../notifications.ts";
import type { GmailNotificationTarget, GmailPoller, GmailPollerDeps } from "../types/notifications.ts";
import { mimeHeader, parseParticipant } from "./mime.ts";

export const DEFAULT_GMAIL_POLL_MS = 5 * 60_000;
const MAX_SEEN = 2000;
const MAX_LIST_RESULTS = 20;
const MAX_NOTIFY_PER_POLL = 10;
const OVERLAP_MS = 2 * 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

type Watcher = {
  target: GmailNotificationTarget;
  startedAtMs: number;
  sinceSec: number;
  seeded: boolean;
  seen: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  abort: AbortController;
  stopped: boolean;
  lastError?: string;
};

function rememberSeen(seen: Set<string>, id: string): void {
  seen.delete(id);
  seen.add(id);
  if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
}

function allowedThread(target: GmailNotificationTarget, threadId: string): boolean {
  return !target.readFrom || target.readFrom.includes(threadId);
}

/** Polls enabled Gmail accounts on an interval of minutes for new unread Inbox emails. */
export function createGmailPoller(deps: GmailPollerDeps): GmailPoller {
  const intervalMs = Math.max(10, deps.intervalMs ?? DEFAULT_GMAIL_POLL_MS);
  const now = deps.now ?? Date.now;
  const watchers = new Map<string, Watcher>();

  function schedule(w: Watcher, delayMs = intervalMs): void {
    if (w.stopped) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      w.timer = undefined;
      void pollOnce(w);
    }, delayMs);
    w.timer.unref?.();
  }

  async function pollOnce(w: Watcher): Promise<void> {
    if (w.stopped) return;
    try {
      await deps.beforeRead?.();
      if (w.stopped) return;

      const query = w.seeded ? `in:inbox is:unread after:${w.sinceSec}` : "in:inbox is:unread";
      const listed = await deps.call(w.target.account, "list_messages", { q: query, maxResults: MAX_LIST_RESULTS }, w.abort.signal);
      if (w.stopped) return;

      const stubs = isRecord(listed) && Array.isArray(listed.messages) ? listed.messages.filter(isRecord) : [];

      if (!w.seeded) {
        for (const stub of stubs) {
          const id = str(stub.id);
          if (id) rememberSeen(w.seen, id);
        }
        w.seeded = true;
        w.lastError = undefined;
        schedule(w);
        return;
      }

      const fresh = stubs
        .map((s) => ({ id: str(s.id), threadId: str(s.threadId) }))
        .filter((s): s is { id: string; threadId: string } => Boolean(s.id && s.threadId && !w.seen.has(s.id) && allowedThread(w.target, s.threadId)))
        .slice(0, MAX_NOTIFY_PER_POLL)
        .reverse();

      for (const item of fresh) {
        if (w.stopped) return;
        rememberSeen(w.seen, item.id);
        const raw = await deps.call(
          w.target.account,
          "get_message",
          { messageId: item.id, format: "metadata", metadataHeaders: ["From", "Subject", "Date"] },
          w.abort.signal,
        );
        if (w.stopped || !isRecord(raw)) continue;

        const internalMs = typeof raw.internalDate === "string" && /^[0-9]+$/.test(raw.internalDate) ? Number(raw.internalDate) : undefined;
        if (internalMs !== undefined && internalMs < w.startedAtMs) continue;

        await deps.beforeRead?.();
        if (w.stopped || !allowedThread(w.target, item.threadId)) continue;

        const subject = mimeHeader(raw.payload, "Subject") ?? "(no subject)";
        const fromHeader = mimeHeader(raw.payload, "From");
        const from = fromHeader ? parseParticipant(fromHeader) : undefined;
        const sender = from?.name ?? from?.email;
        const snippet = str(raw.snippet);
        const timestamp = internalMs !== undefined ? new Date(internalMs).toISOString() : undefined;

        deps.emit({
          customType: NOTIFICATION_CUSTOM_TYPE,
          content: formatNotification(w.target, { chatName: subject, sender, text: snippet }),
          display: true,
          details: {
            provider: "gmail",
            account: w.target.account,
            label: w.target.label,
            conversationId: item.threadId,
            messageId: item.id,
            timestamp,
          },
        });
      }

      w.sinceSec = Math.max(w.sinceSec, Math.floor((now() - OVERLAP_MS) / 1000));
      w.lastError = undefined;
    } catch (error) {
      if (w.stopped || w.abort.signal.aborted) return;
      w.lastError = error instanceof Error ? error.message.slice(0, 120) : "poll failed";
    }
    schedule(w);
  }

  function stopWatcher(account: string): void {
    const w = watchers.get(account);
    if (!w) return;
    w.stopped = true;
    if (w.timer) clearTimeout(w.timer);
    w.abort.abort();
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
          continue;
        }
        const startedAtMs = now();
        const watcher: Watcher = {
          target,
          startedAtMs,
          sinceSec: Math.floor(startedAtMs / 1000),
          seeded: false,
          seen: new Set(),
          abort: new AbortController(),
          stopped: false,
        };
        watchers.set(target.account, watcher);
        void pollOnce(watcher);
      }
    },

    status(account) {
      const w = watchers.get(account);
      if (!w) return undefined;
      const mins = Math.max(1, Math.round(intervalMs / 60_000));
      const base = `on (polling every ${mins}m)`;
      return w.lastError ? `${base} · last error: ${w.lastError}` : base;
    },

    stop() {
      for (const account of [...watchers.keys()]) stopWatcher(account);
    },
  };
}
