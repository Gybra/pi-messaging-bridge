// Types of the whatsapp bridge code, copied from pi-whatsapp (541a222), src/types/.
import type { BRIDGE_STATES } from "../bridges/whatsapp/bridge-client.ts";
import type { Config } from "./config.ts";
import type { SaveHooks } from "./bridges.ts";
import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { KINDS } from "../bridges/whatsapp/protocol.ts";
export type SendKind = (typeof KINDS)[number];

export type SendInput = { kind: SendKind; recipient: string; message: string; media_id: string };

export type AttachmentView = { id: string; name: string; mime: string; size: number; sha256: string };

export type ApprovalPayload = {
  version: 1;
  draft_id: string;
  recipient_jid: string;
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

export type BridgeState = (typeof BRIDGE_STATES)[number];

export type RuntimeStatus = {
  state: BridgeState;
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
  state: BridgeState;
  connected: boolean;
  linked: boolean;
  approver_id: string;
  autostart: boolean;
  /** The account's API port; absent from bridges older than --instance (then 8080). */
  api_port?: number;
  data_dir: string;
  log_file: string;
};

export type LinkEvent = { event: "qr"; modules: string[]; expires_in: number } | { event: "notice" | "linked"; message: string } | { event: "confirm_code"; code: string; message: string };

/** How a bridge command ended; `error` is the bridge's own message. */
export type BridgeOutcome = { ok: true } | { ok: false; error: string };

export type LinkProcess = {
  /** Answers a confirm_code event. */
  answer(confirmed: boolean): void;
  cancel(): void;
  done: Promise<BridgeOutcome>;
};

export type BridgeRelease = { version: string | null; assets: Record<string, { file: string; sha256: string }> };

export type ConfiguredServer = { source: string; command?: unknown; args?: unknown };

/** What the WhatsApp accounts need from Pi and the system; tests replace the OS-facing parts. */
export type WhatsAppDeps = {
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
  withInstanceLock?<T>(provider: "whatsapp", account: string, fn: () => Promise<T>): Promise<T>;
  removeAccount?(provider: "whatsapp", account: string): Promise<void>;
  removeUnusedBridge?(provider: "whatsapp", deleteBridge: () => Promise<void>, excludeAccount?: string): Promise<boolean>;
  hasOtherInstanceLocks?(provider: "whatsapp", excludeAccount?: string): Promise<boolean>;
};
