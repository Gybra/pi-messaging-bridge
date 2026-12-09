// Adapted from pi-whatsapp (541a222), src/uninstall.ts; keep the shared steps in sync (CONTRIBUTING.md).
// pi-whatsapp removes its single account and itself; here one account is disconnected: its
// bridge instance stops and loses its autostart, and Pi stops using it. The steps and their
// confirmations are the same. The caller removes the account from the config afterwards.
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { instanceArgs } from "../instance.ts";
import { runBridgeCommand, runBridgeInTerminal } from "./bridge-cli.ts";
import { checkBridgeExecutable, findConfiguredServer } from "./paths.ts";
import type { BridgeOutcome } from "../../types/whatsapp.ts";

type Disconnect = {
  agentDir: string;
  account: string;
  /** The bridge executable from this package's config, if any. */
  bridgePath: string | undefined;
  /** The account's data directory; "" when unknown. */
  dataDir: string;
  /** The account's MCP server name. */
  server: string;
  /** Why the downloaded bridge is deleted too, for the last account. */
  deletes?: string;
  /** Runs after confirmation and before stopping or purging the bridge (for snapshot checks). */
  beforeUninstall?: () => Promise<void>;
};

const KEEP = "Keep local data (recommended): the WhatsApp session, message history and downloads stay on this computer";
const PURGE = "Purge local data: delete the WhatsApp session, message history, downloads and credentials";
const DELETE = "Delete my local WhatsApp data permanently";
export const UNLINK = "Also remove this computer in WhatsApp on your phone, under Settings › Linked devices: deleting local data does not unlink it.";

/** Asks Keep or Purge; undefined means the user cancelled. */
async function choosePurge(ctx: ExtensionContext, dataDir: string): Promise<boolean | undefined> {
  const choice = await ctx.ui.select("What should happen to this account's WhatsApp data on this computer?", [KEEP, PURGE]);
  if (choice !== PURGE) return choice === KEEP ? false : undefined;
  // A select, so that Cancel is chosen by default for an irreversible deletion.
  const sure = await ctx.ui.select(
    `Permanently delete ${dataDir || "the bridge's data directory"}? It holds the linked WhatsApp session, the message history, downloaded files and the bridge's credentials. This cannot be undone; the bridge then asks you to type "yes" in the terminal.`,
    ["Cancel", DELETE],
  );
  return sure === DELETE ? true : undefined;
}

/** Hands Pi's terminal to the bridge, which confirms the purge there itself. */
function purgeInTerminal(ctx: ExtensionContext, bridge: string, account: string): Promise<BridgeOutcome> {
  return ctx.ui.custom<BridgeOutcome>((tui, _theme, _keys, done) => {
    tui.stop();
    if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
    const outcome = runBridgeInTerminal(bridge, [...instanceArgs(account), "uninstall", "--purge"]);
    tui.start();
    tui.requestRender(true);
    done(outcome);
    return { render: () => [], invalidate: () => {} };
  });
}

/** Stops the account's bridge and removes its autostart with the bridge's own uninstall. */
export async function uninstallBridge(ctx: ExtensionContext, bridge: string, account: string, purge: boolean): Promise<BridgeOutcome> {
  if (purge) return purgeInTerminal(ctx, bridge, account);
  try {
    await runBridgeCommand(bridge, [...instanceArgs(account), "uninstall"], { timeoutMs: 60_000 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * Disconnects one WhatsApp account after confirmation. Returns true when Pi no longer uses it;
 * `forget` makes the running Pi process drop the account's server and pending approvals.
 */
export async function disconnectWhatsApp(ctx: ExtensionContext, d: Disconnect, forget: () => Promise<void>): Promise<boolean> {
  const problem = d.bridgePath ? await checkBridgeExecutable(d.bridgePath) : "no bridge is configured";
  const bridge = problem ? undefined : d.bridgePath;
  const steps = [
    bridge ? `• Stop this account's WhatsApp bridge and remove its start-at-login service.` : `• The bridge cannot be stopped from Pi: ${problem}.`,
    `• Stop using the account in Pi (MCP server "${d.server}").`,
    "• Leave your mcp.json files and the other accounts unchanged.",
    ...(d.deletes ? [`• ${d.deletes}`] : []),
  ];
  const cancelled = () => {
    ctx.ui.notify("Nothing was changed.", "info");
    return false;
  };
  if (!(await ctx.ui.confirm(`Disconnect the WhatsApp account "${d.account}"?`, steps.join("\n")))) return cancelled();
  const purge = bridge ? await choosePurge(ctx, d.dataDir) : false;
  if (purge === undefined) return cancelled();
  await d.beforeUninstall?.();

  if (bridge) {
    const outcome = await uninstallBridge(ctx, bridge, d.account, purge);
    if (!outcome.ok) {
      await forget();
      const cmd = `whatsapp-mcp ${[...instanceArgs(d.account), "uninstall"].join(" ")}`;
      ctx.ui.notify(
        d.beforeUninstall
          ? `The WhatsApp account "${d.account}" was removed from Pi, but its bridge could not be stopped (${outcome.error}). Stop it in a terminal with: ${cmd}`
          : `The WhatsApp bridge could not be uninstalled: ${outcome.error}\nNothing else was changed. Try again from /messaging.`,
        "error",
      );
      return false;
    }
  }
  await forget();

  const lines = [`The WhatsApp account "${d.account}" was disconnected; its tools are no longer available in this session.`];
  if (!bridge) lines.push(`If its bridge is still running, stop it in a terminal with: whatsapp-mcp ${[...instanceArgs(d.account), "uninstall"].join(" ")}`);
  if (purge) lines.push("Its local WhatsApp data was deleted.");
  else if (d.dataDir !== "" && existsSync(d.dataDir)) lines.push(`Its WhatsApp session, message history and downloads remain in ${d.dataDir}. Delete that folder to remove them.`);
  const server = await findConfiguredServer(d.agentDir, ctx.cwd, d.server);
  if (server) lines.push(`${server.source} still defines a "${d.server}" server, which Pi keeps using. It was left unchanged; remove it yourself if you no longer need it.`);
  lines.push(UNLINK);
  ctx.ui.notify(lines.join("\n"), bridge ? "info" : "warning");
  return true;
}
