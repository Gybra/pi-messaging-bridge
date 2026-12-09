import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_ACCOUNT } from "../src/bridges/instance.ts";
import { createWhatsAppAccounts } from "../src/bridges/whatsapp/accounts.ts";
import { createSessionSigner } from "../src/bridges/whatsapp/approval.ts";
import { bridgeStatus } from "../src/bridges/whatsapp/bridge-cli.ts";
import { createBridgeClient } from "../src/bridges/whatsapp/bridge-client.ts";
import { bridgeDataDir, loadBridgeToken } from "../src/bridges/whatsapp/paths.ts";
import { createTelegramAccounts } from "../src/bridges/telegram/accounts.ts";
import { createAsanaAccounts } from "../src/asana/accounts.ts";
import { createGmailAccounts } from "../src/gmail/accounts.ts";
import { createSessionSigner as createTelegramSigner } from "../src/bridges/telegram/approval.ts";
import { bridgeStatus as telegramStatus } from "../src/bridges/telegram/bridge-cli.ts";
import { createBridgeClient as createTelegramClient } from "../src/bridges/telegram/bridge-client.ts";
import { bridgeDataDir as telegramDataDir, loadBridgeToken as loadTelegramToken } from "../src/bridges/telegram/paths.ts";
import { configPath, EMPTY_CONFIG, loadConfig, saveConfig } from "../src/config.ts";
import { protectedToolCall } from "../src/guard.ts";
import { messagingMenu } from "../src/menu.ts";
import { policyBlock } from "../src/policy.ts";
import { asana } from "../src/providers/asana/index.ts";
import { gmail } from "../src/providers/gmail/index.ts";
import { telegram } from "../src/providers/telegram/index.ts";
import { whatsapp } from "../src/providers/whatsapp/index.ts";
import { createRegistry } from "../src/registry.ts";
import { registerTools } from "../src/tools.ts";
import type { BridgeAccounts } from "../src/types/bridges.ts";
import type { Config } from "../src/types/config.ts";
import type { Provider } from "../src/types/provider.ts";
import type { BridgeRelease } from "../src/types/whatsapp.ts";

/** Saving the config and reading it back, for the bridge accounts. */
type ConfigAccess = { config(): Config; save(next: Config): Promise<void> };

type Deps = {
  agentDir: string;
  providers: readonly Provider[];
  /** The managers of the bridge providers' accounts. */
  bridges(pi: ExtensionAPI, access: ConfigAccess): BridgeAccounts[];
};

// The packages this one replaces for a provider; when one is loaded, this package steps aside for that provider.
const OTHER_PACKAGES: Record<string, { command: string; name: string }> = {
  whatsapp: { command: "whatsapp-setup", name: "pi-whatsapp" },
  telegram: { command: "telegram-setup", name: "pi-tg" },
};

const orEmpty = (f: () => string) => {
  try {
    return f();
  } catch {
    return "";
  }
};

function defaultDeps(): Deps {
  const agentDir = getAgentDir();
  return {
    agentDir,
    providers: [whatsapp, telegram, gmail, asana],
    bridges: (pi, access) => [
      createWhatsAppAccounts(pi, {
        agentDir,
        dataDir: () => orEmpty(() => bridgeDataDir()),
        release: JSON.parse(readFileSync(new URL("../whatsapp-bridge-release.json", import.meta.url), "utf8")) as BridgeRelease,
        platform: process.platform,
        arch: process.arch,
        createSigner: () => createSessionSigner(),
        connect: async (path, account, dataDir) => {
          // Bridges older than --instance report no port: theirs is the default 8080.
          const port = (await bridgeStatus(path, account)).api_port || (account === DEFAULT_ACCOUNT ? 8080 : 0);
          if (!port) throw new Error("its bridge has not run yet");
          return createBridgeClient(await loadBridgeToken(dataDir), { port });
        },
        ...access,
      }),
      createTelegramAccounts(pi, {
        agentDir,
        dataDir: () => orEmpty(() => telegramDataDir()),
        release: JSON.parse(readFileSync(new URL("../telegram-bridge-release.json", import.meta.url), "utf8")) as BridgeRelease,
        platform: process.platform,
        arch: process.arch,
        createSigner: () => createTelegramSigner(),
        connect: async (path, account, dataDir) => {
          const port = (await telegramStatus(path, account)).api_port;
          if (!port) throw new Error("its bridge has no API port yet");
          return createTelegramClient(await loadTelegramToken(dataDir), { port });
        },
        ...access,
      }),
      createGmailAccounts(pi, { agentDir, ...access, env: process.env }),
      createAsanaAccounts(pi, { agentDir, ...access, env: process.env }),
    ],
  };
}

export default function (pi: ExtensionAPI): void {
  setup(pi, defaultDeps());
}

export function setup(pi: ExtensionAPI, deps: Deps): void {
  const file = configPath(deps.agentDir);
  let config: Config = EMPTY_CONFIG;
  let configProblem: string | undefined; // why the file could not be read; the session then runs read-only
  let session: ExtensionContext | undefined; // the latest context, for registering servers after changes
  const managedElsewhere = new Map<string, string>();
  // Calls made by the messaging_* tools; their provider calls skip the read allowlist, which the tools apply themselves.
  const facadeCalls = new Set<string>();
  const registry = createRegistry(deps.providers, {
    toolNames: () => pi.getAllTools().map((t) => t.name),
    config: () => config,
    enabled: (p) => !managedElsewhere.has(p.id),
    usable: (p, account) => bridges.find((b) => b.provider === p.id)?.usable?.(account) ?? true,
  });

  async function refresh(): Promise<void> {
    if (session) {
      for (const bridge of bridges) {
        const accounts = managedElsewhere.has(bridge.provider) ? [] : config.accounts.filter((a) => a.provider === bridge.provider).map((a) => a.account);
        await bridge.register(session, accounts);
      }
    }
    registerTools(pi, registry, facadeCalls, registry.accounts());
  }

  const access: ConfigAccess = {
    config: () => config,
    async save(next) {
      await saveConfig(file, next);
      config = next;
      configProblem = undefined;
      await refresh();
    },
  };
  const bridges = deps.bridges(pi, access);

  // A provider's server that is not one of its accounts here (an old mcp.json entry, or every
  // server while the config is unreadable) is blocked, so no raw call skips the permissions.
  // A provider another package manages is left to that package.
  function unmanagedServer(toolName: string): { block: true; reason: string } | undefined {
    const provider = deps.providers.find((p) => !managedElsewhere.has(p.id) && toolName.startsWith(`mcp__${p.id}_`));
    if (!provider) return undefined;
    return { block: true, reason: `${toolName} belongs to a ${provider.id} server that is not a connected account of pi-messaging-bridge, so it is blocked. The user can connect or check the account with /messaging.` };
  }
  // Pi lists tools only after loading, so the accounts are known from session_start on.
  registerTools(pi, registry, facadeCalls, []);

  /** Reads the settings file; an unreadable one never grants anything. Returns why it is unreadable. */
  async function readConfig(): Promise<string | undefined> {
    try {
      config = await loadConfig(file);
      configProblem = undefined;
    } catch (error) {
      config = EMPTY_CONFIG;
      configProblem = (error as Error).message;
    }
    return configProblem;
  }

  pi.on("session_start", async (_event, ctx) => {
    session = ctx;
    managedElsewhere.clear();
    const commands = new Set(pi.getCommands().map((c) => c.name));
    const problem = await readConfig();
    if (problem) ctx.ui.notify(`${problem}. Restore access to it or repair it: every messaging account is read-only until it is fixed.`, "warning");
    for (const [provider, other] of Object.entries(OTHER_PACKAGES)) {
      if (!commands.has(other.command)) continue;
      managedElsewhere.set(provider, other.name);
      if (config.accounts.some((a) => a.provider === provider)) {
        ctx.ui.notify(`${other.name} is installed, so this package leaves ${provider} to it. Remove ${other.name} to manage ${provider} accounts from /messaging.`, "info");
      }
    }
    await refresh();
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    const call = { toolName: event.toolName, input };
    const guarded = protectedToolCall(call, file) ?? bridges.map((b) => b.guard(call)).find(Boolean);
    if (guarded) return { block: true, reason: guarded };
    const target = registry.byTool(event.toolName);
    if (!target) return unmanagedServer(event.toolName);
    const reason = policyBlock(target, input, event.parentToolCallId !== undefined && facadeCalls.has(event.parentToolCallId));
    if (reason) return { block: true, reason };
    // Allowed by the policy: a send still needs the user's approval, verified by the bridge or
    // given in this package's review. A provider without its setup here is never called.
    const manager = bridges.find((b) => b.provider === target.provider.id);
    if (!manager) return { block: true, reason: `${target.provider.id} is not set up by pi-messaging-bridge, so its tools are blocked.` };
    return manager.approve(event, ctx, target.account, target.tool);
  });

  pi.on("session_shutdown", async (event) => {
    for (const bridge of bridges) await bridge.shutdown(event.reason);
  });

  pi.registerCommand("messaging", {
    description: "Messaging accounts: connect or disconnect WhatsApp, Telegram, Gmail and Asana accounts, check them, choose what the model may do, or uninstall",
    handler: async (_args, ctx) => {
      session = ctx;
      const removeConfig = async () => {
        await rm(file, { force: true });
        config = EMPTY_CONFIG;
        configProblem = undefined;
        await refresh();
      };
      const reloadConfig = async () => {
        const problem = await readConfig();
        await refresh();
        return problem;
      };
      await messagingMenu(ctx, { registry, bridges, managedElsewhere: () => managedElsewhere, ...access, removeConfig, reloadConfig });
    },
  });
}
