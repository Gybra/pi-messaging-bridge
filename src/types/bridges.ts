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
  /** One line about an account's bridge, login and pairing. */
  status(account: string): Promise<string>;
  /** Lets this Pi session approve the account's messages. */
  pair(ctx: ExtensionContext, account: string): Promise<void>;
  /** Cancels pending approvals; on quit or reload also revokes this session's pairing. */
  shutdown(reason: string): Promise<void>;
  /** Why a file or shell tool call is blocked, if it reaches the bridges' private files. */
  guard(event: { toolName: string; input: Record<string, unknown> }): string | undefined;
};

export type MenuDeps = {
  registry: Registry;
  bridges: readonly BridgeAccounts[];
  /** Providers another installed package manages now, with that package's name. */
  managedElsewhere(): ReadonlyMap<string, string>;
  config(): Config;
  save(next: Config): Promise<void>;
};
