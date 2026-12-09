import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.ts";
import type { Registry } from "./provider.ts";

/** The providers whose accounts run on a local bridge this package installs and manages. */
export type BridgeProviderId = "whatsapp" | "telegram";

/** Setup, approval and removal of one bridge provider's accounts, as the /messaging menu uses them. */
export type BridgeAccounts = {
  provider: BridgeProviderId;
  /** Registers the MCP server of each account and drops the others'. */
  register(ctx: ExtensionContext, accounts: string[]): Promise<void>;
  /** The approval step of an outgoing raw tool call of an account; undefined when it is not a send. */
  approve(event: ToolCallEvent, ctx: ExtensionContext, account: string, tool: string): Promise<ToolCallEventResult | undefined>;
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
};
