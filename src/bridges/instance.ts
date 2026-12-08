// One bridge instance per WhatsApp or Telegram account. The "default" account is the
// bridge without --instance, exactly as pi-whatsapp and pi-tg run it; any other
// account name is the bridge's instance name (whatsapp-mcp/tg-mcp --instance NAME).

export const DEFAULT_ACCOUNT = "default";

/** The bridge arguments that select an account, to put before the command. */
export function instanceArgs(account: string): string[] {
  return account === DEFAULT_ACCOUNT ? [] : ["--instance", account];
}

/** An account's data directory, derived from the default one as the bridges do. */
export function instanceDir(defaultDir: string, account: string): string {
  if (defaultDir === "") return "";
  return account === DEFAULT_ACCOUNT ? defaultDir : `${defaultDir}-${account}`;
}

/** The MCP server name of an account: "whatsapp", "whatsapp-work". */
export function serverName(provider: string, account: string): string {
  return account === DEFAULT_ACCOUNT ? provider : `${provider}-${account}`;
}
