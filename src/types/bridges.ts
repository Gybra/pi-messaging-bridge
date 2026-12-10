import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.ts";
import type { ChatChoice } from "./notifications.ts";
import type { ProviderId, Registry } from "./provider.ts";

/** Transactional hooks that run inside the cross-process config lock once the snapshot check passes. */
export type SaveHooks = {
  beforeCommit?: () => Promise<void>;
  rollback?: () => Promise<void>;
  afterCommit?: () => Promise<void>;
};

/** Saving the config and checking snapshots under the cross-process config lock. */
export type ConfigAccess = {
  config(): Config;
  save(next: Config, hooks?: SaveHooks): Promise<void>;
  /** Reloads the settings file from disk; returns why it cannot be read, if it cannot. */
  reload?(): Promise<string | undefined>;
  /** Runs work inside the cross-process config lock only when the file still matches this session's snapshot. */
  withSnapshot?<T>(fn: () => Promise<T>): Promise<T>;
  /** Reserves one (provider, account) instance across processes during connect, disconnect or uninstall. */
  withInstanceLock?<T>(provider: ProviderId, account: string, fn: () => Promise<T>): Promise<T>;
  /** Removes one account against the latest on-disk config after its instance teardown succeeded. */
  removeAccount?(provider: ProviderId, account: string): Promise<void>;
  /** Deletes a provider's downloaded bridge and forgets its path if no accounts or active instance locks remain. */
  removeUnusedBridge?(provider: "whatsapp" | "telegram", deleteBridge: () => Promise<void>, excludeAccount?: string): Promise<boolean>;
  /** Checks whether another instance lock for this provider is active on disk (fail-closed on error). */
  hasOtherInstanceLocks?(provider: "whatsapp" | "telegram", excludeAccount?: string): Promise<boolean>;
};

/**
 * Setup, approval and removal of one provider's accounts, as the /messaging menu uses them: the
 * WhatsApp and Telegram bridges, and the Gmail mailboxes.
 */
export type BridgeAccounts = {
  provider: ProviderId;
  /** Registers the MCP server of each account and drops the others'. */
  register(ctx: ExtensionContext, accounts: string[]): Promise<void>;
  /** The approval step of an outgoing raw tool call of an account; undefined when it is not a send. */
  approve(event: ToolCallEvent, ctx: ExtensionContext, account: string, tool: string): Promise<ToolCallEventResult | undefined>;
  /** Direct API execution for providers without an MCP server (includes write approval). */
  call?(ctx: ExtensionContext, account: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Installs, links or logs in, and starts an account's bridge, then adds the account. */
  connect(ctx: ExtensionContext, account: string): Promise<void>;
  /** Stops and removes an account's bridge after confirmation, then removes the account. */
  disconnect(ctx: ExtensionContext, account: string): Promise<void>;
  /**
   * Disconnects every account with choices the user already made, then forgets the bridge and
   * deletes it if a package downloaded it. Stops at the first step that fails, keeping what it
   * did not remove for a retry.
   */
  uninstall(ctx: ExtensionContext, choices: UninstallChoices): Promise<UninstallResult>;
  /** False when the account's server in Pi is not the one this package set up (for example an mcp.json server of the same name). */
  usable?(account: string): boolean;
  /** One line about an account's bridge, login and pairing. */
  status(account: string): Promise<string>;
  /** Cancels pending approvals; on quit or reload also revokes this session's pairing. */
  shutdown(reason: string): Promise<void>;
  /** Why a file or shell tool call is blocked, if it reaches the bridges' private files. */
  guard(event: { toolName: string; input: Record<string, unknown> }): string | undefined;
};

/** What the user chose once for every account when uninstalling the package. */
export type UninstallChoices = { purge: boolean; logout: boolean };

/** What is left for the user to do, and whether every step succeeded. */
export type UninstallResult = { notes: string[]; complete: boolean };

export type MenuDeps = {
  registry: Registry;
  bridges: readonly BridgeAccounts[];
  /** Providers another installed package manages now, with that package's name. */
  managedElsewhere(): ReadonlyMap<string, string>;
  config(): Config;
  save(next: Config): Promise<void>;
  /** Deletes this package's settings file. */
  removeConfig(): Promise<void>;
  /** Reads the settings file again; returns why it cannot be read, if it cannot. */
  reloadConfig(): Promise<string | undefined>;
  /** Status of an account's in-session notifications, when enabled. */
  notificationStatus?(provider: ProviderId, account: string): string | undefined;
  /** Retries a watcher that stopped after a 404 once the user repairs or updates its bridge. */
  restartNotifications?(provider: ProviderId, account: string): void;
  /** The account's recent chats from its local bridge, for the user's chat picker (WhatsApp and Telegram). */
  recentChats?(provider: ProviderId, account: string, ids?: readonly string[]): Promise<ChatChoice[]>;
};
