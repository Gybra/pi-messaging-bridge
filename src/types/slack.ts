import type { BridgeAccounts } from "./bridges.ts";
import type { NotificationDetails } from "./notifications.ts";

export type SlackClient = {
  clientId: string;
  clientSecret: string;
};

export type SlackSecretRecord = {
  clientId: string;
  clientSecret?: string;
  appToken?: string;
};

export type SlackToken = {
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  teamId?: string;
  teamName?: string;
  userId?: string;
  userName?: string;
};

export type SlackFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type SlackOAuthOptions = {
  fetch?: SlackFetch;
  /** Fixed loopback port (defaults to SLACK_CALLBACK_PORT; 0 picks an ephemeral port in tests). */
  port?: number;
  /** Opens the Slack consent URL in the user's browser; omitted uses the OS default opener. */
  openBrowser?: (url: string) => Promise<void> | void;
  /** Called with the authorization URL once the loopback listener is ready. */
  onAuthUrl?: (url: string) => void;
  /** Timeout in milliseconds waiting for the OAuth callback (default 3 minutes). */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type SlackKnownChannel = {
  id: string;
  name: string;
  kind?: "direct" | "group" | "channel";
};

export type SlackScheduledPreview = {
  postAt: number;
  text: string;
};

export type SlackNotificationTarget = {
  provider: "slack";
  account: string;
  label?: string;
  readFrom?: string[];
};

/** Minimal WebSocket contract used by Socket Mode (satisfied by Node's global WebSocket and test doubles). */
export type SlackWebSocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

export type SlackSocketDeps = {
  getAppToken(account: string): Promise<string | undefined>;
  getIdentity(account: string): Promise<{ teamId?: string; userId?: string } | undefined>;
  resolveChannel?(account: string, channelId: string): Promise<string | undefined>;
  resolveUser?(account: string, userId: string): Promise<string | undefined>;
  emit(message: { customType: string; content: string; display: true; details: NotificationDetails }): void;
  /** Called before Slack reads and emissions so revocations made in another session take effect immediately. */
  beforeRead?(): Promise<void>;
  fetch?: SlackFetch;
  createWebSocket?: (url: string) => SlackWebSocket;
  reconnectMs?: number;
  maxReconnectMs?: number;
};

export type SlackSocketNotifier = {
  sync(targets: SlackNotificationTarget[]): void;
  status(account: string): string | undefined;
  stop(): void;
};

export type SlackBridgeAccounts = BridgeAccounts & {
  getAppToken(account: string): Promise<string | undefined>;
  getIdentity(account: string): Promise<{ teamId?: string; userId?: string } | undefined>;
};
