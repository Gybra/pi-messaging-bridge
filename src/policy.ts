import type { ResolvedAccount } from "./types/provider.ts";

const PERMISSION_NAMES = { read: "Reading", send: "Sending", draft: "Creating drafts", mark_read: "Marking as read", labels: "Changing labels" } as const;

export type FacadeCallContext = { conversationId?: string; unverifiedMessage?: boolean };

/**
 * Decides whether one raw provider tool call may run; returns why not, or undefined.
 * Every provider tool call passes here, whether a facade tool, a codemode script or a
 * subagent made it. Calls made by the facade skip the read allowlist, which the facade
 * applies to its own results, except when `facadeContext` carries a conversation/message
 * check that must hold against fresh settings at dispatch time.
 */
export function policyBlock(
  target: ResolvedAccount & { tool: string },
  args: Record<string, unknown>,
  viaFacade: boolean,
  facadeContext?: FacadeCallContext,
): string | undefined {
  const { provider, account, settings, tool } = target;
  const where = `${provider.id} account "${account}"`;
  const toolClass = provider.toolClasses[tool];
  if (!toolClass) return `${tool} is not supported by pi-messaging-bridge for ${provider.id}, so it is blocked.`;
  const blocked = toolClass.block?.(args);
  if (blocked) return blocked;
  const operations = toolClass.operationsFor ? toolClass.operationsFor(args) : [toolClass.operation];
  const { conversationArg } = toolClass;
  for (const operation of operations) {
    if (!settings.permissions.includes(operation)) {
      return `${PERMISSION_NAMES[operation]} is not enabled for the ${where}. Only the user can enable it, with /messaging.`;
    }
  }
  if (operations.some((op) => op === "send" || op === "draft")) {
    // A quoted reply copies a message's content: it needs reading, and only the facade checks that the message
    // belongs to a thread found in this session and allowed by the read allowlist.
    if (toolClass.quotesArg && args[toolClass.quotesArg] !== undefined) {
      if (!settings.permissions.includes("read")) return `Reading is not enabled for the ${where}, and a reply quotes the answered message. Only the user can enable it, with /messaging.`;
      if (!viaFacade) return `A reply in a thread of the ${where} must go through messaging_send, which checks the thread it quotes.`;
    }
    // Any recipient: the user reviews each message, with its recipient, before it is sent.
    return undefined;
  }
  if (settings.readFrom) {
    if (viaFacade) {
      if (facadeContext?.conversationId !== undefined && !settings.readFrom.includes(facadeContext.conversationId)) {
        return `The ${where} limits access to selected conversations, and this is not one of them.`;
      }
      if (facadeContext?.unverifiedMessage) {
        return `The ${where} limits access to selected conversations: find this thread with messaging_list_conversations or messaging_search first, and pass a messageId listed for it.`;
      }
    } else {
      const conversation = conversationArg ? args[conversationArg] : undefined;
      if (typeof conversation !== "string" || !settings.readFrom.includes(conversation)) {
        return `The ${where} limits access to selected conversations: use the messaging_* tools, which apply that limit.`;
      }
    }
  }
  return undefined;
}
