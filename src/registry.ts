import { accountSettings } from "./config.ts";
import { MessagingError } from "./errors.ts";
import type { AccountStatus, Config } from "./types/config.ts";
import type { Capability, Provider, Registry, ResolvedAccount } from "./types/provider.ts";

const CAPABILITIES: Capability[] = [
  "listConversations",
  "getMessages",
  "search",
  "listContacts",
  "send",
  "downloadAttachment",
  "markRead",
  "listScheduledMessages",
  "cancelScheduledMessage",
];

/** Pi's name prefix for the tools of an MCP server (every character other than letters, digits and _ becomes _). */
export function toolPrefix(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;
}

export function capabilitiesOf(provider: Provider): Capability[] {
  return CAPABILITIES.filter((c) => typeof provider[c] === "function");
}

/**
 * Knows which accounts exist (the configured ones, of the providers this package manages
 * now) and which are connected, judged by whether Pi currently has tools from their MCP server.
 */
export function createRegistry(
  allProviders: readonly Provider[],
  deps: { toolNames(): string[]; config(): Config; enabled?(provider: Provider): boolean; usable?(provider: Provider, account: string): boolean },
): Registry {
  const providers = () => allProviders.filter((p) => deps.enabled?.(p) ?? true);
  function known(): ResolvedAccount[] {
    const config = deps.config();
    return providers().flatMap((provider) =>
      config.accounts
        .filter((a) => a.provider === provider.id)
        .map(({ account }) => ({ provider, account, server: provider.server(account), settings: accountSettings(config, provider.id, account) })),
    );
  }

  function accounts(): AccountStatus[] {
    const config = deps.config();
    const tools = deps.toolNames();
    return known().map(({ provider, account, server, settings }) => ({
      provider: provider.id,
      account,
      label: config.accounts.find((a) => a.provider === provider.id && a.account === account)?.label,
      server,
      available: (provider.direct ? true : tools.some((name) => name.startsWith(toolPrefix(server)))) && (deps.usable?.(provider, account) ?? true),
      permissions: settings.permissions,
      capabilities: capabilitiesOf(provider),
    }));
  }

  return {
    accounts,
    resolve(providerId, account) {
      const all = known();
      if (!providers().some((p) => p.id === providerId)) {
        throw new MessagingError("unknown_provider", `Unknown provider "${providerId}". Providers: ${providers().map((p) => p.id).join(", ") || "none"}.`);
      }
      const statuses = accounts().filter((a) => a.provider === providerId);
      const pick = (name: string) => all.find((a) => a.provider.id === providerId && a.account === name) as ResolvedAccount;
      if (account !== undefined) {
        const status = statuses.find((a) => a.account === account);
        if (!status) throw new MessagingError("unknown_account", `No ${providerId} account "${account}". Accounts: ${statuses.map((a) => a.account).join(", ") || "none"}.`);
        if (!status.available) throw notConnected(providerId, account);
        return pick(account);
      }
      const available = statuses.filter((a) => a.available);
      if (available.length === 1) return pick(available[0].account);
      if (available.length === 0) throw notConnected(providerId);
      throw new MessagingError("ambiguous_account", `Several ${providerId} accounts are connected; pass account as one of: ${available.map((a) => a.account).join(", ")}.`);
    },
    byTool(toolName) {
      const match = known()
        .filter((a) => !a.provider.direct && toolName.startsWith(toolPrefix(a.server)))
        .sort((a, b) => toolPrefix(b.server).length - toolPrefix(a.server).length)[0];
      return match && { ...match, tool: toolName.slice(toolPrefix(match.server).length) };
    },
  };
}

function notConnected(provider: string, account?: string): MessagingError {
  const which = account ? `The ${provider} account "${account}" is` : `No ${provider} account is`;
  return new MessagingError("unavailable", `${which} connected in this Pi session. The user can check /messaging.`);
}
