import type { Socket } from "node:net";

export type NotifyProvider = "whatsapp" | "telegram";
export type NotificationProvider = NotifyProvider | "gmail" | "slack";

export type ConnectErrorCode = "not_configured" | "not_running" | "no_port" | "token_unavailable" | "status_unavailable" | "unsupported_platform";

/** Loopback API coordinates for one running bridge instance. */
export type BridgeEndpoint = {
  port: number;
  token: Uint8Array;
  /**
   * When provided, opens a TCP socket whose established peer has been verified at the OS level
   * BEFORE any HTTP bytes (including the bearer token) are written to it.
   */
  connectSocket?(signal: AbortSignal): Promise<Socket>;
};

export type BridgeEvent =
  | { type: "state"; state: string; connected: boolean }
  | { type: "message"; conversationId: string; messageId: string; timestamp?: string; outgoing: boolean }
  | { type: "ping" };

export type NotificationDetails = {
  provider: NotificationProvider;
  account: string;
  label?: string;
  conversationId: string;
  messageId: string;
  timestamp?: string;
};

export type NotificationTarget = {
  provider: NotifyProvider;
  account: string;
  label?: string;
  readFrom?: string[];
  bridgePath?: string;
};

export type NotifierDeps = {
  connect(provider: NotifyProvider, account: string, signal?: AbortSignal): Promise<BridgeEndpoint>;
  emit(message: { customType: string; content: string; display: true; details: NotificationDetails }): void;
  /** Called before bridge reads and emissions so revocations made in another session take effect immediately. */
  beforeRead?(): Promise<void>;
  reconnectMs?: number;
  maxReconnectMs?: number;
  stableMs?: number;
  idleTimeoutMs?: number;
  readTimeoutMs?: number;
  maxPending?: number;
  /** Clock source for cutoff and stability checks (defaults to Date.now). */
  now?: () => number;
};

export type Notifier = {
  sync(targets: NotificationTarget[]): void;
  /** Restarts a watcher stopped after a 404 (for example after an explicit bridge repair or update). */
  retry(provider: NotifyProvider, account: string): void;
  status(provider: NotifyProvider, account: string): string | undefined;
  stop(): void;
};

/** A chat the user can pick in /messaging: its stable ID, its name and, when known, its kind. */
export type ChatChoice = { id: string; name: string; kind?: "contact" | "group" | "channel" | "saved" };

export type GmailNotificationTarget = {
  provider: "gmail";
  account: string;
  label?: string;
  readFrom?: string[];
};

export type GmailPollerDeps = {
  call(account: string, tool: "list_messages" | "get_message", args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  emit(message: { customType: string; content: string; display: true; details: NotificationDetails }): void;
  /** Called before Gmail reads and emissions so revocations made in another session take effect immediately. */
  beforeRead?(): Promise<void>;
  /** Poll interval in milliseconds (defaults to 5 minutes). */
  intervalMs?: number;
  now?: () => number;
};

export type GmailPoller = {
  sync(targets: GmailNotificationTarget[]): void;
  status(account: string): string | undefined;
  stop(): void;
};
