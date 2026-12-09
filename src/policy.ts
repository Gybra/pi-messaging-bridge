import type { ResolvedAccount } from "./types/provider.ts";

const PERMISSION_NAMES = { read: "Reading", send: "Sending", draft: "Creating drafts", mark_read: "Marking as read", labels: "Changing labels" } as const;

/**
 * Decides whether one raw provider tool call may run; returns why not, or undefined.
 * Every provider tool call passes here, whether a facade tool, a codemode script or a
 * subagent made it. Calls made by the facade skip the read allowlist, which the facade
 * applies to its own results.
 */
export function policyBlock(target: ResolvedAccount & { tool: string }, args: Record<string, unknown>, viaFacade: boolean): string | undefined {
  const { provider, account, settings, tool } = target;
  const where = `${provider.id} account "${account}"`;
  const toolClass = provider.toolClasses[tool];
  if (!toolClass) return `${tool} is not supported by pi-messaging-bridge for ${provider.id}, so it is blocked.`;
  const { operation, conversationArg, recipientArgs = [] } = toolClass;
  if (!settings.permissions.includes(operation)) {
    return `${PERMISSION_NAMES[operation]} is not enabled for the ${where}. Only the user can enable it, with /messaging-permissions.`;
  }
  if (operation === "send" || operation === "draft") {
    const recipients = [conversationArg, ...recipientArgs].flatMap((name) => (name ? valuesOf(args[name]) : []));
    if (recipients.length === 0) return `This ${operation} has no recipient pi-messaging-bridge can check, so it is blocked.`;
    const outside = recipients.find((r) => !settings.sendTo.includes(r));
    if (outside !== undefined) {
      return `"${outside}" is not in the send allowlist of the ${where}. Only the user can add it, with /messaging-permissions.`;
    }
    if (operation === "send" && provider.approval === "review") return `Sending on ${provider.id} needs the review screen, which is not available yet.`;
    return undefined;
  }
  if (settings.readFrom && !viaFacade) {
    const conversation = conversationArg ? args[conversationArg] : undefined;
    if (typeof conversation !== "string" || !settings.readFrom.includes(conversation)) {
      return `The ${where} limits access to selected conversations: use the messaging_* tools, which apply that limit.`;
    }
  }
  return undefined;
}

function valuesOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}
