import type { OPERATIONS, PROVIDER_IDS } from "../config.ts";
import type { AccountSettings, AccountStatus } from "./config.ts";
import type {
  AttachmentRequest,
  ContactQuery,
  Conversation,
  ConversationQuery,
  ConversationRef,
  DownloadedFile,
  Message,
  MessageQuery,
  Page,
  Participant,
  ScheduledMessage,
  ScheduledMessageQuery,
  ScheduledMessageRef,
  SearchQuery,
  SendReceipt,
  SendRequest,
} from "./messaging.ts";

export type ProviderId = (typeof PROVIDER_IDS)[number];

/** A permission unit the user grants per account. */
export type Operation = (typeof OPERATIONS)[number];

/** How the policy treats one raw MCP tool of a provider. */
export type ToolClass = {
  operation: Operation;
  /** Optional override when one raw tool requires specific operations for its arguments (e.g. removing UNREAD vs other labels). */
  operationsFor?: (args: Record<string, unknown>) => Operation[];
  /** Optional argument-level validation/block reason checked before permission checks. */
  block?: (args: Record<string, unknown>) => string | undefined;
  /** Argument naming the one conversation the call touches, when there is one. */
  conversationArg?: string;
};

/** Calls one raw tool of the provider's MCP server for the resolved account; returns the tool's structured result. */
export type Call = {
  (tool: string, args: Record<string, unknown>): Promise<unknown>;
  /** The account's MCP server name, for state a provider keeps per account. */
  readonly server?: string;
  /** True when the account restricts reads to selected conversations (readFrom). */
  readonly restricted?: boolean;
};

/**
 * Maps the uniform messaging operations to one provider's MCP tools. A provider implements only
 * what its backend supports; a missing method means the capability does not exist.
 */
export type Provider = {
  id: ProviderId;
  /** True when the provider talks to its backend API directly instead of via a Pi MCP server. */
  direct?: boolean;
  /** MCP server name of an account (or logical identifier for direct providers). */
  server(account: string): string;
  /** Who approves sends: the bridge with signed approvals, or this package's review screen. */
  approval: "bridge" | "review";
  /** Every raw MCP tool of the provider and its permission class. Unlisted tools are blocked. */
  toolClasses: Readonly<Record<string, ToolClass>>;
  listConversations?(call: Call, query: ConversationQuery): Promise<Page<Conversation>>;
  getMessages?(call: Call, query: MessageQuery): Promise<Page<Message>>;
  search?(call: Call, query: SearchQuery): Promise<Page<Message>>;
  listContacts?(call: Call, query: ContactQuery): Promise<Page<Participant>>;
  send?(call: Call, request: SendRequest): Promise<SendReceipt>;
  downloadAttachment?(call: Call, request: AttachmentRequest): Promise<DownloadedFile>;
  markRead?(call: Call, ref: ConversationRef): Promise<void>;
  listScheduledMessages?(call: Call, query: ScheduledMessageQuery): Promise<Page<ScheduledMessage>>;
  cancelScheduledMessage?(call: Call, ref: ScheduledMessageRef): Promise<void>;
};

/** Facade operations a provider may implement. */
export type Capability =
  | "listConversations"
  | "getMessages"
  | "search"
  | "listContacts"
  | "send"
  | "downloadAttachment"
  | "markRead"
  | "listScheduledMessages"
  | "cancelScheduledMessage";

/** An account the facade or the policy acts on. */
export type ResolvedAccount = { provider: Provider; account: string; server: string; settings: AccountSettings };

/** Dispatch-time context carried from a facade tool call into the raw `tool_call` policy hook. */
export type FacadeCallContext = { conversationId?: string };

export type Registry = {
  /** Every known account: configured ones plus each provider's default account. */
  accounts(): AccountStatus[];
  /** The account a call targets; throws MessagingError when it is unknown, ambiguous or not connected. */
  resolve(provider: string, account?: string): ResolvedAccount;
  /** The account and raw tool name of an MCP tool, when the tool belongs to a known account. */
  byTool(toolName: string): (ResolvedAccount & { tool: string }) | undefined;
};
