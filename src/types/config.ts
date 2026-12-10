import type { Capability, Operation, ProviderId } from "./provider.ts";
import type { SaveHooks } from "./bridges.ts";

/** Options for compare-and-swap config writes under the cross-process lock. */
export type SaveConfigOptions = SaveHooks & {
  expectedRaw?: string | null;
  lockTimeoutMs?: number;
};

/** One account's permissions. Accounts without an entry are read-only. */
export type AccountConfig = {
  provider: ProviderId;
  account: string;
  label?: string;
  permissions: Operation[];
  /** When set, reads are limited to these conversations. */
  readFrom?: string[];
  /** Gmail / Asana: the account's OAuth Client ID (not a secret; the secret is in a private file or environment variable). */
  clientId?: string;
  /** WhatsApp / Telegram / Gmail: show in-session notifications when new messages arrive (opt-in, off by default). */
  notifications?: boolean;
  /** WhatsApp / Telegram / Gmail: when set, notifications come only from these conversations (reads are not limited by it). */
  notifyFrom?: string[];
};

/** The bridge executable this package runs for WhatsApp and Telegram accounts (absolute paths). */
export type BridgePaths = { whatsapp?: string; telegram?: string };

export type Config = { version: 1; accounts: AccountConfig[]; bridges?: BridgePaths };

export type AccountSettings = Pick<AccountConfig, "permissions" | "readFrom">;

/** An account the registry knows, with what it can do right now. */
export type AccountStatus = {
  provider: ProviderId;
  account: string;
  label?: string;
  server: string;
  available: boolean;
  permissions: Operation[];
  capabilities: Capability[];
};
