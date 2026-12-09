// Types of the telegram bridge code, copied from pi-tg (48c1af8), src/types/.
import type { CODE_TYPES, STATES as BRIDGE_STATES } from "../bridges/telegram/bridge-cli.ts";
import type { Config } from "./config.ts";
import type { SaveHooks } from "./bridges.ts";
import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { KINDS, PEER_KINDS } from "../bridges/telegram/protocol.ts";
import type { STATES as RUNTIME_STATES } from "../bridges/telegram/bridge-client.ts";
export type SendKind = (typeof KINDS)[number];

export type PeerKind = (typeof PEER_KINDS)[number];

export type SendInput = { kind: SendKind; recipient: string; message: string; media_id: string };

export type AttachmentView = { id: string; name: string; mime: string; size: number; sha256: string };

export type ApprovalPayload = {
  version: 1;
  draft_id: string;
  account_id: string;
  peer_id: string;
  peer_kind: PeerKind;
  peer_name: string;
  peer_username: string;
  message: string;
  kind: SendKind;
  attachment: AttachmentView | null;
  expires_at: number;
};

export type DraftView = { draft_id: string; payload_b64: string; challenge_b64: string; approver_id: string; expires_at: number };

export type ApprovalProof = { draft_id: string; signature_b64: string };

export type SessionSigner = {
  readonly publicKeyB64: string;
  readonly approverID: string;
  sign(challenge: Uint8Array): string;
  dispose(): void;
};

export type ReviewedDraft = { wire: DraftView; payload: ApprovalPayload; payloadBytes: Uint8Array; challengeBytes: Uint8Array };

export type ApprovalController = {
  handle(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
  cancelAll(): Promise<void>;
};

export type RuntimeStatus = {
  state: (typeof RUNTIME_STATES)[number];
  connected: boolean;
  approver_id: string;
};

export type BridgeClient = {
  status(signal?: AbortSignal): Promise<RuntimeStatus>;
  /** Returns the bridge's draft as received; callers validate it with decodeDraft. */
  prepare(input: SendInput, signal: AbortSignal): Promise<unknown>;
  cancel(draftID: string, signal?: AbortSignal): Promise<void>;
  revoke(signal?: AbortSignal): Promise<void>;
  preview(draftID: string, signal: AbortSignal): Promise<Uint8Array>;
};

export type BridgeStatus = {
  version: string;
  running: boolean;
  state: (typeof BRIDGE_STATES)[number];
  connected: boolean;
  configured: boolean;
  logged_in: boolean;
  approver_id: string;
  autostart: boolean;
  api_port: number;
  data_dir: string;
  log_file: string;
};

export type LoginEvent =
  | { event: "qr"; modules: string[]; expires_in: number }
  | { event: "need_phone" | "need_code" }
  | { event: "code_sent"; code_type: (typeof CODE_TYPES)[number]; code_length: number }
  | { event: "need_password"; hint: string; message: string }
  | { event: "notice" | "logged_in"; message: string };

export type LoginAnswer = { phone: string } | { code: string } | { password: string } | { cancel: true };

export type LoginProcess = {
  /** Answers need_phone, need_code or need_password. */
  answer(answer: LoginAnswer): void;
  cancel(): void;
  done: Promise<{ ok: true } | { ok: false; error: string }>;
};

export type BridgeRelease = { version: string | null; assets: Record<string, { file: string; sha256: string }> };

export type ConfiguredServer = { source: string; command?: unknown; args?: unknown };

/** What the Telegram accounts need from Pi and the system; tests replace the OS-facing parts. */
export type TelegramDeps = {
  agentDir: string;
  /** The default account's data directory, or "" when it cannot be determined. */
  dataDir(): string;
  release: BridgeRelease;
  platform: NodeJS.Platform;
  arch: string;
  fetchImpl?: typeof fetch;
  createSigner(): SessionSigner;
  /** Opens the API client of an account's bridge. */
  connect(bridgePath: string, account: string, dataDir: string): Promise<BridgeClient>;
  config(): Config;
  /** Saves the config and refreshes the accounts, servers and tools of this session. */
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  reload?(): Promise<string | undefined>;
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  withInstanceLock?<T>(provider: "telegram", account: string, fn: () => Promise<T>): Promise<T>;
  removeAccount?(provider: "telegram", account: string): Promise<void>;
  removeUnusedBridge?(provider: "telegram", deleteBridge: () => Promise<void>, excludeAccount?: string): Promise<boolean>;
  hasOtherInstanceLocks?(provider: "telegram", excludeAccount?: string): Promise<boolean>;
};
