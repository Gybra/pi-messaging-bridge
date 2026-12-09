export type NotifyProvider = "whatsapp" | "telegram";

/** Loopback API coordinates for one running bridge instance. */
export type BridgeEndpoint = { port: number; token: Uint8Array };

export type BridgeEvent =
  | { type: "state"; state: string; connected: boolean }
  | { type: "message"; conversationId: string; messageId: string; timestamp?: string; outgoing: boolean }
  | { type: "ping" };

export type NotificationDetails = {
  provider: NotifyProvider;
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
};

export type NotifierDeps = {
  connect(provider: NotifyProvider, account: string): Promise<BridgeEndpoint>;
  emit(message: { customType: string; content: string; display: true; details: NotificationDetails }): void;
  reconnectMs?: number;
  maxReconnectMs?: number;
  idleTimeoutMs?: number;
  readTimeoutMs?: number;
};

export type Notifier = {
  sync(targets: NotificationTarget[]): void;
  status(provider: NotifyProvider, account: string): string | undefined;
  stop(): void;
};
